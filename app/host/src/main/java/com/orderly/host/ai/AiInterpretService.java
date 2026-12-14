package com.orderly.host.ai;

import com.orderly.host.api.ApiException;
import com.orderly.host.contract.ActionContract;
import com.orderly.host.contract.ContractCatalog;
import com.orderly.host.contract.ModuleContract;
import com.orderly.host.contract.ParameterContract;
import com.orderly.host.contract.QueryContract;
import com.orderly.host.execution.AiActionService;
import com.orderly.host.execution.ExecutionRecord;
import com.orderly.host.modulecontrol.ModuleControlCoordinator;
import com.orderly.host.modulecontrol.ModuleControlService;
import com.orderly.host.modulecontrol.ModuleControlInterfaces;
import com.orderly.host.system.SystemFeatureService;
import com.orderly.kernel.RiskLevel;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;

import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.util.HashMap;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/**
 * 自然语言目标到受控决策的唯一宿主编排入口。
 *
 * <p>该服务只把启用且允许 AI 调用的模块工具卡交给 Python，并根据受控响应执行
 * Query、生成独立计划或调用宿主 Action 执行核心。模型或 IPC 失败不会回退到
 * Java 本地规划器；所有 Action 仍由 {@link AiActionService} 做最终校验和担保。</p>
 */
@Service
public class AiInterpretService {
    private static final Logger LOGGER = LoggerFactory.getLogger(AiInterpretService.class);

    /** 只缓存短时间内的完成结果，用于抵御前端重试而不形成长期会话存储。 */
    private static final Duration REPLAY_TTL = Duration.ofMinutes(10);
    /** 与自然语言回合契约保持一致的目标文本上限。 */
    private static final int MAX_GOAL_LENGTH = 4000;
    /** 防止去重键和续聊派生键无限增长。 */
    private static final int MAX_CLIENT_REQUEST_ID_LENGTH = 200;

    private final AiServiceClient aiService;
    private final ContractCatalog catalog;
    private final ModuleControlService moduleControl;
    private final AiActionService actions;
    private final AiPlanService plans;
    private com.orderly.host.runtime.OriginalTransfers originals;

    @org.springframework.beans.factory.annotation.Autowired
    void useOriginalTransfers(com.orderly.host.runtime.OriginalTransfers originals) {
        this.originals = originals;
    }
    private final SystemFeatureService systemFeatures;
    private final AiQueryService queries;
    private final AiMemoryService memory;
    private final AiProductContext productContext;
    private final Map<String, PendingMemoryUse> pendingMemoryUses = new ConcurrentHashMap<>();
    /** 仅在当前进程内保存已完成回合及同一请求 ID 的并发锁。 */
    private final Map<ReplayKey, ReplayedTurn> replayedTurns = new ConcurrentHashMap<>();
    private final Map<String, Object> requestLocks = new ConcurrentHashMap<>();

    AiInterpretService(
            AiServiceClient aiService, ContractCatalog catalog, ModuleControlService moduleControl,
            AiActionService actions, AiPlanService plans, SystemFeatureService systemFeatures, AiQueryService queries
    ) {
        this(aiService, catalog, moduleControl, actions, plans, systemFeatures, queries, null,
                new AiProductContext(catalog, moduleControl, systemFeatures, new ModuleControlCoordinator()));
    }

    @Autowired
    public AiInterpretService(
            AiServiceClient aiService,
            ContractCatalog catalog,
            ModuleControlService moduleControl,
            AiActionService actions,
            AiPlanService plans,
            SystemFeatureService systemFeatures,
            AiQueryService queries,
            AiMemoryService memory,
            AiProductContext productContext
    ) {
        this.aiService = aiService;
        this.catalog = catalog;
        this.moduleControl = moduleControl;
        this.actions = actions;
        this.plans = plans;
        this.systemFeatures = systemFeatures;
        this.queries = queries;
        this.memory = memory;
        this.productContext = productContext;
    }

    /**
     * 处理一个自然语言回合。
     *
     * <p>每个请求必须有 {@code clientRequestId}。相同请求 ID 在设置版本一致时，
     * 只允许重放同一目标和会话的首次结果，防止前端重试造成重复写入；不同目标或
     * 会话复用该 ID 会返回冲突。进程内锁将同一请求 ID 的并发调用串行化，重放缓存
     * 只保留短时间，且这些步骤共享同一个 {@link AiServiceClient.TurnBudget}。</p>
     */
    public AiContracts.TurnResponse interpret(AiContracts.TurnRequest request) {
        if (request == null) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "INVALID_AI_TURN",
                    "请求体不能为空"
            );
        }
        String goal = String.valueOf(request.goal() == null ? "" : request.goal()).trim();
        if (goal.isBlank()) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "AI_GOAL_REQUIRED",
                    "请输入自然语言指令"
            );
        }
        if (goal.length() > MAX_GOAL_LENGTH) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "AI_GOAL_TOO_LONG",
                    "自然语言指令不能超过 " + MAX_GOAL_LENGTH + " 个字符"
            );
        }

        String requestedConversationId = normalize(request.conversationId());
        String clientRequestId = normalize(request.clientRequestId());
        if (clientRequestId == null) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "AI_CLIENT_REQUEST_ID_REQUIRED",
                    "AI 回合必须提供 clientRequestId，以避免重复执行"
            );
        }
        if (clientRequestId.length() > MAX_CLIENT_REQUEST_ID_LENGTH) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "AI_CLIENT_REQUEST_ID_TOO_LONG",
                    "clientRequestId 不能超过 " + MAX_CLIENT_REQUEST_ID_LENGTH + " 个字符"
            );
        }

        long started = System.nanoTime();
        Object requestLock = requestLocks.computeIfAbsent(clientRequestId, ignored -> new Object());
        try {
            synchronized (requestLock) {
                AiServiceClient.TurnBudget budget = aiService.beginTurn();
                boolean aiPlanEnabled = systemFeatures.aiPlansEnabled();
                AiContracts.SettingsView settings = aiService.settings(budget.remaining());
                ReplayKey replayKey = new ReplayKey(
                        clientRequestId,
                        settings.settingsVersion()
                );
                Instant now = Instant.now();
                pruneReplays(now);
                ReplayedTurn replay = replayedTurns.get(replayKey);
                if (replay != null && now.isBefore(replay.expiresAt())) {
                    if (!replay.goal().equals(goal)
                            || replay.requireConfirmation() != request.requireConfirmation()
                            || !Objects.equals(replay.memoryContextId(), request.memoryContextId())
                            || !Objects.equals(
                                    replay.requestedConversationId(),
                                    requestedConversationId
                            )) {
                        throw new ApiException(
                                HttpStatus.CONFLICT,
                                "AI_CLIENT_REQUEST_ID_CONFLICT",
                                "同一 clientRequestId 不能用于不同的指令或会话"
                        );
                    }
                    return replay.response();
                }
                AiContracts.TurnResponse response = processTurn(
                        goal,
                        requestedConversationId,
                        clientRequestId,
                        budget,
                        settings,
                        aiPlanEnabled,
                        request.memoryContextId()
                );
                replayedTurns.put(
                        replayKey,
                        new ReplayedTurn(
                                goal,
                                requestedConversationId,
                                request.requireConfirmation(),
                                request.memoryContextId(),
                                response,
                                Instant.now().plus(REPLAY_TTL)
                        )
                );
                return response;
            }
        } finally {
            requestLocks.remove(clientRequestId, requestLock);
            LOGGER.debug("AI turn elapsedMs={}", (System.nanoTime() - started) / 1_000_000);
        }
    }

    /** 确认一个仍处于预览期内的独立 AI 计划。 */
    public ExecutionRecord confirmPlan(String planId) {
        ExecutionRecord record = plans.confirm(planId);
        recordMemoryUse(planId, null, record);
        return record;
    }

    /** 组织首次 IPC 回合，并把 Python 的纯建议转换成 Java 宿主响应。 */
    private AiContracts.TurnResponse processTurn(
            String goal,
            String requestedConversationId,
            String clientRequestId,
            AiServiceClient.TurnBudget budget,
            AiContracts.SettingsView settings,
            boolean aiPlanEnabled,
            String memoryContextId
    ) {
        AiMemoryService.Snapshot memorySnapshot = memory == null
                ? AiMemoryService.Snapshot.EMPTY : memory.snapshot(goal, memoryContextId);
        AiContracts.ServiceTurnRequest serviceRequest = productContext.readCurrent(
                () -> new AiContracts.ServiceTurnRequest(
                        goal,
                        requestedConversationId,
                        clientRequestId,
                        aiPlanEnabled,
                        enabledToolModules(),
                        memorySnapshot.effective(),
                        productContext.capture(goal)
                )
        );
        long decisionStart = System.nanoTime();
        AiContracts.ServiceDecision decision = aiService.createTurn(
                serviceRequest,
                budget.remaining()
        );
        LOGGER.debug("AI firstDecision elapsedMs={}", (System.nanoTime() - decisionStart) / 1_000_000);
        String conversationId = requireConversationId(
                decision.conversationId(),
                requestedConversationId
        );
        AiContracts.TurnResponse response = processDecision(
                conversationId,
                goal,
                clientRequestId,
                decision,
                settings,
                aiPlanEnabled,
                serviceRequest.modules(),
                List.of(),
                true,
                budget,
                memorySnapshot,
                serviceRequest.productContext()
        );
        if (memory != null) memory.observe(goal, conversationId);
        return response;
    }

    /**
     * 按决策类型分派后续处理。
     *
     * <p>Query 结果完成本地查询后始终携带受限结果回传 Python。续聊响应禁止再次
     * 产生 Query，避免形成不受控的查询循环；模型调用失败时仍返回本地结果。</p>
     */
    private AiContracts.TurnResponse processDecision(
            String conversationId,
            String goal,
            String clientRequestId,
            AiContracts.ServiceDecision decision,
            AiContracts.SettingsView settings,
            boolean aiPlanEnabled,
            List<AiContracts.ToolModule> modules,
            List<AiContracts.QueryResult> attachedQueryResults,
            boolean queryAllowed,
            AiServiceClient.TurnBudget budget,
            AiMemoryService.Snapshot memorySnapshot,
            AiContracts.ProductContext capabilities
    ) {
        String kind = decision.kind() == null
                ? ""
                : decision.kind().trim().toUpperCase(Locale.ROOT);
        return switch (kind) {
            case "QUESTION" -> questionResponse(
                    conversationId,
                    decision,
                    attachedQueryResults
            );
            case "PLAN" -> {
                if (!aiPlanEnabled) {
                    throw invalidResponse("AI 计划返回已关闭");
                }
                yield planResponse(conversationId, goal, decision, attachedQueryResults);
            }
            case "ACTIONS" -> actionResponse(
                    conversationId,
                    goal,
                    decision,
                    settings,
                    aiPlanEnabled,
                    attachedQueryResults
            );
            case "QUERY" -> {
                if (!queryAllowed) {
                    throw invalidResponse("查询结果回合不允许再次返回 QUERY");
                }
                long queryStart = System.nanoTime();
                List<AiContracts.QueryResult> queryResults =
                        queries.executeAiQueries(decision.queries());
                LOGGER.debug("AI query count={} elapsedMs={}", queryResults.size(),
                        (System.nanoTime() - queryStart) / 1_000_000);
                AiContracts.ServiceDecision continuation;
                try {
                    continuation = aiService.continueWithQueryResults(
                            new AiContracts.ServiceQueryContinuationRequest(
                                    goal,
                                    conversationId,
                                    continuationRequestId(clientRequestId),
                                    aiPlanEnabled,
                                    modules,
                                    queryResults.stream().map(this::queryResultForModel).toList(),
                                    memorySnapshot.effective(),
                                    capabilities
                            ),
                            budget.remaining()
                    );
                } catch (RuntimeException exception) {
                    yield queryResponse(
                            conversationId,
                            decision,
                            queryResults,
                            "AI 展示整理不可用，已显示本地查询结果。"
                    );
                }
                String continuationConversationId = requireConversationId(
                        continuation.conversationId(),
                        conversationId
                );
                try {
                    AiContracts.TurnResponse response = processDecision(
                            continuationConversationId,
                            goal,
                            clientRequestId,
                            continuation,
                            settings,
                            aiPlanEnabled,
                            modules,
                            queryResults,
                            false,
                            budget,
                            memorySnapshot,
                            capabilities
                    );
                    trackMemoryUse(goal, memorySnapshot, decision.queries(), response);
                    yield response;
                } catch (RuntimeException exception) {
                    if ("VIEW".equalsIgnoreCase(continuation.kind())) {
                        yield queryResponse(
                                conversationId,
                                decision,
                                queryResults,
                                "AI 展示整理无效，已显示本地查询结果。"
                        );
                    }
                    throw exception;
                }
            }
            case "VIEW" -> {
                if (queryAllowed) {
                    throw invalidResponse("VIEW 只能用于 Query 结果展示");
                }
                yield viewResponse(conversationId, decision, attachedQueryResults);
            }
            default -> throw invalidResponse("AI service 返回了未知 kind");
        };
    }

    /**
     * 只跟踪明确要求按偏好执行的查询写入。模型返回值必须与本轮快照实际匹配，
     * 仅预览或生成建议不会计数。
     */
    private void trackMemoryUse(
            String goal, AiMemoryService.Snapshot snapshot,
            List<AiContracts.QueryCall> queryCalls, AiContracts.TurnResponse response
    ) {
        boolean byHabit = goal.strip().matches(
                "按(?:我的)?(?:习惯|老规矩|偏好)[，, ]*(?:归档日程|导出日程|日程归档)[。！!]?");
        boolean explicitChange = goal.matches("(?s).*(?:改成|改为|改用|改选|这次|本次).*");
        if ((!byHabit && !explicitChange)
                || (snapshot.shortRules().isEmpty() && snapshot.longRules().isEmpty())) return;
        if (response.plan() == null && (response.actions().isEmpty() || response.execution() != null)) return;

        List<AiActionService.ActionCall> calls = response.plan() == null
                ? toCalls(response.actions())
                : response.plan().steps().stream()
                        .map(step -> new AiActionService.ActionCall(step.moduleId(), step.actionId(), step.arguments()))
                        .toList();
        var rules = new HashMap<String, AiMemoryService.RuleRef>();
        snapshot.shortRules().forEach((key, reference) -> {
            if (byHabit && appliesMemoryRule(key, reference.value(), queryCalls, response.queryResults(), calls)) {
                rules.put(key, reference);
            }
        });
        var longRules = new HashMap<String, String>();
        var changes = new HashMap<String, String>();
        snapshot.longRules().forEach((key, value) -> {
            boolean matches = appliesMemoryRule(key, value, queryCalls, response.queryResults(), calls);
            if (byHabit && matches) longRules.put(key, value);
            if (explicitChange && !matches && relevantMemoryRule(key, value, queryCalls, calls)) changes.put(key, value);
        });
        if (rules.isEmpty() && longRules.isEmpty() && changes.isEmpty()) return;
        Instant now = Instant.now();
        pendingMemoryUses.values().removeIf(use -> !now.isBefore(use.expiresAt()));
        if (pendingMemoryUses.size() >= 256) return;
        String id = response.plan() == null ? response.requestId() : response.plan().planId();
        pendingMemoryUses.put(id, new PendingMemoryUse(calls, Map.copyOf(rules), Map.copyOf(longRules),
                Map.copyOf(changes), response.conversationId(), now.plus(Duration.ofMinutes(30))));
    }

    private boolean appliesMemoryRule(
            String key, String value, List<AiContracts.QueryCall> queryCalls,
            List<AiContracts.QueryResult> results, List<AiActionService.ActionCall> calls
    ) {
        var noteWrites = calls.stream().filter(call -> call.arguments().get("path") instanceof String path
                && path.toLowerCase(Locale.ROOT).endsWith(".md")
                && call.arguments().get("content") instanceof String).toList();
        return switch (memoryKind(key)) {
            case "同名文件" -> !noteWrites.isEmpty() && noteWrites.stream().allMatch(call ->
                    !Boolean.TRUE.equals(call.arguments().get("overwrite")));
            case "总笔记目录" -> !noteWrites.isEmpty() && noteWrites.stream().allMatch(call ->
                    results.stream().anyMatch(result -> result.payload() instanceof Map<?, ?> data
                                    && data.get("roots") instanceof List<?> roots
                                    && roots.stream().anyMatch(root -> root instanceof Map<?, ?> item
                                            && value.equals(item.get("label")) && Boolean.TRUE.equals(item.get("write"))
                                            && Objects.equals(item.get("id"), call.arguments().get("rootId")))));
            case "资料分类" -> {
                String[] parts = value.split("=", 2);
                var matching = calls.stream().filter(call -> call.arguments().containsKey("startAt")
                        && call.arguments().containsKey("endAt")
                        && call.arguments().get("title") instanceof String title
                        && title.contains(parts[0])).toList();
                yield !matching.isEmpty() && matching.stream().allMatch(call ->
                        parts[1].equals(call.arguments().get("category")));
            }
            case "日程范围" -> queryCalls.stream().anyMatch(query -> matchesArchiveDays(value, query.arguments())
                    && results.stream().anyMatch(result -> query.moduleId().equals(result.moduleId())
                            && query.queryId().equals(result.queryId())
                            && result.payload() instanceof Map<?, ?> data
                            && data.get("items") instanceof List<?> items
                            && items.stream().anyMatch(item -> item instanceof Map<?, ?> entry
                                    && "EVENT".equals(entry.get("kind")))));
            default -> false;
        };
    }

    private String memoryKind(String key) {
        return key.startsWith("资料分类:") ? "资料分类" : key;
    }

    private boolean relevantMemoryRule(String key, String value, List<AiContracts.QueryCall> queries,
                                       List<AiActionService.ActionCall> calls) {
        return switch (memoryKind(key)) {
            case "日程范围" -> queries.stream().anyMatch(query ->
                    query.arguments().containsKey("from") && query.arguments().containsKey("to"));
            case "总笔记目录", "同名文件" -> calls.stream().anyMatch(call ->
                    call.arguments().get("path") instanceof String path && path.toLowerCase(Locale.ROOT).endsWith(".md")
                            && call.arguments().containsKey("content"));
            case "资料分类" -> calls.stream().anyMatch(call -> call.arguments().containsKey("startAt")
                    && call.arguments().containsKey("category") && call.arguments().get("title") instanceof String title
                    && title.contains(value.split("=", 2)[0]));
            default -> false;
        };
    }

    private boolean matchesArchiveDays(String value, Map<String, Object> arguments) {
        try {
            LocalDate from = OffsetDateTime.parse(String.valueOf(arguments.get("from"))).toLocalDate();
            LocalDate to = OffsetDateTime.parse(String.valueOf(arguments.get("to"))).toLocalDate();
            return from.equals(LocalDate.now()) && to.equals(from.plusDays(Integer.parseInt(value) - 1L));
        } catch (java.time.DateTimeException | NumberFormatException invalid) {
            return false;
        }
    }

    public void recordMemoryUse(String id, List<AiActionService.ActionCall> confirmed, ExecutionRecord record) {
        if (memory == null || id == null || !"COMPLETED".equals(record.status())) return;
        PendingMemoryUse use = pendingMemoryUses.get(id);
        if (use == null || !Instant.now().isBefore(use.expiresAt())
                || (confirmed != null && !use.calls().equals(confirmed))) return;
        if (pendingMemoryUses.remove(id, use)) {
            memory.used(use.rules(), use.longRules(), use.changes(), record.executionId(), use.session());
        }
    }

    public void undoMemoryUse(ExecutionRecord record) {
        if (memory != null && "ROLLED_BACK".equals(record.status())) {
            memory.undoUse(record.executionId());
        }
    }

    private record PendingMemoryUse(List<AiActionService.ActionCall> calls,
                                    Map<String, AiMemoryService.RuleRef> rules, Map<String, String> longRules,
                                    Map<String, String> changes, String session, Instant expiresAt) {}

    /** 校验并转换 Python 的澄清问题，不执行任何业务动作。 */
    private AiContracts.TurnResponse questionResponse(
            String conversationId,
            AiContracts.ServiceDecision decision,
            List<AiContracts.QueryResult> queryResults
    ) {
        AiContracts.Question question = decision.question();
        if (question == null || question.prompt() == null || question.prompt().isBlank()) {
            throw invalidResponse("QUESTION 缺少具体问题");
        }
        return new AiContracts.TurnResponse(
                "QUESTION",
                UUID.randomUUID().toString(),
                conversationId,
                defaultMessage(decision.message(), "需要补充信息后才能继续。"),
                null,
                null,
                null,
                queryResults,
                null,
                question,
                null
        );
    }

    /** 将 Python 提议的动作预检为可选 AI 计划，确认前不执行。 */
    private AiContracts.TurnResponse planResponse(
            String conversationId,
            String goal,
            AiContracts.ServiceDecision decision,
            List<AiContracts.QueryResult> queryResults
    ) {
        requireActions(decision);
        AiContracts.Plan plan = plans.create(goal, decision.actions());
        return new AiContracts.TurnResponse(
                "PLAN",
                UUID.randomUUID().toString(),
                conversationId,
                "尚未执行，请核对并确认以下计划。",
                plan.highestRisk(),
                null,
                null,
                queryResults,
                plan,
                null,
                null
        );
    }

    /**
     * 执行或降级 Python 提议的动作数组。所有写入和删除必须先预览确认。
     *
     * <p>先由宿主预检全部动作。包含删除且未开启无计划删除预览时，计划功能开启则转为
     * 独立计划确认，否则只返回删除确认问题；只有通过该策略后才进入统一 Action
     * 执行核心，由其继续处理风险、确认、快照、审计和回滚。</p>
     */
    private AiContracts.TurnResponse actionResponse(
            String conversationId,
            String goal,
            AiContracts.ServiceDecision decision,
            AiContracts.SettingsView settings,
            boolean aiPlanEnabled,
            List<AiContracts.QueryResult> queryResults
    ) {
        requireActions(decision);
        List<AiActionService.ActionCall> calls = toCalls(decision.actions());
        AiActionService.Preview preview = actions.preview(calls);

        if (preview.highestRisk() == RiskLevel.DELETE && !settings.allowDeleteDirect()) {
            if (!aiPlanEnabled) {
                return deleteConfirmationQuestion(conversationId, queryResults);
            }
            AiContracts.Plan plan = plans.create(goal, decision.actions());
            return new AiContracts.TurnResponse(
                    "PLAN",
                    UUID.randomUUID().toString(),
                    conversationId,
                    "删除动作需要确认，已转为 AI 计划。",
                    plan.highestRisk(),
                    null,
                    null,
                    queryResults,
                    plan,
                    null,
                    null
            );
        }

        boolean needsConfirmation = preview.highestRisk() != RiskLevel.READ_ONLY;
        if (needsConfirmation && !aiPlanEnabled && originals != null && originals.needsReview(calls)) {
            throw new ApiException(HttpStatus.CONFLICT, "ORIGINAL_REVIEW_REQUIRED",
                    "传递原件需启用计划预览确认，或从本地模块手动发起");
        }
        if (needsConfirmation && aiPlanEnabled) {
            return planResponse(conversationId, goal, decision, queryResults);
        }

        ExecutionRecord record = needsConfirmation ? null : actions.executeAiDirect(calls);
        return new AiContracts.TurnResponse(
                "ACTIONS",
                UUID.randomUUID().toString(),
                conversationId,
                needsConfirmation ? "尚未执行，请核对并确认以下动作。"
                        : defaultMessage(decision.message(), "动作已进入受控执行。"),
                preview.highestRisk(),
                decision.actions(),
                null,
                queryResults,
                null,
                null,
                record
        );
    }

    /** 对声明字段白名单的查询构造单独的模型副本。 */
    private AiContracts.QueryResult queryResultForModel(AiContracts.QueryResult result) {
        var contract = catalog.findModule(result.moduleId()).stream()
                .flatMap(module -> module.queries().stream())
                .filter(query -> query.id().equals(result.queryId())).findFirst();
        if (contract.isEmpty() || contract.get().modelResultFields() == null) {
            return result;
        }
        if (!(result.payload() instanceof Map<?, ?> payload)) {
            return new AiContracts.QueryResult(result.moduleId(), result.queryId(), result.status(),
                    null, "查询未返回结果");
        }
        Map<String, Object> projected = new HashMap<>();
        for (String field : contract.get().modelResultFields()) {
            if (payload.containsKey(field)) projected.put(field, payload.get(field));
        }
        return new AiContracts.QueryResult(result.moduleId(), result.queryId(), result.status(),
                projected, "仅返回允许供模型展示的字段，完整结果在本地可查看");
    }

    /** 返回已完成的本地只读查询结果，明确表示没有执行动作。 */
    private AiContracts.TurnResponse queryResponse(
            String conversationId,
            AiContracts.ServiceDecision decision,
            List<AiContracts.QueryResult> queryResults
    ) {
        return queryResponse(conversationId, decision, queryResults, null);
    }

    /** 返回本地 Query 结果；fallbackMessage 用于明确说明 AI 展示整理不可用。 */
    private AiContracts.TurnResponse queryResponse(
            String conversationId,
            AiContracts.ServiceDecision decision,
            List<AiContracts.QueryResult> queryResults,
            String fallbackMessage
    ) {
        String message = defaultMessage(
                fallbackMessage,
                defaultMessage(
                decision.message(),
                "已完成本地查询，未执行任何动作。"
                )
        );
        return new AiContracts.TurnResponse(
                "QUERY",
                UUID.randomUUID().toString(),
                conversationId,
                message,
                RiskLevel.READ_ONLY,
                null,
                decision.queries(),
                queryResults,
                null,
                null,
                null
        );
    }

    /**
     * 校验 AI 返回的展示描述，并只附带已经执行的本地 Query 结果。
     */
    private AiContracts.TurnResponse viewResponse(
            String conversationId,
            AiContracts.ServiceDecision decision,
            List<AiContracts.QueryResult> queryResults
    ) {
        AiContracts.QueryView view = decision.view();
        if (view == null) {
            throw invalidResponse("VIEW 缺少 view");
        }
        if (queryResults == null || queryResults.isEmpty()) {
            throw invalidResponse("VIEW 缺少可展示的 Query 结果");
        }
        if (view.sourceQuery() < 1 || view.sourceQuery() > queryResults.size()) {
            throw invalidResponse("VIEW.sourceQuery 超出 Query 结果范围");
        }
        AiContracts.QueryResult source = queryResults.get(view.sourceQuery() - 1);
        if (source.status() != AiContracts.QueryStatus.OK) {
            throw invalidResponse("VIEW 只能引用成功的 Query 结果");
        }
        String layout = canonicalViewLayout(view.layout());
        String title = normalizedRequired(view.title(), 200, "VIEW.title");
        String rowPath = normalize(view.rowPath());
        if (rowPath != null && !validFieldPath(rowPath)) {
            throw invalidResponse("VIEW.rowPath 只能使用点分隔字段名");
        }
        String emptyText = normalize(view.emptyText());
        if (emptyText != null && emptyText.length() > 200) {
            throw invalidResponse("VIEW.emptyText 不能超过 200 个字符");
        }
        List<AiContracts.ViewField> fields = view.fields();
        if (fields == null) {
            throw invalidResponse("VIEW.fields 必须存在");
        }
        List<AiContracts.ViewField> detailFields = view.detailFields() == null
                ? List.of()
                : view.detailFields();
        Object sourceNode = source.payload();
        boolean rowPathPresent = rowPath == null || hasPath(sourceNode, rowPath);
        Object rowNode = rowPath == null ? sourceNode : readPath(sourceNode, rowPath);
        if (List.of("list", "table", "timeline").contains(layout)) {
            if (rowPath == null) {
                throw invalidResponse("VIEW 的 list/table/timeline 布局需要 rowPath");
            }
            if (!rowPathPresent || !(rowNode instanceof List<?>)) {
                throw invalidResponse("VIEW.rowPath 必须指向数组");
            }
        }
        Object sample = rowNode instanceof List<?> list && !list.isEmpty()
                ? list.getFirst()
                : rowNode;
        List<AiContracts.ViewField> validatedFields =
                validateViewFields(fields, sample, "VIEW.fields");
        List<AiContracts.ViewField> validatedDetailFields =
                validateViewFields(detailFields, sample, "VIEW.detailFields");
        String density = canonicalViewDensity(view.density());
        String groupBy = canonicalViewGroupBy(view.groupBy());
        boolean hideRepeatedFields = Boolean.TRUE.equals(view.hideRepeatedFields());
        List<String> emphasisFields = view.emphasisFields() == null
                ? List.of()
                : view.emphasisFields().stream()
                        .map(this::normalize)
                        .filter(Objects::nonNull)
                        .distinct()
                        .toList();
        if (emphasisFields.size() > 2) {
            throw invalidResponse("VIEW.emphasisFields 不能超过 2 项");
        }
        java.util.Set<String> availableKeys = new java.util.LinkedHashSet<>();
        validatedFields.forEach(field -> availableKeys.add(field.key()));
        validatedDetailFields.forEach(field -> availableKeys.add(field.key()));
        if (!availableKeys.containsAll(emphasisFields)) {
            throw invalidResponse("VIEW.emphasisFields 引用了未展示字段");
        }
        boolean hasTimeRole = validatedFields.stream()
                .anyMatch(field -> "time".equals(field.role()));
        if ("timeline".equals(layout)
                && !validatedFields.stream().anyMatch(field -> "primary".equals(field.role()))) {
            throw invalidResponse("VIEW 的 timeline 布局需要 primary 字段");
        }
        if (("timeline".equals(layout) || "date".equals(groupBy)) && !hasTimeRole) {
            throw invalidResponse("VIEW 的时间线或日期分组需要 time 字段");
        }
        AiContracts.QueryView validated = new AiContracts.QueryView(
                view.sourceQuery(),
                layout,
                title,
                rowPath,
                validatedFields,
                validatedDetailFields,
                emptyText,
                density,
                groupBy,
                hideRepeatedFields,
                emphasisFields
        );
        return new AiContracts.TurnResponse(
                "VIEW",
                UUID.randomUUID().toString(),
                conversationId,
                defaultMessage(decision.message(), "已整理本地查询结果。"),
                RiskLevel.READ_ONLY,
                null,
                decision.queries(),
                queryResults,
                validated,
                null,
                null,
                null
        );
    }

    /** 读取点分隔字段路径；不存在时返回 null。 */
    private Object readPath(Object source, String path) {
        Object current = source;
        for (String part : path.split("\\.")) {
            if (!(current instanceof Map<?, ?> map)) {
                return null;
            }
            current = map.get(part);
            if (current == null) {
                return null;
            }
        }
        return current;
    }

    /** 判断点分隔路径是否存在；字段值本身为 null 时仍视为存在。 */
    private boolean hasPath(Object source, String path) {
        Object current = source;
        for (String part : path.split("\\.")) {
            if (!(current instanceof Map<?, ?> map) || !map.containsKey(part)) {
                return false;
            }
            current = map.get(part);
        }
        return true;
    }

    /** 接受模型给出的常见大小写，但返回前端契约要求的规范布局值。 */
    private String canonicalViewLayout(String value) {
        String normalized = normalizedRequired(value, 32, "VIEW.layout");
        return switch (normalized.toLowerCase(Locale.ROOT)) {
            case "keyvalue" -> "keyValue";
            case "list" -> "list";
            case "table" -> "table";
            case "text" -> "text";
            case "timeline" -> "timeline";
            default -> throw invalidResponse("VIEW.layout 非法");
        };
    }

    /** 校验 VIEW 字段列表并规范化字段角色。 */
    private List<AiContracts.ViewField> validateViewFields(
            List<AiContracts.ViewField> fields,
            Object sample,
            String owner
    ) {
        if (fields.size() > 12) {
            throw invalidResponse(owner + " 不能超过 12 项");
        }
        java.util.Set<String> seen = new java.util.LinkedHashSet<>();
        List<AiContracts.ViewField> validated = new ArrayList<>();
        for (AiContracts.ViewField field : fields) {
            if (field == null) {
                throw invalidResponse(owner + " 不能包含空项");
            }
            String key = normalizedRequired(field.key(), 160, owner + ".key");
            if (!validFieldPath(key)) {
                throw invalidResponse(owner + ".key 只能使用点分隔字段名");
            }
            if (!seen.add(key)) {
                throw invalidResponse(owner + " 不能包含重复字段：" + key);
            }
            String label = normalizedRequired(field.label(), 80, owner + ".label");
            String format = normalizedRequired(field.format(), 32, owner + ".format");
            if (!List.of("text", "status", "date", "time", "datetime", "number", "boolean")
                    .contains(format)) {
                throw invalidResponse(owner + ".format 非法");
            }
            String role = normalize(field.role());
            if (role != null
                    && !List.of("time", "primary", "secondary", "status").contains(role)) {
                throw invalidResponse(owner + ".role 非法");
            }
            if ("time".equals(role)
                    && !List.of("date", "time", "datetime").contains(format)) {
                throw invalidResponse(owner + ".time 角色需要日期或时间格式");
            }
            if (sample != null && !hasPath(sample, key)) {
                throw invalidResponse(owner + " 引用了不存在的字段：" + key);
            }
            validated.add(new AiContracts.ViewField(key, label, format, role));
        }
        return List.copyOf(validated);
    }

    private String canonicalViewDensity(String value) {
        String normalized = normalize(value);
        if (normalized == null) {
            return "comfortable";
        }
        String lower = normalized.toLowerCase(Locale.ROOT);
        if (!List.of("compact", "comfortable").contains(lower)) {
            throw invalidResponse("VIEW.density 非法");
        }
        return lower;
    }

    private String canonicalViewGroupBy(String value) {
        String normalized = normalize(value);
        if (normalized == null) {
            return "none";
        }
        String lower = normalized.toLowerCase(Locale.ROOT);
        if (!List.of("none", "date").contains(lower)) {
            throw invalidResponse("VIEW.groupBy 非法");
        }
        return lower;
    }

    private boolean validFieldPath(String value) {
        return value.matches("[A-Za-z0-9_-]+(?:\\.[A-Za-z0-9_-]+)*");
    }

    private String normalizedRequired(String value, int maximum, String field) {
        String normalized = normalize(value);
        if (normalized == null) {
            throw invalidResponse(field + " 不能为空");
        }
        if (normalized.length() > maximum) {
            throw invalidResponse(field + " 不能超过 " + maximum + " 个字符");
        }
        return normalized;
    }

    /** 无计划删除预览关闭且不能转为计划时，向前端返回不执行删除的澄清结果。 */
    private AiContracts.TurnResponse deleteConfirmationQuestion(
            String conversationId,
            List<AiContracts.QueryResult> queryResults
    ) {
        return new AiContracts.TurnResponse(
                "QUESTION",
                UUID.randomUUID().toString(),
                conversationId,
                "无计划删除预览未开启，本次没有执行删除。",
                null,
                null,
                null,
                queryResults,
                null,
                new AiContracts.Question(
                        "无计划删除预览未开启。请先开启无计划删除预览，或取消删除动作。",
                        List.of("取消删除", "开启无计划删除预览")
                ),
                null
        );
    }

    /**
     * 从契约目录生成 Python 可见的工具卡。
     *
     * <p>业务模块必须启用；受保护 {@code module_system_control} 只暴露宿主白名单治理接口。
     * Action/Query 只受模块治理动态开关约束。工具卡元数据来自
     * {@link ContractCatalog}，这里不维护第二套定义。</p>
     */
    private List<AiContracts.ToolModule> enabledToolModules() {
        List<AiContracts.ToolModule> cards = new ArrayList<>();
        List<ModuleContract> discoverable = new ArrayList<>(catalog.businessModules());
        discoverable.addAll(catalog.systemModules().stream()
                .filter(module -> ModuleControlInterfaces.MODULE_ID.equals(module.moduleId()))
                .toList());
        for (ModuleContract module : discoverable) {
            if (module.system() == null && !moduleControl.isEnabled(module.moduleId())) {
                continue;
            }
            List<AiContracts.ToolAction> actions = module.actions().stream()
                    .filter(action -> moduleControl.isActionAiCallableEnabled(
                            module.moduleId(),
                            action.id()
                    ))
                    .filter(action -> module.system() != null
                            || moduleControl.isActionWithinAiRiskLimit(
                                    module.moduleId(),
                                    action.risk()
                            ))
                    .map(this::toolAction)
                    .toList();
            List<AiContracts.ToolQuery> queries = module.queries().stream()
                    .filter(query -> moduleControl.isQueryAiCallableEnabled(
                            module.moduleId(),
                            query.id()
                    ))
                    .map(this::toolQuery)
                    .toList();
            if (actions.isEmpty() && queries.isEmpty()) {
                continue;
            }
            cards.add(new AiContracts.ToolModule(
                    module.moduleId(),
                    module.title(),
                    module.description(),
                    actions,
                    queries
            ));
        }
        return List.copyOf(cards);
    }

    /** 将权威 Action 契约映射成模型可读的工具卡。 */
    private AiContracts.ToolAction toolAction(ActionContract action) {
        return new AiContracts.ToolAction(
                action.id(),
                action.title(),
                action.description(),
                action.risk(),
                parameters(action.parameters())
        );
    }

    /** 将权威 Query 契约映射成模型可读的工具卡。 */
    private AiContracts.ToolQuery toolQuery(QueryContract query) {
        return new AiContracts.ToolQuery(
                query.id(),
                query.title(),
                query.description(),
                parameters(query.parameters()),
                query.outputSchema(),
                query.display()
        );
    }

    /** 复制契约参数声明，保留必填、类型和说明供模型规划。 */
    private List<AiContracts.ToolParameter> parameters(List<ParameterContract> parameters) {
        return parameters.stream()
                .map(parameter -> new AiContracts.ToolParameter(
                        parameter.name(),
                        parameter.type(),
                        parameter.required(),
                        parameter.description()
                ))
                .toList();
    }

    /** 将 IPC 动作 DTO 映射为统一 Action 执行核心的调用对象。 */
    private List<AiActionService.ActionCall> toCalls(List<AiContracts.Action> actions) {
        return actions.stream()
                .map(action -> new AiActionService.ActionCall(
                        action.moduleId(),
                        action.actionId(),
                        action.arguments()
                ))
                .toList();
    }

    /** 要求 Action/Plan 决策至少包含一项动作，具体内容留给执行核心校验。 */
    private void requireActions(AiContracts.ServiceDecision decision) {
        if (decision.actions() == null || decision.actions().isEmpty()) {
            throw invalidResponse(decision.kind() + " 必须包含 actions");
        }
    }

    /** 校验 Python 返回的会话 ID，并阻止已有会话被切换到另一个会话。 */
    private String requireConversationId(String actual, String expected) {
        if (actual == null || actual.isBlank()) {
            throw invalidResponse("AI service 决策缺少 conversationId");
        }
        if (expected != null && !expected.equals(actual)) {
            throw invalidResponse("AI service 返回了不一致的 conversationId");
        }
        return actual;
    }

    /**
     * 为 Query 结果续聊生成有长度上限的内部请求 ID。
     *
     * <p>后缀由宿主固定添加，只用于同一首轮请求的受控续聊，不能作为新的独立回合
     * 绕过客户端请求 ID 约束。</p>
     */
    private String continuationRequestId(String clientRequestId) {
        String suffix = "#query-results";
        int limit = MAX_CLIENT_REQUEST_ID_LENGTH - suffix.length();
        String prefix = clientRequestId.length() <= limit
                ? clientRequestId
                : clientRequestId.substring(0, limit);
        return prefix + suffix;
    }

    /** 清理已超过重放窗口的回合结果，避免进程内缓存持续增长。 */
    private void pruneReplays(Instant now) {
        replayedTurns.entrySet().removeIf(
                entry -> !now.isBefore(entry.getValue().expiresAt())
        );
    }

    /** 去除输入首尾空白，并把空字符串统一视为未提供。 */
    private String normalize(String value) {
        String normalized = value == null ? "" : value.trim();
        return normalized.isBlank() ? null : normalized;
    }

    /** 模型未给出可用消息时使用稳定的宿主提示语。 */
    private String defaultMessage(String message, String fallback) {
        return message == null || message.isBlank() ? fallback : message.trim();
    }

    /** 构造“上游违反 AI 决策契约”的统一网关错误。 */
    private ApiException invalidResponse(String message) {
        return new ApiException(
                HttpStatus.BAD_GATEWAY,
                "AI_INVALID_RESPONSE",
                message
        );
    }

    /** 已成功完成的回合重放记录，包含请求指纹和到期时间。 */
    private record ReplayedTurn(
            String goal,
            String requestedConversationId,
            boolean requireConfirmation,
            String memoryContextId,
            AiContracts.TurnResponse response,
            Instant expiresAt
    ) {
    }

    /** 以请求 ID 和设置代次区分可安全重放的回合。 */
    private record ReplayKey(String clientRequestId, long settingsVersion) {
    }
}
