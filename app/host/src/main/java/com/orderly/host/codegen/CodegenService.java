package com.orderly.host.codegen;

import com.fasterxml.jackson.core.JsonProcessingException;
import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.orderly.host.api.ApiException;
import com.orderly.host.contract.ContractCatalog;
import com.orderly.host.contract.SystemModulePolicy;
import com.orderly.host.modulecontrol.ModuleControlInterfaces;
import com.orderly.host.modulecontrol.ModulePreferencesService;
import com.orderly.host.modulecontrol.ModuleRefreshService;
import com.orderly.host.event.ExecutionJournal;
import com.orderly.host.runtime.WorkspaceRuntime;
import com.orderly.host.theme.ThemeCatalog;
import com.orderly.kernel.ModuleInvocation;
import com.orderly.kernel.ModuleResult;
import com.orderly.kernel.ModuleRuntime;
import com.orderly.kernel.OrderlyModule;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.io.ClassPathResource;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.lang.reflect.Executable;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.lang.reflect.Type;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.FutureTask;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Stream;

/**
 * Host orchestration for the built-in module and motion generation studio.
 *
 * <p>The module owns prompts and model-output normalization. This service validates
 * declarative file proposals, records every file step, builds candidates in a
 * separate workspace, starts a mirror host, and applies accepted versions without
 * restarting the current application. Project source replacement moves old versions
 * into the application trash and records them in the version ledger.</p>
 */
@Service
public class CodegenService {

    private static final Logger LOGGER = LoggerFactory.getLogger(CodegenService.class);
    private static final int SCHEMA_VERSION = 1;
    private static final int PLAN_HISTORY_SCHEMA_VERSION = 1;
    private static final int MAX_GENERATION_TASKS = 32;
    private static final int MAX_REFERENCE_BYTES = 64 * 1024;
    private static final String PREVIEW_FRAME_SCHEMA = "contracts/codegen-generation-task.schema.json";
    private static final String PROPOSAL_SCHEMA = "contracts/codegen-proposal-result.schema.json";
    private static final String PLAN_HISTORY_SCHEMA = "contracts/codegen-plan-history.schema.json";
    private static final String MODULE_SCHEMA = "contracts/module.schema.json";
    private static final String MODULE_UI_SCHEMA = "contracts/module-ui.schema.json";
    private static final String FRAMEWORK_TOKENS = "static/styles/tokens.css";
    private static final List<String> THEME_STYLE_FILES = List.of("tokens.css", "motion.css");
    private static final int MAX_TEXT_FILES = 80;
    private static final long MAX_INPUT_BYTES = 700L * 1024L;
    private static final long MAX_STEP_BYTES = 400L * 1024L;
    private static final Pattern MODULE_ID = Pattern.compile("module_[a-z0-9_]+");
    private static final Pattern THEME_ID = Pattern.compile("[a-z][a-z0-9_-]{0,63}");
    private static final String MODULE_RESOURCE_ROOT = "src/main/resources/";
    private static final String MODULE_SPI_PATH =
            MODULE_RESOURCE_ROOT + "META-INF/services/com.orderly.kernel.OrderlyModule";
    private static final Set<String> MODULE_UI_PATHS = Set.of(
            MODULE_RESOURCE_ROOT + "orderly-ui/module.json",
            MODULE_RESOURCE_ROOT + "orderly-ui/module.js",
            MODULE_RESOURCE_ROOT + "orderly-ui/module.css"
    );
    private static final String MODULE_CSS_PATH = MODULE_RESOURCE_ROOT + "orderly-ui/module.css";
    private static final List<String> MODULE_SHELL_LAYOUT_MARKERS = List.of(
            "--sidebar-width",
            "--sidebar-expanded-width",
            ".app-shell",
            ".app-main",
            ".sidebar",
            "#sidebar",
            "#main-content"
    );
    private static final TypeReference<List<Map<String, Object>>> INTERFACE_ROWS =
            new TypeReference<>() {};
    private static final TypeReference<List<CodegenVersion>> VERSION_LIST =
            new TypeReference<>() {
            };
    private static final Set<String> TEXT_EXTENSIONS = Set.of(
            ".css", ".html", ".java", ".js", ".json", ".md", ".mjs",
            ".properties", ".py", ".svg", ".txt", ".xml"
    );

    private final ObjectMapper objectMapper;
    private final WorkspaceRuntime runtime;
    private final ContractCatalog catalog;
    private final ModulePreferencesService preferences;
    private final ModuleRefreshService moduleRefresh;
    private final ThemeCatalog themeCatalog;
    private final ExecutionJournal journal;
    private final CodegenProposalRunner proposalRunner;
    private final CodegenPreviewService previewService;
    private final Path repositoryRoot;
    private final Object moduleSourceLock = new Object();
    private final Path moduleSourceDirectory;
    private final Path themesDirectory;
    private final Path modulesDirectory;
    private final Path root;
    private final Path sessionsDirectory;
    private final Path workspacesDirectory;
    private final Path buildsDirectory;
    private final Path artifactsDirectory;
    private final Path versionsDirectory;
    private final Path trashDirectory;
    private final Path ledgerFile;
    private final Path planHistoryFile;
    private final Path repairSettingsFile;
    private final Object repairSettingsLock = new Object();
    private final Map<String, Integer> candidateVersionCounters = new LinkedHashMap<>();
    // Access is serialized with generationTasks so review and build admission share one authority.
    private String activePlanId = "";
    private final Map<String, PendingQuestion> questions = new LinkedHashMap<>();

    private record PendingQuestion(GenerateRequest request, boolean planning, List<PlanItem> plan,
                                   String planId, String activePlanId, PlanRevision revision, List<Clarification> history,
                                   UUID answerId) {}
    private record Clarification(String question, String answer) {}
    private static final class NeedsClarification extends RuntimeException {
        NeedsClarification(String question) { super(question); }
    }

    private void requireConcreteRequest(String value) {
        String plain = java.text.Normalizer.normalize(trim(value), java.text.Normalizer.Form.NFKC)
                .replaceAll("[\\p{P}\\s]+$", "").toLowerCase(Locale.ROOT);
        if (plain.isBlank() || plain.matches("[\\p{Nd}]+") || Set.of("嗯", "哦", "好", "好的", "可以", "ok",
                "测试", "test", "你好", "hello", "hi", "优化一下", "修改一下", "改一下").contains(plain)) {
            throw invalidRequest("请说明要改什么，例如「给列表加搜索」。");
        }
    }
    private boolean synchronousModuleGeneration;
    private final ExecutorService workers = Executors.newVirtualThreadPerTaskExecutor();
    private final Map<String, Object> sessionLocks = new ConcurrentHashMap<>();
    private final Map<String, BuildControl> activeBuilds = new ConcurrentHashMap<>();

    private static final class BuildControl {
        final UUID id = UUID.randomUUID();
        Thread worker;
        volatile boolean cancelled;
        boolean finalizing;
        boolean cleanupUnverified;

        void check() {
            if (cancelled) throw new CancellationException();
        }

        synchronized void finalizeBuild() {
            check();
            finalizing = true;
        }
    }
    private final Map<String, PausedRepair> pausedRepairs = new LinkedHashMap<>();
    private final Map<String, Set<UUID>> inlinePreviewOwners = new ConcurrentHashMap<>();
    private final Set<String> standalonePreviews = ConcurrentHashMap.newKeySet();
    private final Map<String, InstalledMirror> installedMirrors = new ConcurrentHashMap<>();
    private final Map<String, GenerationTask> generationTasks = new LinkedHashMap<>();

    public CodegenService(
            ObjectMapper objectMapper,
            WorkspaceRuntime runtime,
            ContractCatalog catalog,
            ModulePreferencesService preferences,
            ModuleRefreshService moduleRefresh,
            ThemeCatalog themeCatalog,
            ExecutionJournal journal,
            CodegenProposalRunner proposalRunner,
            CodegenPreviewService previewService,
            @Value("${orderly.module-source-dir:Module}") String moduleSourceDirectory,
            @Value("${orderly.themes-dir:themes}") String themesDirectory,
            @Value("${orderly.modules-dir:target/orderly-modules}") String modulesDirectory
    ) {
        this.objectMapper = objectMapper;
        this.runtime = runtime;
        this.catalog = catalog;
        this.preferences = preferences;
        this.moduleRefresh = moduleRefresh;
        this.themeCatalog = themeCatalog;
        this.journal = journal;
        this.proposalRunner = proposalRunner;
        this.previewService = previewService;
        this.moduleSourceDirectory = Path.of(moduleSourceDirectory).toAbsolutePath().normalize();
        this.themesDirectory = Path.of(themesDirectory).toAbsolutePath().normalize();
        this.modulesDirectory = Path.of(modulesDirectory).toAbsolutePath().normalize();
        this.repositoryRoot = commonProjectRoot(moduleSourceDirectory, themesDirectory);
        this.root = runtime.dataRoot().resolve("codegen").normalize();
        this.sessionsDirectory = root.resolve("sessions");
        this.workspacesDirectory = root.resolve("workspaces");
        this.buildsDirectory = root.resolve("builds");
        this.artifactsDirectory = root.resolve("artifacts");
        this.versionsDirectory = root.resolve("versions");
        this.trashDirectory = runtime.dataRoot().resolve("trash").resolve("codegen").normalize();
        this.ledgerFile = root.resolve("module-versions.json");
        this.planHistoryFile = root.resolve("plan-history.json");
        this.repairSettingsFile = root.resolve("repair-settings.json");
        initializeDirectories();
        initializeCandidateVersions();
        resetStalePreviews();
        reconcileVersions();
    }

    /** List recent sessions without exposing full proposed file contents. */
    public List<SessionSummary> sessions() {
        return storedSessions().stream().sorted(Comparator.comparing(CodegenSession::updatedAt).reversed())
                .map(SessionSummary::from).toList();
    }

    private List<CodegenSession> storedSessions() {
        if (!Files.isDirectory(sessionsDirectory, LinkOption.NOFOLLOW_LINKS)) {
            return List.of();
        }
        try (Stream<Path> files = Files.list(sessionsDirectory)) {
            return files
                    .filter(path -> path.getFileName().toString().endsWith(".json"))
                    .filter(path -> Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS))
                    .filter(path -> !Files.isSymbolicLink(path))
                    .map(this::readSession)
                    .toList();
        } catch (IOException exception) {
            throw new ApiException(
                    HttpStatus.INTERNAL_SERVER_ERROR,
                    "CODEGEN_SESSIONS_FAILED",
                    "读取生成会话失败"
            );
        }
    }

    /** Return one safe session projection. */
    public SessionView session(String sessionId) {
        return view(requireSession(sessionId));
    }

    /** Start one generation request and automatically build runnable candidates. */
    public SessionView generate(GenerateRequest request) {
        validateRequest(request);
        boolean module = "module".equals(trim(request.mode()));
        if (module) {
            requireConcreteRequest(request.prompt());
            synchronized (generationTasks) {
                requirePlanIdle();
                requireNoRejectedPlan(request);
                synchronousModuleGeneration = true;
            }
        }
        try {
            return generate(request, stage -> {}, usage -> {}, frame -> {}, UUID.randomUUID().toString(), null, List.of(), null, List.of(), null);
        } finally {
            if (module) {
                synchronized (generationTasks) {
                    synchronousModuleGeneration = false;
                }
            }
        }
    }

    public GenerationTaskView startGeneration(UUID id, GenerateRequest request) {
        return startGeneration(id, request, false, List.of(), "", null);
    }

    public GenerationTaskView startPlan(UUID id, GenerateRequest request) {
        if (!"module".equals(trim(request.mode()))) {
            throw new ApiException(HttpStatus.BAD_REQUEST, "CODEGEN_PLAN_MODE", "仅模块生成支持计划");
        }
        return startGeneration(id, request, true, List.of(), "", null);
    }

    public GenerationTaskView buildPlan(UUID id, String planTaskId) {
        synchronized (generationTasks) {
            GenerationTask existing = generationTasks.get(id.toString());
            if (existing != null && !existing.view().planning() && planTaskId.equals(existing.planTaskId())) {
                return existing.view();
            }
            GenerationTask plan = requireActivePlan(planTaskId);
            requireNoRejectedPlan(plan.request());
            for (GenerationTask task : generationTasks.values()) {
                if (!planTaskId.equals(task.planTaskId()) || id.toString().equals(task.view().taskId())) continue;
                var view = task.view();
                if (view.status() == GenerationStatus.RUNNING || (view.status() == GenerationStatus.GENERATED
                        && !Set.of("FAILED", "CANCELLED").contains(session(view.sessionId()).buildStatus()))) {
                    throw new ApiException(HttpStatus.CONFLICT, "CODEGEN_PLAN_ALREADY_BUILDING", "该计划已有构建任务");
                }
            }
            return startGeneration(id, plan.request(), false, plan.view().plan(), planTaskId, null);
        }
    }

    public PlanHistory planHistory() {
        synchronized (generationTasks) {
            return new PlanHistory(activePlanId, readPlanVersions());
        }
    }

    public PlanHistory reviewPlan(String planId, JsonNode body) {
        validatePlanRequest(body, "review", "计划批注格式无效");
        int index = body.path("index").intValue();
        String comment = checkedPlanText(body.path("comment").textValue(), 1000);
        boolean rejected = body.path("rejected").booleanValue();
        synchronized (generationTasks) {
            requirePlanIdle();
            GenerationTask plan = requireActivePlan(planId);
            if (index < 0 || index >= plan.view().plan().size()) throw invalidRequest("计划步骤不存在");
            List<PlanVersion> versions = readPlanVersions();
            PlanVersion current = findPlanVersion(versions, planId);
            List<PlanReview> reviews = new ArrayList<>(current.reviews());
            reviews.removeIf(review -> review.index() == index);
            if (!comment.isBlank() || rejected) reviews.add(new PlanReview(index, comment, rejected));
            reviews.sort(Comparator.comparingInt(PlanReview::index));
            PlanVersion updated = new PlanVersion(current.id(), current.parentId(), current.createdAt(),
                    current.targetModuleId(), current.sourceSessionId(), current.prompt(), current.plan(),
                    List.copyOf(reviews), current.draft(), current.attachments());
            return new PlanHistory(activePlanId, replacePlanVersion(versions, updated));
        }
    }

    public GenerationTaskView revisePlan(UUID id, String planId, JsonNode body) {
        validatePlanRequest(body, "revise", "计划修改说明格式无效");
        String instruction = checkedPlanText(body.path("instruction").textValue(), 8000);
        synchronized (generationTasks) {
            String hash = revisionRequestHash(planId, instruction);
            GenerationTask existing = generationTasks.get(id.toString());
            if (existing != null) {
                if (!hash.equals(existing.requestHash())) throw taskIdConflict();
                return existing.view();
            }
            requirePlanIdle();
            GenerationTask plan = requireActivePlan(planId);
            PlanVersion current = findPlanVersion(readPlanVersions(), planId);
            if (instruction.isBlank() && current.reviews().isEmpty()) throw invalidRequest("请填写修改说明或逐条批注");
            PlanRevision revision = new PlanRevision(instruction, plan.view().plan(), current.reviews());
            return startGeneration(id, plan.request(), true, List.of(), planId, revision);
        }
    }

    public PlanHistory clearPlan(JsonNode body) {
        validatePlanRequest(body, "clear", "清空计划请求格式无效");
        String planId = body.path("planTaskId").textValue();
        String draft = checkedPlanText(body.path("draft").textValue(), 8000);
        List<Attachment> attachments = new ArrayList<>();
        for (JsonNode attachment : body.path("attachments")) {
            attachments.add(new Attachment(attachment.path("name").textValue(), attachment.path("content").textValue()));
        }
        validateAttachments(attachments);
        synchronized (generationTasks) {
            requirePlanIdle();
            if (!planId.equals(activePlanId)) throw planUnavailable();
            List<PlanVersion> versions = readPlanVersions();
            if (!planId.isEmpty()) {
                PlanVersion current = findPlanVersion(versions, planId);
                versions = replacePlanVersion(versions, new PlanVersion(current.id(), current.parentId(),
                        current.createdAt(), current.targetModuleId(), current.sourceSessionId(), current.prompt(),
                        current.plan(), current.reviews(), draft, List.copyOf(attachments)));
            } else if (!draft.isBlank() || !attachments.isEmpty()) {
                versions = addPlanVersion(versions, new PlanVersion(UUID.randomUUID().toString(), "",
                        Instant.now().toString(), "", "", "", List.of(), List.of(), draft, List.copyOf(attachments)));
            }
            activePlanId = "";
            return new PlanHistory(activePlanId, versions);
        }
    }

    private void requirePlanIdle() {
        if (synchronousModuleGeneration
                || generationTasks.values().stream().anyMatch(task -> task.view().status() == GenerationStatus.RUNNING)) {
            throw new ApiException(HttpStatus.CONFLICT, "CODEGEN_GENERATION_BUSY", "生成正在执行，请结束后再操作计划");
        }
        for (GenerationTask task : generationTasks.values()) {
            if (!activePlanId.isEmpty() && activePlanId.equals(task.planTaskId())
                    && task.view().status() == GenerationStatus.GENERATED
                    && Set.of("PENDING", "QUEUED", "BUILDING").contains(requireSession(task.view().sessionId()).build().status())) {
                throw new ApiException(HttpStatus.CONFLICT, "CODEGEN_GENERATION_BUSY", "构建正在执行，请结束后再操作计划");
            }
        }
    }

    private GenerationTask requireActivePlan(String planId) {
        GenerationTask plan = generationTasks.get(planId);
        if (!activePlanId.equals(planId) || plan == null || plan.view().status() != GenerationStatus.PLANNED) {
            throw planUnavailable();
        }
        return plan;
    }

    private ApiException planUnavailable() {
        return new ApiException(HttpStatus.CONFLICT, "CODEGEN_PLAN_UNAVAILABLE", "该计划已不再活动，请使用当前计划");
    }

    private boolean matchesPlanTarget(GenerateRequest request, GenerateRequest plan) {
        return "module".equals(trim(request.mode()))
                && trim(request.targetModuleId()).equals(trim(plan.targetModuleId()))
                && trim(request.sourceSessionId()).equals(trim(plan.sourceSessionId()));
    }

    private void requireNoRejectedPlan(GenerateRequest request) {
        if (!"module".equals(trim(request.mode())) || activePlanId.isEmpty()) return;
        GenerationTask current = requireActivePlan(activePlanId);
        if (matchesPlanTarget(request, current.request())
                && findPlanVersion(readPlanVersions(), activePlanId).reviews().stream().anyMatch(PlanReview::rejected)) {
            throw new ApiException(HttpStatus.CONFLICT, "CODEGEN_PLAN_REJECTED", "计划有否定项，请重新计划后再构建");
        }
    }

    private void validatePlanRequest(JsonNode body, String definition, String error) {
        JsonNode contract = readSchema(PLAN_HISTORY_SCHEMA);
        if (body == null || !matchesProposalSchema(body, contract.path("$defs").path(definition), contract)) {
            throw invalidRequest(error);
        }
    }

    private String checkedPlanText(String value, int maximum) {
        if (value.indexOf(0) >= 0 || value.length() > maximum) throw invalidRequest("计划文字超过限制或包含无效字符");
        return value;
    }

    private ApiException taskIdConflict() {
        return new ApiException(HttpStatus.CONFLICT, "CODEGEN_TASK_ID_CONFLICT", "生成任务标识已用于其他请求");
    }

    private String revisionRequestHash(String planId, String instruction) {
        return "revision:" + generationRequestHash(List.of(planId, instruction));
    }

    private GenerationTaskView startGeneration(UUID id, GenerateRequest request, boolean planning,
                                               List<PlanItem> plan, String planTaskId, PlanRevision revision) {
        return startGeneration(id, request, planning, plan, planTaskId, revision, List.of());
    }

    public GenerationTaskView answerQuestion(UUID id, String parentId, JsonNode body) {
        if (!body.isObject() || body.size() != 1 || !body.path("answer").isTextual()) {
            throw invalidRequest("回答格式无效");
        }
        String answer = checkedPlanText(body.path("answer").textValue(), 8000);
        if (answer.isBlank()) throw invalidRequest("请填写回答");
        synchronized (generationTasks) {
            PendingQuestion pending = questions.get(parentId);
            if (pending == null || (pending.answerId() == null
                    ? !activePlanId.equals(pending.activePlanId()) : !pending.answerId().equals(id))) {
                throw new ApiException(HttpStatus.CONFLICT, "CODEGEN_QUESTION_EXPIRED", "该追问已失效，请重新提交需求");
            }
            var history = new ArrayList<>(pending.history());
            history.add(new Clarification(generationTask(parentId).message(), answer));
            GenerationTaskView result = startGeneration(id, pending.request(), pending.planning(), pending.plan(),
                    pending.planId(), pending.revision(), List.copyOf(history));
            if (questions.containsKey(parentId)) {
                questions.put(parentId, new PendingQuestion(pending.request(), pending.planning(), pending.plan(),
                        pending.planId(), pending.activePlanId(), pending.revision(), pending.history(), id));
            }
            return result;
        }
    }

    private GenerationTaskView startGeneration(UUID id, GenerateRequest request, boolean planning,
                                               List<PlanItem> plan, String planTaskId, PlanRevision revision,
                                               List<Clarification> clarifications) {
        validateRequest(request);
        if ("module".equals(trim(request.mode())) && plan.isEmpty() && clarifications.isEmpty()) {
            if (revision == null) requireConcreteRequest(request.prompt());
            else if (revision.reviews().isEmpty() || !revision.instruction().isBlank()) {
                requireConcreteRequest(revision.instruction());
            }
        }
        String taskId = id.toString();
        String requestHash = revision == null ? generationRequestHash(request) + ":" + planning + ":" + planTaskId
                : revisionRequestHash(planTaskId, revision.instruction());
        if (!clarifications.isEmpty()) requestHash += ":" + generationRequestHash(clarifications);
        synchronized (generationTasks) {
            GenerationTask existing = generationTasks.get(taskId);
            if (existing != null) {
                if (!existing.requestHash().equals(requestHash)) {
                    throw taskIdConflict();
                }
                return existing.view();
            }
            if (synchronousModuleGeneration
                    || generationTasks.values().stream().anyMatch(task -> task.view().status() == GenerationStatus.RUNNING)) {
                throw new ApiException(HttpStatus.CONFLICT, "CODEGEN_GENERATION_BUSY", "已有候选正在生成");
            }
            if (planning && readPlanVersions().stream().anyMatch(version -> version.id().equals(taskId))) {
                throw taskIdConflict();
            }
            if (!planning) {
                requireNoRejectedPlan(request);
            } else if (revision == null && !activePlanId.isEmpty()
                    && matchesPlanTarget(request, requireActivePlan(activePlanId).request())) {
                throw new ApiException(HttpStatus.CONFLICT, "CODEGEN_PLAN_ALREADY_ACTIVE", "请修改或清空当前计划");
            }
            String started = Instant.now().toString();
            var first = new ProgressEvent(1, GenerationStage.PREPARING, GenerationStatus.RUNNING, started);
            var task = new GenerationTaskView(taskId, request.mode().trim(), GenerationStatus.RUNNING,
                    GenerationStage.PREPARING, started, "", "", List.of(first), null, List.of(), planning, plan);
            String diagnosticId = UUID.randomUUID().toString();
            String planAtStart = activePlanId;
            var worker = new FutureTask<Void>(() -> runGeneration(taskId, request, diagnosticId, planning,
                    plan, revision, clarifications, planAtStart), null);
            generationTasks.put(taskId, new GenerationTask(requestHash, task, worker, diagnosticId, planning ? request : null, planTaskId));
            try {
                workers.execute(worker);
            } catch (RejectedExecutionException exception) {
                generationTasks.remove(taskId);
                throw new ApiException(HttpStatus.SERVICE_UNAVAILABLE,
                        "CODEGEN_GENERATION_UNAVAILABLE", "生成器当前无法接收新任务");
            }
            if (generationTasks.size() > MAX_GENERATION_TASKS) {
                generationTasks.keySet().stream().filter(key -> !key.equals(activePlanId)).findFirst()
                         .ifPresent(key -> { generationTasks.remove(key); questions.remove(key); });
            }
            return task;
        }
    }

    private String generationRequestHash(Object request) {
        try {
            byte[] bytes = objectMapper.writeValueAsBytes(request);
            return HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
        } catch (JsonProcessingException | NoSuchAlgorithmException exception) {
            throw new IllegalStateException("无法计算生成请求标识", exception);
        }
    }

    public GenerationTaskView generationTask(String taskId) {
        synchronized (generationTasks) {
            GenerationTask task = generationTasks.get(taskId);
            if (task == null) {
                throw new ApiException(HttpStatus.NOT_FOUND, "CODEGEN_TASK_NOT_FOUND", "生成任务已失效");
            }
            return task.view();
        }
    }

    public GenerationTaskView cancelGeneration(String taskId) {
        synchronized (generationTasks) {
            GenerationTaskView view = generationTask(taskId);
            if (view.status() == GenerationStatus.NEEDS_CLARIFICATION) {
                PendingQuestion pending = questions.get(taskId);
                if (pending != null && pending.answerId() == null) {
                    questions.remove(taskId);
                    updateGenerationTask(taskId, GenerationStatus.CANCELLED, null, "", "");
                }
                return generationTask(taskId);
            }
            if (view.status() != GenerationStatus.RUNNING) {
                return view;
            }
            if ("motion".equals(view.mode()) && view.stage() == GenerationStage.VALIDATING) {
                throw new ApiException(HttpStatus.CONFLICT, "CODEGEN_GENERATION_ALREADY_RECEIVED",
                        "完整提案已返回，正在校验候选");
            }
            GenerationTask task = generationTasks.get(taskId);
            updateGenerationTask(taskId, GenerationStatus.CANCELLED, null, "", "");
            LOGGER.info("codegen_task diagnosticId={} outcome=cancelled source=user stage={}",
                    task.diagnosticId(), view.stage());
            task.worker().cancel(true);
            return generationTask(taskId);
        }
    }

    private void runGeneration(String taskId, GenerateRequest request, String diagnosticId,
                               boolean planning, List<PlanItem> plan, PlanRevision revision,
                               List<Clarification> clarifications, String planAtStart) {
        try {
            SessionView session = generate(request, stage -> advanceGeneration(taskId, stage),
                    usage -> recordModelUsage(taskId, usage),
                    frame -> recordPreviewFrame(taskId, frame), diagnosticId, planning ? taskId : null, plan, revision, clarifications, taskId);
            updateGenerationTask(taskId, GenerationStatus.GENERATED, null, session.sessionId(), "");
            LOGGER.info("codegen_task diagnosticId={} outcome=candidate_created sessionId={}",
                    diagnosticId, session.sessionId());
        } catch (NeedsClarification question) {
            synchronized (generationTasks) {
                GenerationTask task = generationTasks.get(taskId);
                if (task == null || task.view().status() != GenerationStatus.RUNNING) return;
                GenerationTaskView old = task.view();
                var clean = new GenerationTaskView(old.taskId(), old.mode(), old.status(), old.stage(),
                        old.startedAt(), "", "", old.events(), old.modelUsage(), List.of(), old.planning(), List.of());
                generationTasks.put(taskId, new GenerationTask(task.requestHash(), clean, task.worker(),
                        task.diagnosticId(), task.request(), task.planTaskId()));
                questions.put(taskId, new PendingQuestion(request, planning, plan, task.planTaskId(), planAtStart,
                        revision, clarifications, null));
                updateGenerationTask(taskId, GenerationStatus.NEEDS_CLARIFICATION, null, "", question.getMessage());
            }
        } catch (PlanReady result) {
            synchronized (generationTasks) {
                GenerationTask task = generationTasks.get(taskId);
                if (task == null || task.view().status() != GenerationStatus.RUNNING) return;
                GenerationTaskView old = task.view();
                try {
                    addPlanVersion(readPlanVersions(), new PlanVersion(taskId, task.planTaskId(), Instant.now().toString(),
                            trim(request.targetModuleId()), trim(request.sourceSessionId()), request.prompt(),
                            result.items, List.of(), "", List.of()));
                } catch (RuntimeException failure) {
                    failGeneration(taskId, diagnosticId, request, failure);
                    return;
                }
                activePlanId = taskId;
                var view = new GenerationTaskView(old.taskId(), old.mode(), old.status(), old.stage(),
                        old.startedAt(), "", "", old.events(), old.modelUsage(), List.of(), true, result.items);
                generationTasks.put(taskId, new GenerationTask(task.requestHash(), view, task.worker(),
                        task.diagnosticId(), task.request(), task.planTaskId()));
                updateGenerationTask(taskId, GenerationStatus.PLANNED, null, "", "");
            }
        } catch (ApiException exception) {
            if ("CODEGEN_NO_CANDIDATE".equals(exception.code())) {
                updateGenerationTask(taskId, GenerationStatus.NO_CANDIDATE, GenerationStage.VALIDATING,
                        "", exception.getMessage());
                return;
            }
            failGeneration(taskId, diagnosticId, request, exception);
        } catch (RuntimeException exception) {
            failGeneration(taskId, diagnosticId, request, exception);
        }
    }

    private void failGeneration(String taskId, String diagnosticId, GenerateRequest request,
                                RuntimeException exception) {
        GenerationStage stage;
        synchronized (generationTasks) {
            GenerationTask task = generationTasks.get(taskId);
            if (task == null || task.view().status() != GenerationStatus.RUNNING) {
                return;
            }
            stage = task.view().stage();
        }
        String message = exception instanceof ApiException api && "CODEGEN_INVALID_PLAN".equals(api.code())
                ? api.getMessage() : switch (stage) {
            case PREPARING -> {
                if (exception instanceof ApiException api && Set.of("CODEGEN_MODULE_NOT_FOUND",
                        "CODEGEN_SESSION_NOT_FOUND", "CODEGEN_CANDIDATE_UNAVAILABLE",
                        "CODEGEN_CANDIDATE_TARGET_MISMATCH", "CODEGEN_SOURCE_CHANGED").contains(api.code())) {
                    yield api.getMessage() + "。诊断 ID " + diagnosticId;
                }
                yield "无法准备生成上下文，请检查目标后重试。诊断 ID " + diagnosticId;
            }
            case WAITING_FOR_MODEL, MODEL_OUTPUT -> {
                if (exception instanceof ApiException api) {
                    if (api.details().containsKey("diagnosticId")) {
                        yield api.getMessage();
                    }
                    if ("CODEGEN_AGENT_TIMEOUT".equals(api.code())) {
                        yield "等待模型返回超时，请重试。";
                    }
                }
                yield "模型提案生成失败，请检查模型设置或连接后重试。";
            }
            case VALIDATING -> {
                if (exception instanceof ApiException api && "CODEGEN_INVALID_PROPOSAL".equals(api.code())) {
                    ApiException publicError = publicProposalFailure(api);
                    String location = api.details().get("candidateDiagnostic") instanceof CandidateDiagnostic d
                            ? "。位置：" + d.label() : "";
                    String attempts = api.details().get("repairCount") instanceof Integer count
                            ? "。自动修复未通过（当前错误 " + count + " 次，整单 "
                                + api.details().get("repairTotal") + " 次），请调整提示词后重试" : "";
                    yield publicError.getMessage() + location + attempts + "。诊断 ID " + diagnosticId;
                }
                yield "候选提案校验或保存失败，请调整需求后重试。诊断 ID " + diagnosticId;
            }
        };
        updateGenerationTask(taskId, GenerationStatus.FAILED, stage, "", message);
        String code = exception instanceof ApiException api ? api.code() : "UNEXPECTED";
        String target = trim(request.targetModuleId());
        String targetKind = request.sourceSessionId() != null ? "candidate"
                : "motion".equals(trim(request.mode())) ? "motion" : target.isBlank() ? "new" : "module";
        LOGGER.warn("codegen_task diagnosticId={} outcome=failure stage={} code={} targetKind={} targetModuleId={}",
                diagnosticId, stage, code, targetKind, MODULE_ID.matcher(target).matches() ? target : "");
    }

    private void advanceGeneration(String taskId, GenerationStage stage) {
        synchronized (generationTasks) {
            GenerationTask task = generationTasks.get(taskId);
            if (stage == GenerationStage.MODEL_OUTPUT) {
                if (task == null || task.view().status() != GenerationStatus.RUNNING
                        || task.view().stage() != GenerationStage.WAITING_FOR_MODEL) {
                    return;
                }
            } else if (task == null || task.view().status() != GenerationStatus.RUNNING) {
                throw new CancellationException();
            }
            updateGenerationTask(taskId, GenerationStatus.RUNNING, stage, "", "");
        }
    }

    private void updateGenerationTask(String taskId, GenerationStatus status, GenerationStage stage,
                                      String sessionId, String message) {
        synchronized (generationTasks) {
            GenerationTask task = generationTasks.get(taskId);
            if (task == null) return;
            boolean dismissingQuestion = task.view().status() == GenerationStatus.NEEDS_CLARIFICATION
                    && status == GenerationStatus.CANCELLED;
            if (task.view().status() != GenerationStatus.RUNNING && !dismissingQuestion) return;
            GenerationTaskView previous = task.view();
            var current = stage == null ? previous.stage() : stage;
            var events = new ArrayList<>(previous.events());
            if (dismissingQuestion) events.removeLast();
            events.add(new ProgressEvent(events.size() + 1, current, status, Instant.now().toString()));
            var view = new GenerationTaskView(taskId, previous.mode(), status,
                    current, previous.startedAt(), sessionId, message, List.copyOf(events), previous.modelUsage(),
                    previous.previewFrames(), previous.planning(), previous.plan());
            generationTasks.put(taskId, new GenerationTask(task.requestHash(), view, task.worker(), task.diagnosticId(), task.request(), task.planTaskId()));
        }
    }

    private void recordModelUsage(String taskId, CodegenProposalRunner.ModelUsage usage) {
        synchronized (generationTasks) {
            GenerationTask task = generationTasks.get(taskId);
            if (task == null || task.view().status() != GenerationStatus.RUNNING) return;
            GenerationTaskView old = task.view();
            var view = new GenerationTaskView(old.taskId(), old.mode(), old.status(), old.stage(),
                    old.startedAt(), old.sessionId(), old.message(), old.events(), usage, old.previewFrames(), old.planning(), old.plan());
            generationTasks.put(taskId, new GenerationTask(task.requestHash(), view, task.worker(), task.diagnosticId(), task.request(), task.planTaskId()));
        }
    }

    private void recordPreviewFrame(String taskId, JsonNode frame) {
        synchronized (generationTasks) {
            GenerationTask task = generationTasks.get(taskId);
            if (task == null || task.view().status() != GenerationStatus.RUNNING) return;
            GenerationTaskView old = task.view();
            JsonNode previous = old.previewFrames().isEmpty() ? null : old.previewFrames().getLast();
            String stage = frame.path("stage").asText();
            if (previous == null ? !"LAYOUT".equals(stage)
                    : !"LAYOUT".equals(previous.path("stage").asText()) || !"STYLE".equals(stage)
                    || !previous.path("layout").equals(frame.path("layout"))) return;
            List<JsonNode> frames = previous == null ? List.of(frame) : List.of(previous, frame);
            var view = new GenerationTaskView(old.taskId(), old.mode(), old.status(), old.stage(),
                    old.startedAt(), old.sessionId(), old.message(), old.events(), old.modelUsage(), frames, old.planning(), old.plan());
            generationTasks.put(taskId, new GenerationTask(task.requestHash(), view, task.worker(), task.diagnosticId(), task.request(), task.planTaskId()));
        }
    }

    private void recordPlanItem(String taskId, JsonNode item, JsonNode schema, JsonNode contract) {
        if (!matchesProposalSchema(item, schema.path("items"), contract)) return;
        String title = item.path("title").asText().strip();
        String detail = item.path("detail").asText().strip();
        if (title.isEmpty() || detail.isEmpty()) return;
        synchronized (generationTasks) {
            GenerationTask task = generationTasks.get(taskId);
            if (task == null || task.view().status() != GenerationStatus.RUNNING) return;
            GenerationTaskView old = task.view();
            if (old.plan().size() >= schema.path("maxItems").asInt()) return;
            var items = new ArrayList<>(old.plan());
            items.add(new PlanItem(title, detail));
            var view = new GenerationTaskView(old.taskId(), old.mode(), old.status(), old.stage(),
                    old.startedAt(), old.sessionId(), old.message(), old.events(), old.modelUsage(),
                    old.previewFrames(), true, List.copyOf(items));
            generationTasks.put(taskId, new GenerationTask(task.requestHash(), view, task.worker(),
                    task.diagnosticId(), task.request(), task.planTaskId()));
        }
    }

    public record ProgressEvent(int sequence, GenerationStage stage, GenerationStatus status, String at) {}

    private static void checkClarification(JsonNode value) {
        if (!value.isObject() || !value.has("question")) return;
        JsonNode question = value.path("question");
        if (value.size() != 1 || !question.isTextual() || question.textValue().isBlank()
                || question.textValue().length() > 500 || question.textValue().lines().count() != 1) {
            throw new ApiException(HttpStatus.BAD_GATEWAY, "CODEGEN_INVALID_PLAN", "模型追问格式无效");
        }
        throw new NeedsClarification(question.textValue().strip());
    }

    public enum GenerationStatus { RUNNING, PLANNED, GENERATED, NO_CANDIDATE, NEEDS_CLARIFICATION, FAILED, CANCELLED }

    public enum GenerationStage { PREPARING, WAITING_FOR_MODEL, MODEL_OUTPUT, VALIDATING }

    public record GenerationTaskView(
            String taskId, String mode, GenerationStatus status, GenerationStage stage,
            String startedAt, String sessionId, String message,
            List<ProgressEvent> events, CodegenProposalRunner.ModelUsage modelUsage, List<JsonNode> previewFrames,
            boolean planning, List<PlanItem> plan
    ) {}

    private record GenerationTask(String requestHash, GenerationTaskView view,
                                  FutureTask<Void> worker, String diagnosticId, GenerateRequest request, String planTaskId) {}

    public record PlanItem(String title, String detail) {}
    public record PlanReview(int index, String comment, boolean rejected) {}
    public record PlanVersion(String id, String parentId, String createdAt, String targetModuleId,
                              String sourceSessionId, String prompt, List<PlanItem> plan,
                              List<PlanReview> reviews, String draft, List<Attachment> attachments) {}
    public record PlanHistory(String activePlanId, List<PlanVersion> versions) {}
    private record PlanRevision(String instruction, List<PlanItem> plan, List<PlanReview> reviews) {}
    private record StoredPlanHistory(int schemaVersion, List<PlanVersion> versions) {}

    private List<PlanVersion> readPlanVersions() {
        if (!Files.exists(planHistoryFile, LinkOption.NOFOLLOW_LINKS)) return List.of();
        try {
            if (!Files.isRegularFile(planHistoryFile, LinkOption.NOFOLLOW_LINKS)) throw new IOException();
            StoredPlanHistory history = objectMapper.readValue(planHistoryFile.toFile(), StoredPlanHistory.class);
            if (history == null || history.schemaVersion() != PLAN_HISTORY_SCHEMA_VERSION || history.versions() == null) throw new IOException();
            return List.copyOf(history.versions());
        } catch (IOException exception) {
            throw new ApiException(HttpStatus.INTERNAL_SERVER_ERROR, "CODEGEN_PLAN_HISTORY_FAILED", "无法读取计划历史");
        }
    }

    private List<PlanVersion> addPlanVersion(List<PlanVersion> versions, PlanVersion version) {
        List<PlanVersion> result = new ArrayList<>(versions.size() + 1);
        result.add(version);
        result.addAll(versions);
        return savePlanVersions(result);
    }

    private List<PlanVersion> replacePlanVersion(List<PlanVersion> versions, PlanVersion version) {
        return savePlanVersions(versions.stream().map(current -> current.id().equals(version.id())
                ? version : current).toList());
    }

    private List<PlanVersion> savePlanVersions(List<PlanVersion> versions) {
        writeJsonAtomically(planHistoryFile, new StoredPlanHistory(PLAN_HISTORY_SCHEMA_VERSION, versions));
        return List.copyOf(versions);
    }

    private PlanVersion findPlanVersion(List<PlanVersion> versions, String planId) {
        return versions.stream().filter(version -> version.id().equals(planId)).findFirst()
                .orElseThrow(this::planUnavailable);
    }

    private static final class PlanReady extends RuntimeException {
        private final List<PlanItem> items;

        private PlanReady(List<PlanItem> items) {
            this.items = List.copyOf(items);
        }
    }

    private SessionView generate(GenerateRequest request, Consumer<GenerationStage> progress,
                                 Consumer<CodegenProposalRunner.ModelUsage> usage,
                                 Consumer<JsonNode> preview, String diagnosticId, String planningTask,
                                 List<PlanItem> plan, PlanRevision revision,
                                 List<Clarification> clarifications, String runningTaskId) {
        String mode = request.mode().trim();
        String target = trim(request.targetModuleId());
        String themeId = trim(request.themeId());
        String motionTarget = trim(request.motionTarget());
        String sessionId = UUID.randomUUID().toString();
        Path workspace = workspaceFor(sessionId);
        try {
            Target resolved;
            String formalSourceHash = null;
            List<CodegenStep> inheritedSteps = List.of();
            Path reference;
            if (request.sourceSessionId() != null) {
                resolved = new Target(target, "module", "", workspace);
                CandidateSource source = copyCandidateSource(request.sourceSessionId(), target, workspace);
                formalSourceHash = source.formalSourceHash();
                inheritedSteps = source.steps();
                reference = workspace;
            } else if ("module".equals(mode)) {
                synchronized (moduleSourceLock) {
                    resolved = resolveTarget(mode, target, motionTarget, themeId);
                    formalSourceHash = resolved.sourceRoot() == null ? "" : hashTree(resolved.sourceRoot());
                    copyDirectoryIfPresent(resolved.sourceRoot(), workspace);
                    if (resolved.sourceRoot() != null && !formalSourceHash.equals(hashTree(workspace))) {
                        throw sourceChanged();
                    }
                }
                reference = workspace;
            } else {
                resolved = resolveTarget(mode, target, motionTarget, themeId);
                reference = resolved.sourceRoot();
            }
            return generateCandidate(request, progress, usage, preview, diagnosticId, resolved,
                    sessionId, workspace, formalSourceHash, inheritedSteps, snapshotTextFiles(reference), planningTask, plan, revision,
                    clarifications, runningTaskId);
        } catch (RuntimeException failure) {
            if (Files.isDirectory(workspace, LinkOption.NOFOLLOW_LINKS)
                    && !Files.exists(sessionsDirectory.resolve(sessionId + ".json"), LinkOption.NOFOLLOW_LINKS)) {
                try {
                    moveToTrash(workspace.getParent(), sessionId, "unfinished-workspace");
                } catch (RuntimeException cleanupFailure) {
                    failure.addSuppressed(cleanupFailure);
                }
            }
            throw failure;
        }
    }

    private SessionView generateCandidate(GenerateRequest request, Consumer<GenerationStage> progress,
                                          Consumer<CodegenProposalRunner.ModelUsage> usage,
                                          Consumer<JsonNode> preview, String diagnosticId, Target resolved,
                                          String sessionId, Path workspace, String formalSourceHash,
                                          List<CodegenStep> inheritedSteps, ReferenceSnapshot snapshot,
                                          String planningTask, List<PlanItem> plan, PlanRevision revision,
                                          List<Clarification> clarifications, String runningTaskId) {
        String mode = request.mode().trim();
        String themeId = trim(request.themeId());
        Map<String, String> currentFiles = snapshot.files();
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("mode", mode);
        payload.put("prompt", request.prompt().trim());
        JsonNode proposalSchema = readSchema(PROPOSAL_SCHEMA);
        payload.put("proposalSchema", proposalSchema);
        payload.put("targetModuleId", resolved.moduleId());
        payload.put("motionTarget", resolved.motionTarget());
        String referenceTheme = resolved.themeId().isBlank() ? themeId : resolved.themeId();
        payload.put("themeId", referenceTheme);
        payload.put("files", currentFiles);
        payload.put("omittedReferenceFiles", snapshot.omitted());
        payload.put("catalog", request.moduleCatalog() == null ? List.of() : request.moduleCatalog());
        payload.put("motionScopes", request.motionScopes() == null ? List.of() : request.motionScopes());
        payload.put("motionNodes", request.motionNodes() == null ? List.of() : request.motionNodes());
        payload.put(
                "motionAnnotations",
                request.motionAnnotations() == null ? List.of() : request.motionAnnotations()
        );

        boolean frameworkTarget = "framework".equals(resolved.motionTarget());
        Set<String> sharedVariables = sharedMotionVariables(referenceTheme, frameworkTarget);
        Set<String> promptVariables = new LinkedHashSet<>(sharedVariables);
        if (frameworkTarget) {
            THEME_STYLE_FILES.forEach(path -> promptVariables.addAll(
                    CodegenCssVariables.declared(currentFiles.getOrDefault(path, ""))));
        }
        payload.put("motionVariables", CodegenCssVariables.motionNames(promptVariables));
        payload.put("themeVariables", sharedVariables.stream()
                .filter(name -> name.length() <= 128).sorted().limit(512).toList());
        if ("module".equals(mode)) {
            payload.put("moduleSchema", readSchema(MODULE_SCHEMA));
            if (request.modelSource() != null) payload.put("modelSource", request.modelSource());
            payload.put("moduleUiSchema", readSchema(MODULE_UI_SCHEMA));
            payload.put("moduleJavaApi", Map.of(
                    "ModuleRuntime", publicSignatures(ModuleRuntime.class),
                    "ModuleInvocation", publicSignatures(ModuleInvocation.class),
                    "ModuleResult", publicSignatures(ModuleResult.class),
                    "OrderlyModule", publicSignatures(OrderlyModule.class)
            ));
            if (request.modelSettingsVersion() != null) payload.put("modelSettingsVersion", request.modelSettingsVersion());
            if (request.model() != null) payload.put("model", request.model());
            if (request.reasoningEffort() != null) payload.put("reasoningEffort", request.reasoningEffort());
            if (!request.attachments().isEmpty()) payload.put("attachments", request.attachments());
            payload.put("moduleSpi", moduleSpiSignatures());
        }

        if (!plan.isEmpty()) payload.put("plan", plan);
        boolean mayAsk = runningTaskId != null && "module".equals(mode) && plan.isEmpty() && clarifications.size() < 5;
        if (mayAsk) payload.put("allowClarification", true);
        if (!clarifications.isEmpty()) payload.put("clarifications", clarifications);
        if (planningTask != null) {
            JsonNode contract = readSchema(PREVIEW_FRAME_SCHEMA);
            JsonNode schema = contract.path("$defs").path("planItems");
            payload.remove("proposalSchema");
            payload.put("planSchema", schema);
            if (revision != null) payload.put("planRevision", revision);
            progress.accept(GenerationStage.WAITING_FOR_MODEL);
            JsonNode result = proposalRunner.propose(payload, () -> progress.accept(GenerationStage.MODEL_OUTPUT),
                    diagnosticId, usage, frame -> recordPlanItem(planningTask, frame.path("planItem"), schema, contract));
            progress.accept(GenerationStage.VALIDATING);
            if (mayAsk) checkClarification(result);
            JsonNode items = result.path("plan");
            if (!result.isObject() || result.size() != 1 || !matchesProposalSchema(items, schema, contract) || items.isEmpty()) {
                throw new ApiException(HttpStatus.BAD_GATEWAY, "CODEGEN_INVALID_PLAN", "模型返回的计划不符合格式");
            }
            var steps = new ArrayList<PlanItem>();
            for (JsonNode item : items) {
                String title = item.path("title").asText().strip();
                String detail = item.path("detail").asText().strip();
                if (title.isEmpty() || detail.isEmpty()) {
                    throw new ApiException(HttpStatus.BAD_GATEWAY, "CODEGEN_INVALID_PLAN", "模型返回的计划有空条目");
                }
                steps.add(new PlanItem(title, detail));
            }
            throw new PlanReady(steps);
        }

        Consumer<JsonNode> previewSink = ignored -> {};
        if (request.interactivePreview()) {
            JsonNode previewSchema = readSchema(PREVIEW_FRAME_SCHEMA);
            payload.put("interactivePreview", true);
            previewSink = frame -> {
                for (JsonNode variant : previewSchema.path("$defs").path("previewFrame").path("oneOf")) {
                    if (matchesProposalSchema(frame, variant, previewSchema)) {
                        preview.accept(frame);
                        return;
                    }
                }
            };
        }
        progress.accept(GenerationStage.WAITING_FOR_MODEL);
        JsonNode proposal = proposalRunner.propose(
                payload, () -> progress.accept(GenerationStage.MODEL_OUTPUT), diagnosticId, usage, previewSink);
        progress.accept(GenerationStage.VALIDATING);
        if (mayAsk) checkClarification(proposal);
        String kind = proposal.path("kind").asText("CANDIDATE");
        if (proposal.has("kind")) {
            boolean valid = false;
            for (JsonNode variant : proposalSchema.path("oneOf")) {
                if (matchesProposalSchema(proposal, variant, proposalSchema)) {
                    valid = true;
                    break;
                }
            }
            if (!valid) throw invalidProposal("提案结果与契约不符");
        }
        if ("NO_CANDIDATE".equals(kind)) {
            String reason = proposal.path("reason").asText();
            String message = switch (reason) {
                case "TARGET_UNCLEAR" -> "无法确定修改目标，请补充目标后重试。";
                case "OUT_OF_SCOPE" -> "需求超出生成器允许修改的范围，请调整后重试。";
                case "INSUFFICIENT_CONTEXT" -> "缺少必要上下文，请补充需求后重试。";
                default -> throw invalidProposal("无候选结果的原因无效");
            };
            throw new ApiException(HttpStatus.UNPROCESSABLE_ENTITY, "CODEGEN_NO_CANDIDATE", message,
                    Map.of("reason", reason));
        }
        String moduleId = proposal.path("moduleId").asText("");
        moduleId = "framework".equals(resolved.motionTarget()) ? ""
                : moduleId.isBlank() ? resolved.moduleId() : moduleId.trim();
        validateModuleId(mode, resolved, moduleId);
        String summary = proposal.path("summary").asText("").trim();
        if (summary.isBlank()) {
            throw invalidProposal("模型提案缺少摘要");
        }
        JsonNode rawSteps = proposal.path("steps");
        if (!rawSteps.isArray() || rawSteps.isEmpty() || rawSteps.size() > 48) {
            throw invalidProposal("模型提案必须包含 1 至 48 个文件步骤");
        }

        if ("motion".equals(mode)) {
            copyDirectoryIfPresent(resolved.sourceRoot(), workspace);
        }
        List<CodegenStep> steps = new ArrayList<>();
        long totalBytes = 0;
        Set<String> paths = new LinkedHashSet<>();
        for (int index = 0; index < rawSteps.size(); index++) {
            JsonNode rawStep = rawSteps.get(index);
            String path = safeProposalPath(rawStep.path("path").asText(""));
            path = normalizeProposalPath(mode, resolved, path);
            validateProposalPath(mode, resolved, moduleId, path);
            if (!paths.add(path)) {
                throw invalidProposal("模型提案包含重复文件路径：" + path);
            }
            String content = rawStep.path("content").asText(null);
            if (content == null) {
                throw invalidProposal("文件步骤缺少文本内容：" + path);
            }
            validateGeneratedModuleContent(mode, path, content);
            long bytes = content.getBytes(StandardCharsets.UTF_8).length;
            if (bytes > MAX_STEP_BYTES) {
                throw invalidProposal("单个生成文件超过 400 KiB：" + path);
            }
            totalBytes += bytes;
            if (totalBytes > 900L * 1024L) {
                throw invalidProposal("生成文件总量超过 900 KiB");
            }
            Path targetFile = workspace.resolve(path).normalize();
            requireInside(workspace, targetFile, "生成路径越过候选工作区");
            boolean existed = Files.isRegularFile(targetFile, LinkOption.NOFOLLOW_LINKS)
                    && !Files.isSymbolicLink(targetFile);
            String before = existed ? readText(targetFile) : "";
            if (!existed && Files.exists(targetFile, LinkOption.NOFOLLOW_LINKS)) {
                throw invalidProposal("生成路径不是普通文件：" + path);
            }
            writeText(targetFile, content);
            steps.add(new CodegenStep(
                    "s" + (index + 1),
                    index + 1,
                    boundedTitle(rawStep.path("title").asText(""), path),
                    path,
                    "GENERATED",
                    existed,
                    before,
                    content
            ));
        }
        ensureProposalComplete(mode, resolved, moduleId, workspace);
        RepairSettings limits = "module".equals(mode) ? repairSettings() : RepairSettings.DEFAULT;
        // Explicit legacy API overrides remain compatible; the module UI always uses its saved settings.
        int perError = "module".equals(mode)
                ? (request.repairAttempts() != null ? request.repairAttempts()
                        : request.interactivePreview() ? limits.perError() : 0) : 0;
        RepairBudget repairBudget = new RepairBudget(perError, limits.total());
        BuildRepair repair = repairBudget.limit == 0 ? null : new BuildRepair(request.prompt(), repairPayload(payload), repairBudget);
        JsonNode contract;
        String pauseMessage = "";
        CandidateDiagnostic pausePoint = null;
        try {
            contract = moduleId.isBlank() ? null : "module".equals(mode)
                    ? repairCandidateContract(request.prompt(), progress, usage, workspace, moduleId, steps, payload, repairBudget)
                    : readCandidateContract(workspace, moduleId);
        } catch (ApiException rejected) {
            if (repair == null || !(rejected.details().get("repairCount") instanceof Integer)
                    || !(rejected.details().get("candidateDiagnostic") instanceof CandidateDiagnostic point)) throw rejected;
            pausePoint = point;
            pauseMessage = "候选模块契约未通过校验：" + pausedRepairMessage(rejected, point, repairBudget);
            contract = null;
        }
        if ("module".equals(mode) && contract != null) {
            String queryId = textValue(contract.path("queries").path(0).path("id"));
            normalizeGeneratedModule(workspace, moduleId, steps, queryId);
            if (!inheritedSteps.isEmpty()) {
                steps = mergeCandidateSteps(inheritedSteps, steps);
            }
        }
        if (pauseMessage.isEmpty()) {
            validateMotionVariables(steps, workspace, frameworkTarget, sharedVariables);
        } else if (!inheritedSteps.isEmpty()) {
            steps = mergeCandidateSteps(inheritedSteps, steps);
        }
        Map<String, Object> interfaces = pauseMessage.isEmpty() ? extractInterfaces(workspace, contract) : Map.of();
        String now = Instant.now().toString();
        CodegenSession session = new CodegenSession(
                SCHEMA_VERSION,
                sessionId,
                mode,
                resolved.motionTarget(),
                resolved.themeId(),
                resolved.moduleId().isBlank() ? moduleId : resolved.moduleId(),
                moduleId,
                request.prompt().trim(),
                summary,
                "GENERATED",
                List.copyOf(steps),
                interfaces,
                formalSourceHash,
                pauseMessage.isEmpty() ? new BuildState("PENDING", "", "", "", "")
                        : new BuildState("FAILED", pauseMessage, "", now, now),
                new PreviewState("STOPPED", "", ""),
                "",
                "",
                now,
                now,
                null
        );
        synchronized (generationTasks) {
            if (runningTaskId != null && (!generationTasks.containsKey(runningTaskId)
                    || generationTasks.get(runningTaskId).view().status() != GenerationStatus.RUNNING)) {
                throw new CancellationException();
            }
            saveSession(session);
            journal.append(
                    "CODEGEN",
                    "MODULE_CONTROL",
                    sessionId,
                    null,
                    SystemModulePolicy.CODEGEN_MODULE_ID,
                    "generate",
                    "GENERATED",
                    "已生成候选文件步骤：" + steps.size()
            );
            if (!pauseMessage.isEmpty()) {
                rememberRepair(sessionId, repair, pausePoint);
            } else if (requiresBuild(session)) {
                buildAsync(sessionId, repair);
            } else {
                String finishedAt = Instant.now().toString();
                saveSession(session.withBuild(
                        new BuildState(
                                "READY",
                                "主题候选无需 JAR 构建",
                                "",
                                now,
                                finishedAt
                        ),
                        finishedAt
                ));
            }
            if (runningTaskId != null) {
                updateGenerationTask(runningTaskId, GenerationStatus.GENERATED, null, sessionId, "");
            }
        }
        return view(requireSession(sessionId));
    }

    /** Queue a complete rebuild of the current workspace snapshot. */
    public SessionView rebuild(String sessionId) {
        CodegenSession session = requireSession(sessionId);
        if ("APPLIED".equals(session.status()) || "ROLLED_BACK".equals(session.status())) {
            throw new ApiException(
                    HttpStatus.CONFLICT,
                    "CODEGEN_SESSION_ALREADY_APPLIED",
                    "已应用会话必须从修改后的步骤重新生成候选，不能覆盖应用记录"
            );
        }
        if (session.steps().stream().noneMatch(step -> !"ROLLED_BACK".equals(step.status()))) {
            throw new ApiException(
                    HttpStatus.CONFLICT,
                    "CODEGEN_SESSION_EMPTY",
                    "所有生成步骤均已回滚，没有可构建内容"
            );
        }
        buildAsync(sessionId);
        return view(requireSession(sessionId));
    }

    /** Start an isolated mirror host for the built candidate. */
    public SessionView preview(String sessionId) {
        synchronized (lockFor(sessionId)) {
            SessionView started = startPreview(sessionId);
            standalonePreviews.add(sessionId);
            return started;
        }
    }

    public SessionView openInlinePreview(String sessionId, UUID owner) {
        synchronized (lockFor(sessionId)) {
            CodegenSession session = requireSession(sessionId);
            if (!"module".equals(session.mode()) || !session.moduleId().matches("module_[a-z0-9_]+")) {
                throw invalidRequest("内嵌镜像仅用于业务模块");
            }
            boolean reusable = "READY".equals(session.build().status()) && "READY".equals(session.preview().status())
                    && previewService.isRunning(sessionId);
            if (!reusable) standalonePreviews.remove(sessionId);
            SessionView result = reusable ? view(session) : startPreview(sessionId);
            inlinePreviewOwners.computeIfAbsent(sessionId, ignored -> new LinkedHashSet<>()).add(owner);
            return result;
        }
    }

    public void closeInlinePreview(String sessionId, UUID owner) {
        synchronized (lockFor(sessionId)) {
            Set<UUID> owners = inlinePreviewOwners.get(sessionId);
            if (owners == null || !owners.remove(owner) || !owners.isEmpty()) return;
            inlinePreviewOwners.remove(sessionId);
            if (standalonePreviews.contains(sessionId)) return;
            previewService.stop(sessionId);
            CodegenSession session = requireSession(sessionId);
            saveSession(session.withPreview(new PreviewState("STOPPED", "", "")));
        }
    }

    /** Open the running version of an enabled module without creating a candidate session. */
    public InstalledPreviewView openInstalledPreview(String moduleId, UUID owner) {
        String key = installedPreviewKey(moduleId);
        synchronized (lockFor(key)) {
            if (!preferences.isEnabled(moduleId)) {
                throw new ApiException(HttpStatus.NOT_FOUND, "CODEGEN_INSTALLED_PREVIEW_UNAVAILABLE",
                        "当前没有可预览的已启用模块。");
            }
            ContractCatalog.ModuleArtifact artifact = catalog.moduleArtifact(moduleId)
                    .orElseThrow(() -> new ApiException(HttpStatus.NOT_FOUND, "CODEGEN_INSTALLED_PREVIEW_UNAVAILABLE",
                            "当前运行实例尚未加载此模块。"));
            if (catalog.readUiAsset(moduleId, "module.json").isEmpty()) {
                throw new ApiException(HttpStatus.NOT_FOUND, "CODEGEN_INSTALLED_PREVIEW_NO_UI",
                        "此模块无可预览界面。");
            }
            InstalledMirror mirror = installedMirrors.get(key);
            if (mirror == null || !mirror.artifact().equals(artifact) || !previewService.isRunning(key)) {
                installedMirrors.remove(key);
                if (mirror != null) previewService.stop(key);
                Path previewRoot = buildsDirectory.resolve(key);
                Path previewModules = previewRoot.resolve("modules");
                Path previewThemes = previewRoot.resolve("themes");
                try {
                    Files.createDirectories(previewModules);
                    copyLoadedPreviewArtifact(artifact, previewModules);
                    ContractCatalog.ModuleArtifact control = catalog.moduleArtifact(ModuleControlInterfaces.MODULE_ID)
                            .orElseThrow(() -> new ApiException(HttpStatus.SERVICE_UNAVAILABLE,
                                    "CODEGEN_INSTALLED_PREVIEW_FAILED", "无法找到镜像宿主必需的模块控制组件。"));
                    copyLoadedPreviewArtifact(control, previewModules);
                    copyDirectory(themesDirectory, previewThemes);
                } catch (IOException exception) {
                    throw new ApiException(HttpStatus.SERVICE_UNAVAILABLE, "CODEGEN_INSTALLED_PREVIEW_FAILED",
                            "无法准备当前模块的镜像。");
                }
                var handle = previewService.start(key, previewModules, previewThemes, previewRoot.resolve("data"));
                mirror = new InstalledMirror(artifact, new InstalledPreviewView(key, moduleId, handle.url()), new LinkedHashSet<>());
                installedMirrors.put(key, mirror);
            }
            mirror.owners().add(owner);
            return mirror.view();
        }
    }

    private void copyLoadedPreviewArtifact(ContractCatalog.ModuleArtifact artifact, Path directory) throws IOException {
        String moduleId = artifact.moduleId();
        Path snapshot = directory.resolve(moduleId + ".jar");
        Files.copy(artifact.path(), snapshot, LinkOption.NOFOLLOW_LINKS, StandardCopyOption.REPLACE_EXISTING);
        if (!Files.isRegularFile(snapshot, LinkOption.NOFOLLOW_LINKS)
                || !moduleRefresh.matchesLoadedArtifact(moduleId, snapshot)) {
            throw new ApiException(HttpStatus.CONFLICT, "CODEGEN_INSTALLED_PREVIEW_CHANGED",
                    "模块 JAR 与当前加载版本不一致，请重启后再预览。");
        }
    }

    public void closeInstalledPreview(String moduleId, UUID owner) {
        String key = installedPreviewKey(moduleId);
        synchronized (lockFor(key)) {
            InstalledMirror mirror = installedMirrors.get(key);
            if (mirror != null && mirror.owners().remove(owner) && mirror.owners().isEmpty()) {
                installedMirrors.remove(key);
                previewService.stop(key);
            }
        }
    }

    private String installedPreviewKey(String moduleId) {
        if (!MODULE_ID.matcher(moduleId).matches() || SystemModulePolicy.hasReservedPrefix(moduleId)) {
            throw invalidRequest("当前版本镜像仅用于业务模块");
        }
        // The colon-free prefix also keeps these handles separate from candidate UUIDs.
        return "installed-" + moduleId;
    }

    private record InstalledMirror(ContractCatalog.ModuleArtifact artifact, InstalledPreviewView view, Set<UUID> owners) {
    }

    public record InstalledPreviewView(String sessionId, String moduleId, String previewUrl) {
    }

    private SessionView startPreview(String sessionId) {
        CodegenSession session = requireSession(sessionId);
        if (!"READY".equals(session.build().status())) {
            throw new ApiException(
                    HttpStatus.CONFLICT,
                    "CODEGEN_BUILD_NOT_READY",
                    "候选尚未构建成功，不能启动镜像预览"
            );
        }
        Path previewRoot = buildsDirectory
                .resolve(session.sessionId())
                .resolve("preview-" + UUID.randomUUID());
        Path previewModules = previewRoot.resolve("modules");
        Path previewThemes = previewRoot.resolve("themes");
        preparePreviewModules(session, previewModules);
        preparePreviewThemes(session, previewThemes);
        CodegenPreviewService.PreviewHandle handle = previewService.start(
                session.sessionId(),
                previewModules,
                previewThemes,
                previewRoot.resolve("data")
        );
        CodegenSession updated = session.withPreview(
                new PreviewState("READY", handle.url(), Instant.now().toString())
        );
        saveSession(updated);
        journal.append(
                "CODEGEN",
                "MODULE_CONTROL",
                sessionId,
                null,
                SystemModulePolicy.CODEGEN_MODULE_ID,
                "preview",
                "READY",
                "候选镜像宿主已启动"
        );
        return view(updated);
    }

    /** Apply an accepted candidate source version without restarting this process. */
    public SessionView apply(String sessionId) {
        requireSession(sessionId);
        synchronized (lockFor(sessionId)) {
            synchronized (moduleSourceLock) {
                return applyLocked(sessionId);
            }
        }
    }

    private SessionView applyLocked(String sessionId) {
        CodegenSession session = requireSession(sessionId);
        if (!"READY".equals(session.build().status())
                || !"READY".equals(session.preview().status())) {
            throw new ApiException(
                    HttpStatus.CONFLICT,
                    "CODEGEN_REVIEW_REQUIRED",
                    "必须先构建成功并打开候选镜像预览，才能应用版本"
            );
        }
        if (!session.applyVersionId().isBlank()) {
            throw new ApiException(
                    HttpStatus.CONFLICT,
                    "CODEGEN_ALREADY_APPLIED",
                    "该生成会话已经应用"
            );
        }
        Path workspace = workspaceFor(sessionId);
        Path targetRoot = targetRoot(session);
        String sourceBaseline = session.formalSourceHash();
        if ("module".equals(session.mode()) && sourceBaseline == null) {
            sourceBaseline = legacyNewModuleBaseline(session, targetRoot);
        }
        if (sourceBaseline != null && !sourceBaseline.equals(formalSourceHash(targetRoot))) {
            throw sourceChanged();
        }
        String versionId = UUID.randomUUID().toString();
        List<CodegenVersion> previousVersions = loadVersions();
        List<CodegenVersion> versions = new ArrayList<>(previousVersions);
        String targetKey = versionTargetKey(session);
        versions.replaceAll(version -> targetKey.equals(version.targetKey())
                && Set.of("ACTIVE", "PENDING_RESTART", "READY", "PARTIALLY_ROLLED_BACK")
                .contains(version.status())
                ? version.withStatus("DEPRECATED")
                : version);
        versions.add(new CodegenVersion(
                versionId,
                targetKey,
                session.moduleId(),
                session.mode(),
                "PENDING_RESTART",
                session.sessionId(),
                hashTree(workspace),
                Instant.now().toString(),
                repositoryRelative(targetRoot)
        ));
        CodegenSession applied = session.withApplied(
                "APPLIED",
                versionId,
                Instant.now().toString()
        );
        publishReviewedSource(workspace, targetRoot, sourceBaseline, previousVersions, versions, applied);
        inlinePreviewOwners.remove(sessionId);
        standalonePreviews.remove(sessionId);
        previewService.stop(sessionId);
        journal.append(
                "CODEGEN",
                "MODULE_CONTROL",
                sessionId,
                null,
                SystemModulePolicy.CODEGEN_MODULE_ID,
                "apply",
                "PENDING_RESTART",
                "候选源码已应用，当前进程仍运行旧版本"
        );
        return view(requireSession(sessionId));
    }

    private void publishReviewedSource(Path workspace, Path target, String sourceBaseline,
                                       List<CodegenVersion> previousVersions, List<CodegenVersion> versions,
                                       CodegenSession applied) {
        String versionId = applied.applyVersionId();
        Path staged = target.resolveSibling(".codegen-stage-" + versionId);
        Path previous = null;
        boolean published = false;
        boolean versionsSaved = false;
        try {
            copyDirectory(workspace, staged, true);
            if (sourceBaseline != null && !sourceBaseline.equals(formalSourceHash(target))) {
                throw sourceChanged();
            }
            if (Files.exists(target, LinkOption.NOFOLLOW_LINKS)) {
                copyDirectory(target, versionsDirectory.resolve(versionId).resolve("source"));
                previous = moveToTrash(target, versionId, target.getFileName().toString());
            }
            Files.move(staged, target);
            published = true;
            saveVersions(versions);
            versionsSaved = true;
            saveSession(applied);
        } catch (IOException | RuntimeException exception) {
            try {
                if (published) moveToTrash(target, versionId, "failed-publication");
                if (previous != null) Files.move(previous, target);
                if (versionsSaved) saveVersions(previousVersions);
            } catch (IOException | RuntimeException recoveryFailure) {
                exception.addSuppressed(recoveryFailure);
            }
            if (Files.isDirectory(staged, LinkOption.NOFOLLOW_LINKS)) {
                try {
                    moveToTrash(staged, versionId, "failed-staging");
                } catch (RuntimeException cleanupFailure) {
                    exception.addSuppressed(cleanupFailure);
                }
            }
            if (exception instanceof RuntimeException runtimeException) throw runtimeException;
            throw new IllegalStateException("无法发布已审查的候选源码", exception);
        }
    }

    /**
     * Roll back one step and automatically roll back all later steps in reverse order.
     */
    public SessionView rollbackStep(String sessionId, String stepId) {
        requireSession(sessionId);
        synchronized (lockFor(sessionId)) {
            synchronized (moduleSourceLock) {
                return rollbackStepLocked(sessionId, stepId);
            }
        }
    }

    private SessionView rollbackStepLocked(String sessionId, String stepId) {
        CodegenSession session = requireSession(sessionId);
        if ("module".equals(session.mode())) {
            throw new ApiException(HttpStatus.CONFLICT, "CODEGEN_VERSION_ONLY_ROLLBACK",
                    "模块候选仅支持按版本回退，请在“版本与步骤”中选择候选版本");
        }
        int targetIndex = -1;
        for (int index = 0; index < session.steps().size(); index++) {
            if (session.steps().get(index).stepId().equals(stepId)) {
                targetIndex = index;
                break;
            }
        }
        if (targetIndex < 0) {
            throw new ApiException(
                    HttpStatus.NOT_FOUND,
                    "CODEGEN_STEP_NOT_FOUND",
                    "生成步骤不存在：" + stepId
            );
        }
        boolean applied = !session.applyVersionId().isBlank();
        if (applied && loadVersions().stream().noneMatch(version ->
                session.applyVersionId().equals(version.versionId())
                        && Set.of("PENDING_RESTART", "ACTIVE", "PARTIALLY_ROLLED_BACK").contains(version.status()))) {
            throw new ApiException(HttpStatus.CONFLICT, "CODEGEN_SOURCE_CONFLICT",
                    "此候选已由更新的正式版本替代，无法回滚");
        }
        Path workspace = workspaceFor(sessionId);
        Path liveRoot = applied ? targetRoot(session) : null;
        List<CodegenStep> steps = new ArrayList<>(session.steps());
        boolean changed = false;
        for (CodegenStep step : steps.subList(targetIndex, steps.size())) {
            if (applied && !"ROLLED_BACK".equals(step.status())
                    && !liveContentMatches(liveRoot.resolve(step.path()), step.afterContent())) {
                throw new ApiException(
                        HttpStatus.CONFLICT,
                        "CODEGEN_SOURCE_CONFLICT",
                        "目标模块源码已在应用后发生变化，拒绝覆盖回滚：" + step.path()
                );
            }
        }
        for (int index = steps.size() - 1; index >= targetIndex; index--) {
            CodegenStep step = steps.get(index);
            if ("ROLLED_BACK".equals(step.status())) {
                continue;
            }
            restoreFile(workspace, sessionId, step);
            if (applied) {
                restoreFile(liveRoot, sessionId, step);
            }
            steps.set(index, step.withStatus("ROLLED_BACK"));
            changed = true;
        }
        if (!changed) {
            throw new ApiException(
                    HttpStatus.CONFLICT,
                    "CODEGEN_STEP_ALREADY_ROLLED_BACK",
                    "该步骤及其后续步骤均已回滚"
            );
        }
        boolean allRolledBack = steps.stream()
                .allMatch(step -> "ROLLED_BACK".equals(step.status()));
        if (applied && allRolledBack && "".equals(session.formalSourceHash())
                && containsNoSourceFiles(liveRoot)) {
            moveToTrash(liveRoot, sessionId, session.moduleId());
        }
        String status = allRolledBack
                ? "ROLLED_BACK"
                : applied ? "PARTIALLY_ROLLED_BACK" : "GENERATED";
        inlinePreviewOwners.remove(sessionId);
        standalonePreviews.remove(sessionId);
        previewService.stop(sessionId);
        CodegenSession updated = session.withRollback(
                steps,
                status,
                allRolledBack
                        ? "ROLLED_BACK"
                        : "STALE",
                Instant.now().toString()
        );
        saveSession(updated);
        if (applied) {
            updateVersionStatus(
                    session.applyVersionId(),
                    allRolledBack ? "ROLLED_BACK" : "PARTIALLY_ROLLED_BACK"
            );
        }
        journal.append(
                "CODEGEN",
                "MODULE_CONTROL",
                sessionId,
                stepId,
                SystemModulePolicy.CODEGEN_MODULE_ID,
                "rollback",
                "ROLLED_BACK",
                "已连带回滚后续生成步骤"
        );
        if (!allRolledBack && !applied) {
            buildAsync(sessionId);
        }
        return view(requireSession(sessionId));
    }

    /** Return before and after content for one explicit diff review. */
    public StepDiff stepDiff(String sessionId, String stepId) {
        CodegenStep step = requireSession(sessionId).steps().stream()
                .filter(candidate -> candidate.stepId().equals(stepId))
                .findFirst()
                .orElseThrow(() -> new ApiException(
                        HttpStatus.NOT_FOUND,
                        "CODEGEN_STEP_NOT_FOUND",
                        "生成步骤不存在：" + stepId
                ));
        return new StepDiff(
                step.stepId(),
                step.path(),
                step.existedBefore(),
                step.beforeContent(),
                step.afterContent(),
                step.status()
        );
    }

    /** Return the recognized source version ledger. */
    public List<CodegenVersion> versions() {
        return loadVersions().stream()
                .sorted(Comparator.comparing(CodegenVersion::createdAt).reversed())
                .toList();
    }

    private record BuildRepair(String goal, Map<String, Object> payload, RepairBudget budget) {}

    private static Map<String, Object> repairPayload(Map<String, Object> payload) {
        Map<String, Object> repair = new LinkedHashMap<>(payload);
        for (String key : List.of("attachments", "interactivePreview", "files", "plan", "omittedReferenceFiles", "allowClarification")) {
            repair.remove(key);
        }
        return repair;
    }

    private record PausedRepair(BuildRepair repair, CandidateDiagnostic diagnostic) {}
    public record RepairLine(int line, String content) {}
    public record RepairLocation(String path, String field, Integer line, Integer column, List<RepairLine> lines) {}

    private String repairState(CodegenSession session) {
        if (!"FAILED".equals(session.build().status()) || !session.build().message().contains("自动修复暂停：")) {
            return "NONE";
        }
        synchronized (pausedRepairs) {
            return pausedRepairs.containsKey(session.sessionId()) ? "PAUSED" : "EXPIRED";
        }
    }

    public RepairSettings repairSettings() {
        synchronized (repairSettingsLock) {
            if (!Files.isRegularFile(repairSettingsFile, LinkOption.NOFOLLOW_LINKS)) return RepairSettings.DEFAULT;
            try {
                return objectMapper.readValue(repairSettingsFile.toFile(), RepairSettings.class);
            } catch (IOException exception) {
                throw new ApiException(HttpStatus.INTERNAL_SERVER_ERROR, "CODEGEN_REPAIR_SETTINGS_READ",
                        "无法读取模组自动修复设置");
            }
        }
    }

    public RepairSettings saveRepairSettings(RepairSettings settings) {
        synchronized (repairSettingsLock) {
            writeJsonAtomically(repairSettingsFile, settings);
            return settings;
        }
    }

    public record RepairSettings(int perError, int total) {
        static final RepairSettings DEFAULT = new RepairSettings(3, 6);

        public RepairSettings {
            if (perError < 1 || perError > 3 || total < 1 || total > 6) {
                throw new ApiException(HttpStatus.BAD_REQUEST, "CODEGEN_REPAIR_SETTINGS_INVALID",
                        "每个错误的修复次数必须为 1 至 3，整单为 1 至 6");
            }
        }
    }

    public RepairLocation repairLocation(String sessionId) {
        CodegenSession session = requireSession(sessionId);
        PausedRepair paused;
        synchronized (pausedRepairs) {
            paused = pausedRepairs.get(sessionId);
        }
        if (!"FAILED".equals(session.build().status()) || paused == null) {
            throw new ApiException(HttpStatus.CONFLICT, "CODEGEN_REPAIR_UNAVAILABLE", "没有可定位的暂停修复");
        }
        CandidateDiagnostic point = paused.diagnostic();
        var lines = new ArrayList<RepairLine>();
        if (point.line() != null) {
            for (CodegenStep step : session.steps()) {
                if (!step.path().equals(point.path())) continue;
                String[] source = step.afterContent().split("\\R", -1);
                for (int index = Math.max(0, point.line() - 3);
                        index < Math.min(source.length, point.line() + 2); index++) {
                    String line = source[index];
                    lines.add(new RepairLine(index + 1, line.substring(0, Math.min(line.length(), 400))));
                }
                break;
            }
        }
        return new RepairLocation(point.path(), point.field(), point.line(), point.column(), List.copyOf(lines));
    }

    private void rememberRepair(String sessionId, BuildRepair repair, CandidateDiagnostic diagnostic) {
        synchronized (pausedRepairs) {
            pausedRepairs.put(sessionId, new PausedRepair(repair, diagnostic));
            while (pausedRepairs.size() > 16) pausedRepairs.remove(pausedRepairs.keySet().iterator().next());
        }
    }

    /** A deliberate user action permits exactly one additional model call on the same candidate. */
    public SessionView retryRepair(String sessionId) {
        synchronized (lockFor(sessionId)) {
            CodegenSession session = requireSession(sessionId);
            if (!"FAILED".equals(session.build().status()) || !session.build().message().contains("自动修复暂停：")) {
                throw new ApiException(HttpStatus.CONFLICT, "CODEGEN_REPAIR_UNAVAILABLE", "候选没有暂停的修复");
            }
            PausedRepair paused;
            synchronized (pausedRepairs) {
                paused = pausedRepairs.remove(sessionId);
            }
            if (paused == null) {
                throw new ApiException(HttpStatus.CONFLICT, "CODEGEN_REPAIR_UNAVAILABLE", "修复上下文已失效，请修改提示词后重新生成");
            }
            BuildRepair repair = paused.repair();
            repair.budget().grantOne();
            buildAsync(sessionId, repair);
            return view(requireSession(sessionId));
        }
    }

    private void buildAsync(String sessionId) {
        buildAsync(sessionId, null);
    }

    public boolean cancelBuild(String sessionId, UUID buildId) {
        BuildControl control = activeBuilds.get(sessionId);
        if (control == null || !control.id.equals(buildId)) return false;
        synchronized (control) {
            if (control.finalizing || activeBuilds.get(sessionId) != control) return false;
            if (!control.cancelled) {
                control.cancelled = true;
                if (control.worker != null) control.worker.interrupt();
            }
            return true;
        }
    }

    private void buildAsync(String sessionId, BuildRepair repair) {
        BuildControl control = new BuildControl();
        synchronized (lockFor(sessionId)) {
            CodegenSession session = requireSession(sessionId);
            if (!"STOPPED".equals(session.preview().status())) {
                inlinePreviewOwners.remove(sessionId);
                standalonePreviews.remove(sessionId);
                previewService.stop(sessionId);
                session = session.withPreview(new PreviewState("STOPPED", "", ""));
            }
            saveSession(session.withBuild(
                    new BuildState("QUEUED", "等待构建", "", "", ""),
                    session.updatedAt()
            ));
            activeBuilds.put(sessionId, control);
        }
        try {
            workers.submit(() -> {
                synchronized (lockFor(sessionId)) {
                    if (activeBuilds.get(sessionId) != control) return;
                    synchronized (control) { control.worker = Thread.currentThread(); }
                    try {
                        control.check();
                        runBuild(sessionId, repair, control);
                    } catch (CancellationException ignored) {
                        // Persist cancellation only after the build worker has stopped.
                    } finally {
                        synchronized (control) {
                            control.worker = null;
                            Thread.interrupted();
                            try {
                                if (control.cancelled) {
                                    CodegenSession session = requireSession(sessionId);
                                    String now = Instant.now().toString();
                                    synchronized (pausedRepairs) { pausedRepairs.remove(sessionId); }
                                    saveSession(session.withBuild(new BuildState(control.cleanupUnverified ? "FAILED" : "CANCELLED",
                                            control.cleanupUnverified ? "未能确认 Maven 进程退出" : "已取消构建",
                                            "", session.build().startedAt(), now), now));
                                }
                            } finally {
                                activeBuilds.remove(sessionId, control);
                            }
                        }
                    }
                }
            });
        } catch (RejectedExecutionException exception) {
            activeBuilds.remove(sessionId, control);
            String now = Instant.now().toString();
            saveSession(requireSession(sessionId).withBuild(
                    new BuildState("FAILED", "构建器当前无法接收任务", "", "", now), now));
        }
    }

    private void runBuild(String sessionId, BuildRepair repair, BuildControl control) {
        CodegenSession session = requireSession(sessionId);
        String startedAt = Instant.now().toString();
        saveSession(session.withBuild(
                new BuildState("BUILDING", "正在构建候选", "", startedAt, ""),
                startedAt
        ));
        try {
            Path workspace = workspaceFor(sessionId);
            if (!requiresBuild(session)) {
                validateMotionVariables(session.steps(), workspace, true,
                        sharedMotionVariables(session.themeId(), true));
                control.finalizeBuild();
                saveSession(session.withBuild(
                        new BuildState(
                                "READY",
                                "主题候选无需 JAR 构建",
                                "",
                                startedAt,
                                Instant.now().toString()
                        ),
                        Instant.now().toString()
                ));
                return;
            }
            if (repair != null && session.interfaces().isEmpty()) {
                var steps = new ArrayList<>(session.steps());
                try {
                    JsonNode contract = repairCandidateContract(repair.goal(), ignored -> control.check(), ignored -> {},
                            workspace, session.moduleId(), steps, repair.payload(), repair.budget());
                    normalizeGeneratedModule(workspace, session.moduleId(), steps,
                            textValue(contract.path("queries").path(0).path("id")));
                    validateMotionVariables(steps, workspace, false, sharedMotionVariables(session.themeId(), false));
                    saveSession(requireSession(sessionId).withSteps(steps, extractInterfaces(workspace, contract)));
                } catch (ApiException rejected) {
                    saveSession(requireSession(sessionId).withSteps(steps, Map.of()));
                    if (rejected.details().get("repairCount") instanceof Integer
                            && rejected.details().get("candidateDiagnostic") instanceof CandidateDiagnostic point) {
                        rememberRepair(sessionId, repair, point);
                        throw new IllegalStateException("候选模块契约未通过校验："
                                + pausedRepairMessage(rejected, point, repair.budget()));
                    }
                    throw rejected;
                }
            } else {
                readCandidateContract(workspace, session.moduleId());
            }
            Path jar;
            while (true) {
                control.check();
                Path buildRoot = buildsDirectory
                        .resolve(sessionId)
                        .resolve("compile-" + UUID.randomUUID())
                        .resolve(session.moduleId())
                        .normalize();
                copyDirectory(workspace, buildRoot, true);
                Path kernel = CandidateKernel.snapshot(buildRoot);
                prepareBuildPom(buildRoot.resolve("pom.xml"), kernel);
                try {
                    control.check();
                    jar = runMavenPackage(buildRoot, session.moduleId(), control);
                    control.check();
                    CandidateStateCheck.validate(buildRoot, kernel);
                    break;
                } catch (CandidateCompileFailure error) {
                    control.check();
                    if (repair == null) throw error;
                    CandidateDiagnostic diagnostic = error.diagnostic;
                    var steps = new ArrayList<>(requireSession(sessionId).steps());
                    int stepIndex = repairStep(steps, diagnostic);
                    if (stepIndex < 0) throw error;
                    if (!repair.budget().canRetry(diagnostic)) {
                        rememberRepair(sessionId, repair, diagnostic);
                        throw new IllegalStateException(error.getMessage()
                                + "。自动修复暂停：" + repair.budget().summary(diagnostic));
                    }
                    saveSession(requireSession(sessionId).withBuild(new BuildState(
                            "BUILDING", "自动修复：" + diagnostic.label() + " · "
                            + repair.budget().nextLabel(diagnostic),
                            "", startedAt, ""), Instant.now().toString()));
                    try {
                        boolean changed = repairFile(repair.goal(), ignored -> control.check(), ignored -> {}, workspace,
                                session.moduleId(), steps, repair.payload(), repair.budget(), diagnostic,
                                stepIndex, error.compilerKind);
                        if (changed) {
                            CodegenSession current = requireSession(sessionId);
                            saveSession(current.withSteps(steps, current.interfaces()));
                        }
                    } catch (RepairModelFailure interrupted) {
                        rememberRepair(sessionId, repair, diagnostic);
                        throw new IllegalStateException(error.getMessage() + "。自动修复暂停："
                                + repair.budget().summary(diagnostic) + "。模型请求中断：" + interrupted.getMessage());
                    }
                }
            }
            control.finalizeBuild();
            Path artifactDirectory = artifactsDirectory.resolve(sessionId);
            Files.createDirectories(artifactDirectory);
            Path artifact = artifactDirectory.resolve(session.moduleId() + ".jar");
            Files.copy(jar, artifact, StandardCopyOption.REPLACE_EXISTING);
            CodegenSession ready = requireSession(sessionId).withBuild(
                    new BuildState(
                            "READY",
                            "候选构建成功",
                            root.relativize(artifact).toString().replace('\\', '/'),
                            startedAt,
                            Instant.now().toString()
                    ),
                    Instant.now().toString()
            );
            saveSession(ready);
            journal.append(
                    "CODEGEN",
                    "MODULE_CONTROL",
                    sessionId,
                    null,
                    SystemModulePolicy.CODEGEN_MODULE_ID,
                    "build",
                    "READY",
                    "候选模块构建成功"
            );
        } catch (RuntimeException exception) {
            control.finalizeBuild();
            String message = safeMessage(exception);
            CodegenSession failed = requireSession(sessionId).withBuild(
                    new BuildState(
                            "FAILED",
                            message,
                            "",
                            startedAt,
                            Instant.now().toString()
                    ),
                    Instant.now().toString()
            );
            saveSession(failed);
            journal.append(
                    "CODEGEN",
                    "MODULE_CONTROL",
                    sessionId,
                    null,
                    SystemModulePolicy.CODEGEN_MODULE_ID,
                    "build",
                    "FAILED",
                    message
            );
        } catch (IOException exception) {
            control.finalizeBuild();
            String message = "写入候选构建产物失败";
            CodegenSession failed = requireSession(sessionId).withBuild(
                    new BuildState(
                            "FAILED",
                            message,
                            "",
                            startedAt,
                            Instant.now().toString()
                    ),
                    Instant.now().toString()
            );
            saveSession(failed);
        }
    }

    private static boolean stopMavenProcess(Process process) {
        try {
            List<ProcessHandle> descendants = process.descendants().toList();
            descendants.reversed().forEach(ProcessHandle::destroyForcibly);
            process.destroyForcibly();
            CompletableFuture<?>[] exits = Stream.concat(descendants.stream(), Stream.of(process.toHandle()))
                    .filter(ProcessHandle::isAlive).map(ProcessHandle::onExit).toArray(CompletableFuture[]::new);
            CompletableFuture.allOf(exits).get(5, TimeUnit.SECONDS);
            return true;
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
            return false;
        } catch (java.util.concurrent.ExecutionException | java.util.concurrent.TimeoutException | RuntimeException exception) {
            return false;
        }
    }

    static List<String> candidateMavenCommand(String executable, Path pom, Path project,
                                               String configuredRepository, boolean offline) {
        List<String> command = new ArrayList<>(List.of(executable, "-q", "-f", pom.toString(), "-DskipTests"));
        if (offline) command.add("-o");
        if (configuredRepository != null && !configuredRepository.isBlank()) {
            Path configured;
            try {
                configured = project.resolve(configuredRepository).normalize();
            } catch (java.nio.file.InvalidPathException invalid) {
                throw new IllegalStateException("指定的 Maven 依赖库路径无效；未回退到默认仓库。");
            }
            if (!Files.isDirectory(configured) || !Files.isReadable(configured)) {
                throw new IllegalStateException("指定的 Maven 依赖库不存在或不可读；未回退到默认仓库。");
            }
            command.add("-Dmaven.repo.local=" + configured);
        } else {
            Path legacyRepository = project.resolve(".m2-repository");
            if (Files.isDirectory(legacyRepository, LinkOption.NOFOLLOW_LINKS)) {
                command.add("-Dmaven.repo.local=" + legacyRepository);
            }
        }
        command.add("package");
        return List.copyOf(command);
    }

    static boolean isMavenDependencyFailure(String output) {
        String normalized = output.toLowerCase(Locale.ROOT);
        return normalized.contains("could not resolve dependencies")
                || normalized.contains("could not resolve plugin")
                || normalized.contains("pluginresolutionexception")
                || normalized.contains("non-resolvable parent pom")
                || normalized.contains("non-resolvable import pom")
                || normalized.contains("has not been downloaded from it before")
                || normalized.contains("offline mode") && normalized.contains("cannot access");
    }

    private Path runMavenPackage(Path buildRoot, String moduleId, BuildControl control) {
        Path pom = buildRoot.resolve("pom.xml");
        if (!Files.isRegularFile(pom, LinkOption.NOFOLLOW_LINKS)) {
            throw new IllegalStateException("候选模块缺少 pom.xml");
        }
        List<String> command = candidateMavenCommand(mavenExecutable(), pom, repositoryRoot,
                System.getProperty("orderly.codegen.maven-repository", ""),
                Boolean.getBoolean("orderly.codegen.maven-offline"));
        ProcessBuilder builder = new ProcessBuilder(command);
        builder.directory(repositoryRoot.toFile());
        builder.redirectErrorStream(true);
        Process process;
        try {
            process = builder.start();
        } catch (IOException exception) {
            throw new IllegalStateException("无法启动 Maven 候选构建", exception);
        }
        try {
            CompletableFuture<byte[]> outputFuture = CompletableFuture.supplyAsync(() -> {
                try {
                    return process.getInputStream().readNBytes(1_000_000);
                } catch (IOException exception) {
                    throw new IllegalStateException("读取 Maven 输出失败", exception);
                }
            });
            if (!process.waitFor(180, TimeUnit.SECONDS)) {
                control.cleanupUnverified = !stopMavenProcess(process);
                throw new IllegalStateException("候选模块构建超时");
            }
            byte[] output = outputFuture.join();
            if (process.exitValue() != 0) {
                String text = new String(output, StandardCharsets.UTF_8)
                        .replaceAll("\\x1B\\[[0-9;]*m", "").trim();
                if (isMavenDependencyFailure(text)) {
                    throw new IllegalStateException("Maven 无法解析候选依赖或构建插件；请检查指定依赖库和离线设置。未触发自动修复。");
                }
                CandidateCompileFailure compilation = candidateCompileFailure(buildRoot, text);
                if (compilation != null) throw compilation;
                throw new IllegalStateException("Maven 候选构建失败，请检查依赖或本地构建环境；未触发自动修复。");
            }
        } catch (InterruptedException exception) {
            control.cleanupUnverified = !stopMavenProcess(process);
            Thread.currentThread().interrupt();
            throw new IllegalStateException("候选模块构建已中断");
        }
        Path target = buildRoot.resolve("target");
        if (!Files.isDirectory(target, LinkOption.NOFOLLOW_LINKS)) {
            throw new IllegalStateException("候选构建未生成 target 目录");
        }
        try (Stream<Path> files = Files.list(target)) {
            return files
                    .filter(path -> path.getFileName().toString().endsWith(".jar"))
                    .filter(path -> !path.getFileName().toString().contains("-sources"))
                    .filter(path -> !path.getFileName().toString().contains("-javadoc"))
                    .filter(path -> !path.getFileName().toString().endsWith(".original"))
                    .filter(path -> Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS))
                    .max(Comparator.comparingLong(path -> path.toFile().length()))
                    .orElseThrow(() -> new IllegalStateException(
                            "候选构建未找到模块 JAR：" + moduleId
                    ));
        } catch (IOException exception) {
            throw new IllegalStateException("读取候选构建产物失败", exception);
        }
    }

    private void preparePreviewModules(CodegenSession session, Path destination) {
        if (Files.exists(destination, LinkOption.NOFOLLOW_LINKS)) {
            throw new IllegalStateException("候选预览模块目录已存在");
        }
        copyDirectory(modulesDirectory, destination);
        if (!session.build().jarPath().isBlank()) {
            Path candidate = root.resolve(session.build().jarPath()).normalize();
            requireInside(root, candidate, "候选 JAR 越过生成数据目录");
            if (!Files.isRegularFile(candidate, LinkOption.NOFOLLOW_LINKS)) {
                throw new IllegalStateException("候选 JAR 不存在");
            }
            Path target = destination.resolve(session.moduleId() + ".jar");
            try {
                Files.createDirectories(target.getParent());
                Files.copy(candidate, target, StandardCopyOption.REPLACE_EXISTING);
            } catch (IOException exception) {
                throw new IllegalStateException("准备候选预览 JAR 失败", exception);
            }
        }
    }

    private void preparePreviewThemes(CodegenSession session, Path destination) {
        if ("motion".equals(session.mode())
                && "framework".equals(session.motionTarget())) {
            Path themeTarget = destination.resolve(session.themeId()).normalize();
            copyDirectory(workspaceFor(session.sessionId()), themeTarget);
            return;
        }
        copyDirectory(themesDirectory, destination);
    }

    private void validateRequest(GenerateRequest request) {
        if (request == null) {
            throw invalidRequest("生成请求不能为空");
        }
        String mode = trim(request.mode());
        if (!Set.of("module", "motion").contains(mode)) {
            throw invalidRequest("mode 必须是 module 或 motion");
        }
        String prompt = trim(request.prompt());
        if (prompt.isBlank() || prompt.length() > 8000) {
            throw invalidRequest("prompt 必须包含 1 至 8000 个字符");
        }
        if (request.sourceSessionId() != null && (!"module".equals(mode)
                || !request.sourceSessionId().matches("[A-Za-z0-9_-]{1,100}")
                || !MODULE_ID.matcher(trim(request.targetModuleId())).matches()
                || SystemModulePolicy.hasReservedPrefix(trim(request.targetModuleId())))) {
            throw invalidRequest("继续修改候选需要有效的会话 ID 和业务模块 ID");
        }
        validateModuleInputs(request, mode);
        validateMotionNodes(request.motionNodes());
        validateMotionAnnotations(request.motionAnnotations());
    }

    private void validateModuleInputs(GenerateRequest request, String mode) {
        List<Attachment> attachments = request.attachments();
        if (!"module".equals(mode) && (request.model() != null || request.reasoningEffort() != null
                || !attachments.isEmpty() || request.attachmentsConfirmed() || request.modelSettingsVersion() != null
                || request.interactivePreview() || request.modelSource() != null)) {
            throw invalidRequest("模型参数与附件仅用于模块生成");
        }
        if (request.modelSource() != null && !Set.of("global", "module").contains(request.modelSource())) {
            throw invalidRequest("模型来源无效");
        }
        if (!attachments.isEmpty() && request.modelSource() == null) {
            throw invalidRequest("提交附件前需要确认模型来源");
        }
        if ((request.modelSource() != null || request.model() != null || request.reasoningEffort() != null)
                && (request.modelSettingsVersion() == null || request.modelSettingsVersion() < 0)) {
            throw invalidRequest("提交模型参数或附件前需要确认当前 AI 设置");
        }
        if (request.model() != null && !request.model().matches("[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}")) {
            throw invalidRequest("模型标识格式无效");
        }
        if (request.reasoningEffort() != null
                && !Set.of("low", "medium", "high", "max").contains(request.reasoningEffort())) {
            throw invalidRequest("思考强度无效");
        }
        if (!attachments.isEmpty() && !request.attachmentsConfirmed()) {
            throw invalidRequest("提交附件前需要明确确认");
        }
        validateAttachments(attachments);
    }

    private void validateAttachments(List<Attachment> attachments) {
        if (attachments.size() > 3) throw invalidRequest("最多可提交 3 个附件");
        int total = 0;
        for (Attachment file : attachments) {
            if (file == null || file.name() == null || file.name().length() > 128
                    || !file.name().matches("(?i)[^\\/:*?\"<>|\\p{Cntrl}]+[.](txt|md|json)")
                    || file.name().indexOf(92) >= 0
                    || file.content() == null || file.content().isBlank()
                    || file.content().indexOf(0) >= 0 || file.content().length() > 8000
                    || file.content().getBytes(StandardCharsets.UTF_8).length > 24000) {
                throw invalidRequest("附件必须是有效的 UTF-8 文本，每份最多 8000 字符或 24000 字节");
            }
            if (file.name().toLowerCase(java.util.Locale.ROOT).endsWith(".json")) {
                try {
                    objectMapper.reader().with(com.fasterxml.jackson.databind.DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                            .readTree(file.content());
                } catch (com.fasterxml.jackson.core.JsonProcessingException exception) {
                    throw invalidRequest("JSON 附件必须包含有效 JSON");
                }
            }
            total += file.content().length();
        }
        if (total > 16000) throw invalidRequest("附件正文合计不能超过 16000 字符");
    }

    private void validateMotionNodes(List<Map<String, Object>> nodes) {
        if (nodes == null) return;
        if (nodes.size() > 120) {
            throw invalidRequest("motionNodes 不能超过 120 项");
        }
        Set<String> ids = new LinkedHashSet<>();
        for (Map<String, Object> node : nodes) {
            String id = trim(stringValue(node.get("node")));
            if (!id.matches("^[a-z0-9_-]{1,80}$") || !ids.add(id)) {
                throw invalidRequest("motionNodes 包含非法或重复 node");
            }
            if (!trim(stringValue(node.get("tag"))).matches("^[a-z][a-z0-9-]{0,32}$")) {
                throw invalidRequest("motionNodes 包含非法 tag");
            }
            requireBoundedText(node.get("selector"), 300, "motionNodes.selector");
            requireBoundedText(node.get("role"), 40, "motionNodes.role");
            requireBoundedText(node.get("classes"), 240, "motionNodes.classes");
            requireBoundedText(node.get("text"), 160, "motionNodes.text");
            requireBoundedText(node.get("sourceHint"), 300, "motionNodes.sourceHint");
        }
    }

    private void validateMotionAnnotations(List<Map<String, Object>> annotations) {
        if (annotations == null) return;
        if (annotations.size() > 16) {
            throw invalidRequest("motionAnnotations 不能超过 16 项");
        }
        Set<String> ids = new LinkedHashSet<>();
        for (Map<String, Object> annotation : annotations) {
            String id = trim(stringValue(annotation.get("annotationId")));
            if (!id.matches("^annotation-[0-9]{1,4}$") || !ids.add(id)) {
                throw invalidRequest("motionAnnotations 包含非法或重复 annotationId");
            }
            String kind = trim(stringValue(annotation.get("kind")));
            if (!Set.of("rect", "arrow", "pen", "text").contains(kind)) {
                throw invalidRequest("motionAnnotations.kind 非法");
            }
            Object rawPoints = annotation.get("points");
            if (!(rawPoints instanceof List<?> points)) {
                throw invalidRequest("motionAnnotations.points 必须是数组");
            }
            if (points.isEmpty() || points.size() > 128) {
                throw invalidRequest("motionAnnotations.points 数量必须在 1 至 128 之间");
            }
            for (Object rawPoint : points) {
                if (!(rawPoint instanceof List<?> point) || point.size() != 2) {
                    throw invalidRequest("motionAnnotations.points 项必须包含两个坐标");
                }
                validateCoordinate(point.get(0));
                validateCoordinate(point.get(1));
            }
            requireBoundedText(annotation.get("text"), 200, "motionAnnotations.text");
            requireBoundedText(annotation.get("targetNode"), 80, "motionAnnotations.targetNode");
            requireBoundedText(annotation.get("selector"), 300, "motionAnnotations.selector");
            requireBoundedText(annotation.get("sourceHint"), 300, "motionAnnotations.sourceHint");
            Object rawNodes = annotation.get("nodes");
            if (rawNodes instanceof List<?> nestedNodes) {
                if (nestedNodes.size() > 8) {
                    throw invalidRequest("motionAnnotations.nodes 不能超过 8 项");
                }
                validateMotionNodes(nestedNodes.stream()
                        .filter(Map.class::isInstance)
                        .map(value -> {
                            @SuppressWarnings("unchecked")
                            Map<String, Object> mapped = (Map<String, Object>) value;
                            return mapped;
                        })
                        .toList());
            }
        }
    }

    private void validateCoordinate(Object value) {
        if (!(value instanceof Number number)) {
            throw invalidRequest("motionAnnotations 坐标必须是数字");
        }
        double coordinate = number.doubleValue();
        if (!Double.isFinite(coordinate) || coordinate < 0 || coordinate > 1) {
            throw invalidRequest("motionAnnotations 坐标必须位于 0 至 1");
        }
    }

    private void requireBoundedText(Object value, int limit, String field) {
        if (value == null) return;
        if (!(value instanceof String textValue) || textValue.length() > limit) {
            throw invalidRequest(field + " 不是有效文本或超过长度限制");
        }
    }

    private String stringValue(Object value) {
        return value instanceof String textValue ? textValue : "";
    }

    private Target resolveTarget(
            String mode,
            String targetModule,
            String motionTarget,
            String themeId
    ) {
        if ("module".equals(mode)) {
            if (targetModule.isBlank()) {
                return new Target("", "", "", null);
            }
            Path source = requireBusinessModuleSource(targetModule);
            return new Target(targetModule, "module", "", source);
        }
        if ("framework".equals(motionTarget)) {
            String resolvedTheme = themeId.isBlank() ? "paper" : themeId;
            if (!THEME_ID.matcher(resolvedTheme).matches()) {
                throw invalidRequest("themeId 非法");
            }
            Path theme = themesDirectory.resolve(resolvedTheme).normalize();
            requireInside(themesDirectory, theme, "主题路径越过主题目录");
            if (!Files.isDirectory(theme, LinkOption.NOFOLLOW_LINKS)
                    || Files.isSymbolicLink(theme)) {
                throw new ApiException(
                        HttpStatus.NOT_FOUND,
                        "CODEGEN_THEME_NOT_FOUND",
                        "目标主题不存在：" + resolvedTheme
                );
            }
            return new Target("", "framework", resolvedTheme, theme);
        }
        if (!"module".equals(motionTarget)) {
            throw invalidRequest("motionTarget 必须是 framework 或 module");
        }
        Path source = requireBusinessModuleSource(targetModule);
        return new Target(targetModule, "module", "", source);
    }

    private record CandidateSource(String formalSourceHash, List<CodegenStep> steps) {}

    private CandidateSource copyCandidateSource(String sessionId, String moduleId, Path destination) {
        synchronized (lockFor(sessionId)) {
            CodegenSession origin = requireSession(sessionId);
            if (!"module".equals(origin.mode()) || !moduleId.equals(origin.moduleId())
                    || !sessionId.equals(origin.sessionId())) {
                throw new ApiException(HttpStatus.CONFLICT, "CODEGEN_CANDIDATE_TARGET_MISMATCH",
                        "候选会话与所选模块不匹配，请重新选择生成目标");
            }
            Path source = workspaceFor(sessionId);
            if (!"GENERATED".equals(origin.status()) || !origin.applyVersionId().isBlank()
                    || !isCandidateSourceDirectory(source)) {
                throw new ApiException(HttpStatus.CONFLICT, "CODEGEN_CANDIDATE_UNAVAILABLE",
                        "候选已应用、已回滚或源码不可用，请重新选择生成目标");
            }
            String baseline = origin.formalSourceHash();
            Path formalSource = moduleSourceDirectory.resolve(moduleId);
            if (baseline == null) baseline = legacyNewModuleBaseline(origin, formalSource);
            copyDirectory(source, destination, true);
            return new CandidateSource(baseline, origin.steps().stream()
                    .filter(step -> !"ROLLED_BACK".equals(step.status()))
                    .toList());
        }
    }

    private List<CodegenStep> mergeCandidateSteps(List<CodegenStep> inherited, List<CodegenStep> changes) {
        Map<String, CodegenStep> byPath = new LinkedHashMap<>();
        inherited.forEach(step -> byPath.put(step.path(), step));
        for (CodegenStep change : changes) {
            CodegenStep previous = byPath.remove(change.path());
            byPath.put(change.path(), previous == null ? change : new CodegenStep(
                    change.stepId(), change.index(), change.title(), change.path(), change.status(),
                    previous.existedBefore(), previous.beforeContent(), change.afterContent()));
        }
        List<CodegenStep> merged = new ArrayList<>();
        for (CodegenStep step : byPath.values()) {
            int index = merged.size() + 1;
            merged.add(new CodegenStep("s" + index, index, step.title(), step.path(), step.status(),
                    step.existedBefore(), step.beforeContent(), step.afterContent()));
        }
        return merged;
    }

    private boolean isCandidateSourceDirectory(Path source) {
        if (!Files.isDirectory(source, LinkOption.NOFOLLOW_LINKS)
                || Files.isSymbolicLink(source) || Files.isSymbolicLink(source.getParent())) {
            return false;
        }
        try {
            return source.toRealPath().equals(workspacesDirectory.toRealPath()
                    .resolve(workspacesDirectory.relativize(source)));
        } catch (IOException exception) {
            return false;
        }
    }

    private String legacyNewModuleBaseline(CodegenSession session, Path formalSource) {
        boolean createdPom = session.steps().stream().anyMatch(step -> "pom.xml".equals(step.path())
                && !step.existedBefore() && !"ROLLED_BACK".equals(step.status()));
        if (createdPom && Files.notExists(formalSource, LinkOption.NOFOLLOW_LINKS)) return "";
        throw new ApiException(HttpStatus.CONFLICT, "CODEGEN_CANDIDATE_UNAVAILABLE",
                "此历史候选缺少可核对的正式源码版本，请选择已应用的模块重新生成");
    }

    private boolean containsNoSourceFiles(Path source) {
        Path build = source.resolve("target");
        try (Stream<Path> paths = Files.walk(source)) {
            return paths.noneMatch(path -> !path.startsWith(build)
                    && !Files.isDirectory(path, LinkOption.NOFOLLOW_LINKS));
        } catch (IOException exception) {
            throw new IllegalStateException("读取回滚后的模块目录失败", exception);
        }
    }

    private String formalSourceHash(Path source) {
        if (Files.notExists(source, LinkOption.NOFOLLOW_LINKS)) {
            return "";
        }
        if (!Files.isDirectory(source, LinkOption.NOFOLLOW_LINKS) || Files.isSymbolicLink(source)) {
            throw sourceChanged();
        }
        return hashTree(source);
    }

    private ApiException sourceChanged() {
        return new ApiException(HttpStatus.CONFLICT, "CODEGEN_SOURCE_CHANGED",
                "正式模块源码已变更，请从最新版本重新生成候选");
    }

    private Path requireBusinessModuleSource(String moduleId) {
        if (!MODULE_ID.matcher(moduleId).matches()
                || SystemModulePolicy.hasReservedPrefix(moduleId)) {
            throw invalidRequest("模块 ID 必须是普通业务模块");
        }
        Path source = moduleSourceDirectory.resolve(moduleId).normalize();
        requireInside(moduleSourceDirectory, source, "模块源码路径越过 Module 目录");
        if (!Files.isDirectory(source, LinkOption.NOFOLLOW_LINKS)
                || Files.isSymbolicLink(source)) {
            throw new ApiException(
                    HttpStatus.NOT_FOUND,
                    "CODEGEN_MODULE_NOT_FOUND",
                    "目标模块源码不存在：" + moduleId
            );
        }
        return source;
    }

    private void validateModuleId(String mode, Target target, String moduleId) {
        if ("motion".equals(mode) && "framework".equals(target.motionTarget())) {
            return;
        }
        if (!MODULE_ID.matcher(moduleId).matches()
                || SystemModulePolicy.hasReservedPrefix(moduleId)) {
            throw invalidProposal("模型返回了非法模块 ID：" + moduleId);
        }
        if (!target.moduleId().isBlank() && !target.moduleId().equals(moduleId)) {
            throw invalidProposal("模型不得改变已选目标模块 ID");
        }
        if ("module".equals(mode) && target.sourceRoot() == null
                && Files.exists(moduleSourceDirectory.resolve(moduleId), LinkOption.NOFOLLOW_LINKS)) {
            throw invalidProposal("新模块 ID 已存在：" + moduleId);
        }
    }

    private void validateProposalPath(
            String mode,
            Target target,
            String moduleId,
            String path
    ) {
        if ("motion".equals(mode) && "framework".equals(target.motionTarget())) {
            if (!Set.of("motion.css", "tokens.css").contains(path)) {
                throw invalidProposal("框架动效只允许修改 tokens.css 或 motion.css");
            }
            return;
        }
        if ("motion".equals(mode)) {
            if (!MODULE_UI_PATHS.contains(path)) {
                throw invalidProposal(
                        "模块动效只允许修改本模块 src/main/resources/orderly-ui 文件"
                );
            }
            return;
        }
        if (!(path.equals("pom.xml")
                || path.equals(MODULE_SPI_PATH)
                || path.equals(
                        MODULE_RESOURCE_ROOT + "orderly-modules/" + moduleId + ".json"
                )
                || MODULE_UI_PATHS.contains(path)
                || path.startsWith(MODULE_RESOURCE_ROOT)
                || path.startsWith("src/main/java/")
                || path.startsWith("src/test/")
                || path.startsWith("ai/"))) {
            throw invalidProposal("模块生成路径不在允许范围：" + path);
        }
        if (path.equals(MODULE_SPI_PATH)) {
            return;
        }
        String lower = path.toLowerCase(java.util.Locale.ROOT);
        if (!(lower.endsWith(".java")
                || lower.endsWith(".json")
                || lower.endsWith(".js")
                || lower.endsWith(".mjs")
                || lower.endsWith(".css")
                || lower.endsWith(".py")
                || lower.endsWith(".md")
                || lower.endsWith(".txt")
                || lower.endsWith(".xml")
                || lower.endsWith(".properties")
                || lower.endsWith(".svg"))) {
            throw invalidProposal("模块生成不支持该文本文件类型：" + path);
        }
    }

    private void ensureProposalComplete(
            String mode,
            Target target,
            String moduleId,
            Path workspace
    ) {
        if ("motion".equals(mode)) {
            if ("framework".equals(target.motionTarget())
                    && !Files.isRegularFile(workspace.resolve("motion.css"))) {
                throw invalidProposal("框架动效候选缺少 motion.css");
            }
            return;
        }
        List<String> required = List.of(
                "pom.xml",
                MODULE_SPI_PATH,
                MODULE_RESOURCE_ROOT + "orderly-modules/" + moduleId + ".json",
                MODULE_RESOURCE_ROOT + "orderly-ui/module.json",
                MODULE_RESOURCE_ROOT + "orderly-ui/module.js",
                MODULE_RESOURCE_ROOT + "orderly-ui/module.css"
        );
        for (String path : required) {
            if (!Files.isRegularFile(workspace.resolve(path), LinkOption.NOFOLLOW_LINKS)) {
                throw invalidProposal("候选模块缺少必需文件：" + path);
            }
        }
        boolean hasJava = false;
        Path javaRoot = workspace.resolve("src/main/java");
        if (Files.isDirectory(javaRoot, LinkOption.NOFOLLOW_LINKS)) {
            try (Stream<Path> files = Files.walk(javaRoot)) {
                hasJava = files.anyMatch(path ->
                        path.getFileName().toString().endsWith(".java")
                                && Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)
                );
            } catch (IOException exception) {
                throw new IllegalStateException("检查候选 Java 文件失败", exception);
            }
        }
        if (!hasJava) {
            throw invalidProposal("候选模块缺少 Java 执行器源码");
        }
    }

    private static final java.util.regex.Pattern COMPILER_LOCATION = java.util.regex.Pattern.compile(
            "(?m)^\\[ERROR\\] (.+?\\.java):\\[(\\d{1,7}),(\\d{1,7})\\] ([^\\r\\n]*)");

    static final class CandidateCompileFailure extends IllegalStateException {
        final CandidateDiagnostic diagnostic;
        final String compilerKind;

        CandidateCompileFailure(CandidateDiagnostic diagnostic, String compilerKind) {
            super(("COLLECTION_NAME".equals(diagnostic.rule()) ? "候选集合校验失败：" : "Java 编译失败：")
                    + diagnostic.label() + " · " + compilerKind);
            this.diagnostic = diagnostic;
            this.compilerKind = compilerKind;
        }
    }

    static CandidateCompileFailure candidateCompileFailure(Path buildRoot, String output) {
        var matches = COMPILER_LOCATION.matcher(output);
        Path root = buildRoot.toAbsolutePath().normalize();
        Path sourceRoot = root.resolve("src/main/java");
        while (matches.find()) {
            Path file;
            try {
                String location = matches.group(1);
                // Maven on Windows can print absolute drive paths as /C:/... .
                if (root.getFileSystem().getSeparator().equals("\\")
                        && location.matches("^/[A-Za-z]:/.*")) {
                    location = location.substring(1);
                }
                file = Path.of(location);
                file = (file.isAbsolute() ? file : root.resolve(file)).normalize();
            } catch (java.nio.file.InvalidPathException invalid) {
                continue;
            }
            if (!file.startsWith(sourceRoot) || !Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)) continue;
            String relative = root.relativize(file).toString().replace('\\', '/');
            String raw = matches.group(4).toLowerCase(java.util.Locale.ROOT);
            String kind = raw.contains("cannot find symbol") || raw.contains("找不到符号") ? "找不到符号"
                    : raw.contains("incompatible types") || raw.contains("不兼容的类型") ? "类型不匹配"
                    : raw.contains("expected") || raw.contains("需要") ? "语法不完整"
                    : raw.contains("does not exist") || raw.contains("不存在") ? "引用不存在"
                    : "源码编译错误";
            int line = Integer.parseInt(matches.group(2));
            String anchor = "";
            try (Stream<String> source = Files.lines(file, StandardCharsets.UTF_8)) {
                String code = source.skip(Math.max(0, line - 1L)).findFirst().orElse("").replaceAll("\\s+", "");
                if (!code.isEmpty()) anchor = UUID.nameUUIDFromBytes(code.getBytes(StandardCharsets.UTF_8)).toString();
            } catch (IOException | java.io.UncheckedIOException ignored) {
                // A missing anchor still shares the limit by file and compiler error category.
            }
            return new CandidateCompileFailure(new CandidateDiagnostic(relative, "JAVA_COMPILE", kind,
                    line, Integer.valueOf(matches.group(3)), anchor), kind);
        }
        return null;
    }

    private static final class RepairBudget {
        private final Map<String, Integer> spent = new LinkedHashMap<>();
        private final int limit;
        private final int totalLimit;
        private int total;
        private boolean manualMode;
        private int manualRemaining;
        private final Map<String, Integer> manualSpent = new LinkedHashMap<>();

        RepairBudget(int limit, int totalLimit) {
            this.limit = limit;
            this.totalLimit = totalLimit;
        }
        int count(CandidateDiagnostic point) { return spent.getOrDefault(point.key(), 0); }
        void grantOne() { manualMode = true; manualRemaining = 1; }
        boolean canRetry(CandidateDiagnostic point) {
            return manualMode ? manualRemaining > 0 : count(point) < limit && total < totalLimit;
        }
        void charge(CandidateDiagnostic point) {
            if (manualMode) {
                manualRemaining--;
                manualSpent.merge(point.key(), 1, Integer::sum);
            } else {
                spent.put(point.key(), count(point) + 1);
                total++;
            }
        }
        String nextLabel(CandidateDiagnostic point) {
            return manualMode ? "手动追加一次" : (count(point) + 1) + "/" + limit;
        }
        String summary(CandidateDiagnostic point) {
            int manual = manualSpent.getOrDefault(point.key(), 0);
            return "当前错误 " + count(point) + "/" + limit + " 次，整单自动 " + total + "/" + totalLimit + " 次"
                    + (manual == 0 ? "" : "，手动追加 " + manual + " 次");
        }
    }

    record CandidateDiagnostic(String path, String rule, String field, Integer line, Integer column,
                               @com.fasterxml.jackson.annotation.JsonIgnore String anchor) {
        CandidateDiagnostic(String path, String rule, String field, Integer line, Integer column) {
            this(path, rule, field, line, column, "");
        }
        String key() { return path + "|" + rule + "|" + field + "|" + anchor; }

        String label() {
            return path + (field.isEmpty() ? "" : " · " + field)
                    + (line == null ? "" : ":" + line + (column == null ? "" : ":" + column))
                    + "（" + rule + "）";
        }
    }

    private ApiException contractDiagnostic(CandidateDiagnostic diagnostic, String message) {
        return new ApiException(HttpStatus.BAD_GATEWAY, "CODEGEN_INVALID_PROPOSAL", message,
                Map.of("candidateDiagnostic", diagnostic));
    }

    private JsonNode repairCandidateContract(String goal, Consumer<GenerationStage> progress,
                                             Consumer<CodegenProposalRunner.ModelUsage> usage,
                                             Path workspace, String moduleId, List<CodegenStep> steps,
                                             Map<String, Object> payload, RepairBudget budget) {
        while (true) {
            CandidateDiagnostic diagnostic;
            ApiException failure;
            try {
                return readCandidateContract(workspace, moduleId);
            } catch (ApiException rejected) {
                if (budget.limit == 0 || !(rejected.details().get("candidateDiagnostic") instanceof CandidateDiagnostic d)) {
                    throw rejected;
                }
                failure = rejected;
                diagnostic = d;
            }
            int index = repairStep(steps, diagnostic);
            if (index < 0) throw failure;
            if (!budget.canRetry(diagnostic)) {
                throw pauseContractRepair(failure, diagnostic, budget, null);
            }
            try {
                repairFile(goal, progress, usage, workspace, moduleId, steps, payload, budget, diagnostic, index,
                        "按原模块契约和现有能力修复 JSON，不得通过删除功能让校验通过");
            } catch (RepairModelFailure interrupted) {
                progress.accept(GenerationStage.VALIDATING);
                throw pauseContractRepair(failure, diagnostic, budget, interrupted);
            }
        }
    }

    private ApiException pauseContractRepair(ApiException failure, CandidateDiagnostic point, RepairBudget budget,
                                             RepairModelFailure interrupted) {
        var details = new LinkedHashMap<String, Object>();
        details.put("candidateDiagnostic", point);
        details.put("repairCount", budget.count(point));
        details.put("repairTotal", budget.total);
        if (interrupted != null) details.put("repairInterruption", interrupted.getMessage());
        return new ApiException(failure.status(), failure.code(), failure.getMessage(), details);
    }

    private String pausedRepairMessage(ApiException rejected, CandidateDiagnostic point, RepairBudget budget) {
        Object interrupted = rejected.details().get("repairInterruption");
        return point.label() + " · " + rejected.getMessage() + "。自动修复暂停：" + budget.summary(point)
                + (interrupted instanceof String reason ? "。模型请求中断：" + reason : "");
    }

    private static final class RepairModelFailure extends RuntimeException {
        RepairModelFailure(ApiException failure) { super(failure.getMessage(), failure); }
    }

    private int repairStep(List<CodegenStep> steps, CandidateDiagnostic diagnostic) {
        for (int i = 0; i < steps.size(); i++) {
            CodegenStep step = steps.get(i);
            if (step.path().equals(diagnostic.path()) && "GENERATED".equals(step.status())
                    && step.afterContent().length() <= 24_000) return i;
        }
        return -1;
    }

    private boolean repairFile(String goal, Consumer<GenerationStage> progress,
                               Consumer<CodegenProposalRunner.ModelUsage> usage, Path workspace,
                               String moduleId, List<CodegenStep> steps, Map<String, Object> payload,
                               RepairBudget budget, CandidateDiagnostic diagnostic, int index, String advice) {
        CodegenStep step = steps.get(index);
        Map<String, Object> repair = repairPayload(payload);
        repair.put("targetModuleId", moduleId);
        repair.put("files", Map.of(diagnostic.path(), step.afterContent()));
        repair.put("prompt", boundedTitle(goal, ""));
        repair.put("repairTarget", Map.of("path", diagnostic.path(), "location", diagnostic.label(), "advice", advice));
        progress.accept(GenerationStage.WAITING_FOR_MODEL);
        budget.charge(diagnostic);
        JsonNode result;
        try {
            result = proposalRunner.propose(repair, () -> progress.accept(GenerationStage.MODEL_OUTPUT),
                    UUID.randomUUID().toString(), usage, ignored -> {});
        } catch (ApiException failure) {
            if (Thread.currentThread().isInterrupted()) throw failure;
            throw new RepairModelFailure(failure);
        }
        progress.accept(GenerationStage.VALIDATING);
        JsonNode patch = result.path("steps");
        if (!patch.isArray() || patch.size() != 1
                || !diagnostic.path().equals(patch.get(0).path("path").asText())
                || !moduleId.equals(result.path("moduleId").asText())
                || !patch.get(0).path("content").isTextual()) return false;
        String next = patch.get(0).path("content").textValue();
        int updatedBytes = next.getBytes(StandardCharsets.UTF_8).length;
        if (updatedBytes > MAX_STEP_BYTES || next.equals(step.afterContent())) return false;
        long combinedBytes = updatedBytes;
        for (int i = 0; i < steps.size(); i++) {
            if (i != index) combinedBytes += steps.get(i).afterContent().getBytes(StandardCharsets.UTF_8).length;
        }
        if (combinedBytes > 900L * 1024L) return false;
        try {
            validateGeneratedModuleContent("module", diagnostic.path(), next);
        } catch (ApiException rejected) {
            return false;
        }
        Path target = workspace.resolve(diagnostic.path()).normalize();
        requireInside(workspace, target, "修复路径越过候选工作区");
        if (!Files.isRegularFile(target, LinkOption.NOFOLLOW_LINKS) || Files.isSymbolicLink(target)) return false;
        writeText(target, next);
        steps.set(index, new CodegenStep(step.stepId(), step.index(), step.title(), step.path(),
                step.status(), step.existedBefore(), step.beforeContent(), next));
        return true;
    }

    private JsonNode readCandidateContract(Path workspace, String moduleId) {
        String path = MODULE_RESOURCE_ROOT + "orderly-modules/" + moduleId + ".json";
        Path file = workspace.resolve(path);
        if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)) {
            throw invalidProposal("候选模块缺少契约：" + path);
        }
        JsonNode contract;
        try (Stream<Path> candidates = Files.list(file.getParent())) {
            boolean hasAdditionalContract = candidates.anyMatch(candidate -> !candidate.equals(file)
                    && candidate.getFileName().toString().endsWith(".json")
                    && Files.isRegularFile(candidate, LinkOption.NOFOLLOW_LINKS));
            if (hasAdditionalContract) {
                throw invalidProposal("候选模块只能声明一份契约：" + path);
            }
        } catch (IOException exception) {
            throw invalidProposal("无法读取候选模块契约目录：" + path);
        }
        try (InputStream input = Files.newInputStream(file)) {
            byte[] content = input.readNBytes((int) MAX_STEP_BYTES + 1);
            if (content.length > MAX_STEP_BYTES) {
                throw invalidProposal("候选模块契约超过大小限制：" + path);
            }
            contract = objectMapper.reader()
                    .with(DeserializationFeature.FAIL_ON_TRAILING_TOKENS)
                    .with(DeserializationFeature.FAIL_ON_READING_DUP_TREE_KEY)
                    .readTree(new ByteArrayInputStream(content));
        } catch (JsonProcessingException exception) {
            var location = exception.getLocation();
            String position = location == null ? ""
                    : "（第 " + location.getLineNr() + " 行，第 " + location.getColumnNr() + " 列）";
            throw contractDiagnostic(new CandidateDiagnostic(path, "JSON_SYNTAX", "",
                    location == null || location.getLineNr() <= 0 ? null : location.getLineNr(),
                    location == null || location.getColumnNr() <= 0 ? null : location.getColumnNr()),
                    "候选模块契约 JSON 无效：" + path + position);
        } catch (IOException exception) {
            throw invalidProposal("无法读取候选模块契约：" + path);
        }
        if (contract == null || !contract.isObject()) {
            throw contractDiagnostic(new CandidateDiagnostic(path, "JSON_OBJECT", "", null, null),
                    "候选模块契约必须是 JSON 对象：" + path);
        }
        if (!moduleId.equals(contract.path("moduleId").asText())) {
            throw contractDiagnostic(new CandidateDiagnostic(path, "MODULE_ID", "/moduleId", null, null),
                    "候选模块契约 moduleId 必须为 " + moduleId + "：" + path);
        }
        try {
            catalog.parseAndValidateModule(contract);
        } catch (IllegalStateException | IllegalArgumentException exception) {
            String detail = safeMessage(exception);
            String field = "";
            for (String known : List.of("actions", "queries", "plannerRules", "order", "title", "description", "system")) {
                if (detail.contains(known)) {
                    field = "/" + known;
                    break;
                }
            }
            throw contractDiagnostic(new CandidateDiagnostic(path, "CONTRACT_RULE", field, null, null),
                    "候选模块契约不合格：" + path + "，" + detail);
        }
        return contract;
    }

    private Map<String, Object> extractInterfaces(Path workspace, JsonNode contract) {
        List<Map<String, Object>> motionHooks = extractMotionHooks(workspace);
        if (contract == null) {
            return Map.of("actions", List.of(), "queries", List.of(),
                    "plannerRules", List.of(), "motionHooks", motionHooks);
        }
        return Map.of(
                "actions", objectMapper.convertValue(contract.path("actions"), INTERFACE_ROWS),
                "queries", objectMapper.convertValue(contract.path("queries"), INTERFACE_ROWS),
                "plannerRules", objectMapper.convertValue(contract.path("plannerRules"), INTERFACE_ROWS),
                "motionHooks", motionHooks
        );
    }

    private static String readReference(String path) {
        try (InputStream input = new ClassPathResource(path).getInputStream()) {
            byte[] content = input.readNBytes(MAX_REFERENCE_BYTES + 1);
            if (content.length <= MAX_REFERENCE_BYTES) {
                return new String(content, StandardCharsets.UTF_8);
            }
        } catch (IOException exception) {
            // Report a stable error without exposing the classpath or filesystem.
        }
        throw referenceUnavailable(path);
    }

    /** Validates the structural constraints used by the packaged generation contracts. */
    private static boolean matchesProposalSchema(JsonNode value, JsonNode schema, JsonNode contract) {
        if (schema.has("$ref")) {
            String reference = schema.path("$ref").asText();
            return reference.startsWith("#/$defs/")
                    && matchesProposalSchema(value, contract.at(reference.substring(1)), contract);
        }
        if (schema.has("const") && !schema.get("const").equals(value)) return false;
        if (schema.has("enum")) {
            for (JsonNode option : schema.get("enum")) {
                if (option.equals(value)) return true;
            }
            return false;
        }
        return switch (schema.path("type").asText()) {
            case "object" -> {
                if (!value.isObject()) yield false;
                JsonNode properties = schema.path("properties");
                boolean valid = true;
                for (JsonNode required : schema.path("required")) {
                    if (!value.has(required.asText())) valid = false;
                }
                var fields = value.fields();
                while (valid && fields.hasNext()) {
                    var field = fields.next();
                    JsonNode property = properties.get(field.getKey());
                    valid = property == null ? schema.path("additionalProperties").asBoolean(true)
                            : matchesProposalSchema(field.getValue(), property, contract);
                }
                yield valid;
            }
            case "array" -> {
                if (!value.isArray() || value.size() < schema.path("minItems").asInt()
                        || value.size() > schema.path("maxItems").asInt(Integer.MAX_VALUE)) yield false;
                boolean valid = true;
                for (JsonNode item : value) {
                    if (!matchesProposalSchema(item, schema.path("items"), contract)) {
                        valid = false;
                        break;
                    }
                }
                yield valid;
            }
            case "string" -> {
                if (!value.isTextual()) yield false;
                String text = value.textValue();
                int length = text.codePointCount(0, text.length());
                yield length >= schema.path("minLength").asInt()
                        && length <= schema.path("maxLength").asInt(Integer.MAX_VALUE)
                        && (!schema.has("pattern") || text.matches(schema.get("pattern").asText()));
            }
            case "boolean" -> value.isBoolean();
            case "integer" -> value.isIntegralNumber() && value.canConvertToInt()
                    && value.intValue() >= schema.path("minimum").asInt(Integer.MIN_VALUE)
                    && value.intValue() <= schema.path("maximum").asInt(Integer.MAX_VALUE);
            default -> schema.has("const");
        };
    }

    private JsonNode readSchema(String path) {
        try {
            return objectMapper.readTree(readReference(path));
        } catch (IOException exception) {
            throw referenceUnavailable(path);
        }
    }

    private static ApiException referenceUnavailable(String path) {
        return new ApiException(HttpStatus.SERVICE_UNAVAILABLE, "CODEGEN_REFERENCE_UNAVAILABLE",
                "生成器参考资料不可用：" + path);
    }

    private static List<String> moduleSpiSignatures() {
        return Arrays.stream(OrderlyModule.class.getDeclaredMethods())
                .filter(method -> Modifier.isAbstract(method.getModifiers()) || "query".equals(method.getName()))
                .sorted(Comparator.comparing(Method::getName))
                .map(CodegenService::methodSignature)
                .toList();
    }

    private static List<String> publicSignatures(Class<?> type) {
        var signatures = new ArrayList<String>();
        for (var constructor : type.getConstructors()) {
            signatures.add(type.getSimpleName() + parameterSignature(constructor));
        }
        for (Method method : type.getDeclaredMethods()) {
            if (Modifier.isPublic(method.getModifiers()) && !method.isSynthetic()) {
                signatures.add(methodSignature(method));
            }
        }
        return signatures.stream().sorted().toList();
    }

    private static String methodSignature(Method method) {
        String prefix = Modifier.isStatic(method.getModifiers()) ? "static " : "";
        return prefix + method.getGenericReturnType().getTypeName() + " " + method.getName()
                + parameterSignature(method);
    }

    private static String parameterSignature(Executable executable) {
        return "(" + String.join(", ", Arrays.stream(executable.getGenericParameterTypes())
                .map(Type::getTypeName).toList()) + ")";
    }

    private Set<String> sharedMotionVariables(String themeId, boolean frameworkTarget) {
        Set<String> variables = CodegenCssVariables.declared(readReference(FRAMEWORK_TOKENS));
        if (themeCatalog.contains(themeId)) {
            for (String path : themeCatalog.require(themeId).styles()) {
                if (frameworkTarget && THEME_STYLE_FILES.contains(path)) {
                    continue;
                }
                themeCatalog.readAsset(themeId, path)
                        .filter(asset -> asset.content().length <= MAX_STEP_BYTES)
                        .map(asset -> new String(asset.content(), StandardCharsets.UTF_8))
                        .ifPresent(css -> variables.addAll(CodegenCssVariables.declared(css)));
            }
        }
        return variables;
    }

    private void validateMotionVariables(
            List<CodegenStep> steps,
            Path workspace,
            boolean framework,
            Set<String> sharedVariables
    ) {
        List<String> styles = framework ? THEME_STYLE_FILES : List.of(MODULE_CSS_PATH);
        if (steps.stream().noneMatch(step -> styles.contains(step.path()))) {
            return;
        }
        Map<String, String> before = new LinkedHashMap<>();
        Map<String, String> after = new LinkedHashMap<>();
        for (String path : styles) {
            CodegenStep change = steps.stream().filter(step -> path.equals(step.path()))
                    .findFirst().orElse(null);
            String candidate = readCandidateStyle(workspace, path);
            after.put(path, candidate);
            before.put(path, change == null ? candidate : change.beforeContent());
        }
        Set<String> previousVariables = new LinkedHashSet<>(sharedVariables);
        before.values().forEach(css -> previousVariables.addAll(CodegenCssVariables.declared(css)));
        Set<String> candidateVariables = new LinkedHashSet<>(sharedVariables);
        after.values().forEach(css -> candidateVariables.addAll(CodegenCssVariables.declared(css)));
        for (String path : styles) {
            String unknown = CodegenCssVariables.newUnresolved(
                    before.get(path), after.get(path), previousVariables, candidateVariables);
            if (unknown != null) {
                throw invalidProposal("候选动效引用未定义的 CSS 变量 " + unknown + "：" + path);
            }
        }
    }

    private String readCandidateStyle(Path rootPath, String path) {
        Path file = rootPath.resolve(path);
        if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)) {
            return "";
        }
        try (InputStream input = Files.newInputStream(file)) {
            byte[] content = input.readNBytes((int) MAX_STEP_BYTES + 1);
            if (content.length <= MAX_STEP_BYTES) {
                return new String(content, StandardCharsets.UTF_8);
            }
        } catch (IOException exception) {
            // The public diagnostic identifies the relative candidate file.
        }
        throw invalidProposal("无法读取候选动效样式：" + path);
    }

    private List<Map<String, Object>> extractMotionHooks(Path workspace) {
        Pattern hook = Pattern.compile(
                "data-motion-scope\\s*=\\s*[\"']([a-z0-9_-]{1,80})[\"']",
                Pattern.CASE_INSENSITIVE
        );
        LinkedHashSet<String> scopes = new LinkedHashSet<>();
        try (Stream<Path> files = Files.walk(workspace)) {
            for (Path file : files
                    .filter(path -> Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS))
                    .filter(path -> {
                        String name = path.getFileName().toString()
                                .toLowerCase(java.util.Locale.ROOT);
                        return name.endsWith(".js")
                                || name.endsWith(".mjs")
                                || name.endsWith(".html")
                                || name.endsWith(".css");
                    })
                    .limit(80)
                    .toList()) {
                String text = Files.readString(file, StandardCharsets.UTF_8);
                Matcher matcher = hook.matcher(text);
                while (matcher.find() && scopes.size() < 32) {
                    scopes.add(matcher.group(1));
                }
            }
        } catch (IOException exception) {
            throw new IllegalStateException("扫描候选动效挂点失败", exception);
        }
        return scopes.stream()
                .map(scope -> Map.<String, Object>of(
                        "scope", scope,
                        "state", "candidate",
                        "phase", "declared"
                ))
                .toList();
    }

    private record ReferenceSnapshot(Map<String, String> files, List<String> omitted) {}

    private boolean isPrimaryReference(String path) {
        return path.equals("pom.xml") || path.equals(MODULE_SPI_PATH) || MODULE_UI_PATHS.contains(path)
                || THEME_STYLE_FILES.contains(path) || path.startsWith(MODULE_RESOURCE_ROOT + "orderly-modules/")
                || path.startsWith("src/main/java/");
    }

    private ReferenceSnapshot snapshotTextFiles(Path sourceRoot) {
        if (sourceRoot == null || !Files.isDirectory(sourceRoot, LinkOption.NOFOLLOW_LINKS)) {
            return new ReferenceSnapshot(Map.of(), List.of());
        }
        Map<String, String> result = new LinkedHashMap<>();
        List<String> omitted = new ArrayList<>();
        long total = 0;
        try (Stream<Path> files = Files.walk(sourceRoot)) {
            List<Path> ordered = files
                    .filter(path -> !path.equals(sourceRoot))
                    .filter(path -> !path.normalize().startsWith(
                            sourceRoot.resolve("target").normalize()
                    ))
                    .filter(path -> Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS))
                    .filter(path -> !Files.isSymbolicLink(path))
                    .filter(path -> isTextFile(path)
                            || sourceRoot.relativize(path).toString().replace('\\', '/').equals(MODULE_SPI_PATH))
                    .sorted(Comparator.<Path, Boolean>comparing(path -> !isPrimaryReference(
                            sourceRoot.relativize(path).toString().replace('\\', '/')))
                            .thenComparing(path -> sourceRoot.relativize(path).toString()))
                    .limit(MAX_TEXT_FILES * 2L)
                    .toList();
            for (Path file : ordered) {
                long size = Files.size(file);
                String relative = sourceRoot.relativize(file)
                        .toString()
                        .replace('\\', '/');
                if (result.size() >= MAX_TEXT_FILES || size > MAX_INPUT_BYTES || total + size > MAX_INPUT_BYTES) {
                    omitted.add(relative);
                    continue;
                }
                result.put(relative, Files.readString(file, StandardCharsets.UTF_8));
                total += size;
            }
            return new ReferenceSnapshot(Map.copyOf(result), List.copyOf(omitted));
        } catch (IOException exception) {
            throw new IllegalStateException("读取目标模块文本快照失败", exception);
        }
    }

    private boolean isTextFile(Path path) {
        String name = path.getFileName().toString().toLowerCase(java.util.Locale.ROOT);
        return TEXT_EXTENSIONS.stream().anyMatch(name::endsWith)
                || name.equals("pom.xml");
    }

    private void prepareBuildPom(Path pom, Path kernel) {
        try {
            String text = Files.readString(pom, StandardCharsets.UTF_8);
            Files.writeString(
                    pom,
                    kernelDependency(normalizeGeneratedPom(text), kernel),
                    StandardCharsets.UTF_8
            );
        } catch (IOException exception) {
            throw new IllegalStateException("准备候选 Maven 父工程路径失败", exception);
        }
    }

    private String normalizeGeneratedPom(String pom) {
        return normalizeGeneratedPom(
                pom,
                repositoryRoot.resolve("pom.xml").toString()
        );
    }

    private String normalizeGeneratedPom(String pom, String parentPath) {
        try {
            ParentCoordinates coordinates = parentCoordinates(
                    Files.readString(
                            repositoryRoot.resolve("pom.xml"),
                            StandardCharsets.UTF_8
                    )
            );
            return ensureKernelDependencyVersion(
                    ensureParentRelativePath(pom, parentPath, coordinates)
            );
        } catch (IOException exception) {
            throw new IllegalStateException("读取仓库根 pom.xml 失败", exception);
        }
    }

    private void normalizeGeneratedModule(
            Path workspace,
            String moduleId,
            List<CodegenStep> steps,
            String fallbackQueryId
    ) {
        Path pom = workspace.resolve("pom.xml");
        if (Files.isRegularFile(pom, LinkOption.NOFOLLOW_LINKS)) {
            String original = readText(pom);
            String normalizedPom = ensureModuleArtifactId(
                    normalizeGeneratedPom(original, "../../pom.xml"),
                    moduleId
            );
            writeText(pom, normalizedPom);
            recordNormalizedContent(steps, "pom.xml", original, normalizedPom);
        }

        Path manifest = workspace.resolve(MODULE_RESOURCE_ROOT + "orderly-ui/module.json");
        if (Files.isRegularFile(manifest, LinkOption.NOFOLLOW_LINKS)) {
            try {
                String original = readText(manifest);
                String normalizedManifest = normalizeModuleUiManifest(
                        original,
                        moduleId,
                        fallbackQueryId
                );
                writeText(manifest, normalizedManifest);
                recordNormalizedContent(
                        steps,
                        MODULE_RESOURCE_ROOT + "orderly-ui/module.json",
                        original,
                        normalizedManifest
                );
            } catch (IllegalArgumentException | IOException exception) {
                throw invalidProposal(
                        "候选模块 UI 清单不合格：" + safeMessage(exception)
                );
            }
        }

        Path script = workspace.resolve(MODULE_RESOURCE_ROOT + "orderly-ui/module.js");
        if (Files.isRegularFile(script, LinkOption.NOFOLLOW_LINKS)) {
            try {
                requireDefaultModuleExport(readText(script));
            } catch (IllegalArgumentException exception) {
                throw invalidProposal("候选模块 UI 脚本不合格：" + exception.getMessage());
            }
        }
    }

    private void recordNormalizedContent(
            List<CodegenStep> steps,
            String path,
            String original,
            String content
    ) {
        for (int index = 0; index < steps.size(); index++) {
            CodegenStep step = steps.get(index);
            if (path.equals(step.path())) {
                steps.set(index, step.withAfterContent(content));
                return;
            }
        }
        if (!original.equals(content)) {
            int index = steps.size() + 1;
            steps.add(new CodegenStep("s" + index, index, "规范化 " + path, path, "GENERATED",
                    true, original, content));
        }
    }

    static String normalizeModuleUiManifest(
            String content,
            String moduleId,
            String fallbackQueryId
    ) throws IOException {
        ObjectMapper mapper = new ObjectMapper();
        JsonNode root = mapper.readTree(content);
        if (root == null || !root.isObject()) {
            throw new IllegalArgumentException("module.json 必须是 JSON 对象");
        }
        JsonNode view = root.path("view").isObject() ? root.path("view") : root;

        String viewId = textValue(view.path("id"));
        if (viewId.isBlank()) {
            viewId = textValue(root.path("id"));
        }
        if (viewId.isBlank()) {
            viewId = derivedViewId(moduleId);
        }
        if (!viewId.matches("[a-z][a-z0-9-]{0,63}")) {
            throw new IllegalArgumentException("view.id 非法：" + viewId);
        }

        String caption = firstText(
                textValue(view.path("caption")),
                textValue(view.path("title")),
                textValue(root.path("title")),
                moduleId
        );
        String icon = firstText(
                textValue(view.path("icon")),
                "spark"
        );
        String script = uiAssetName(root, "script", "entry", "js");
        String style = uiAssetName(root, "style", "styles", "css");

        Map<String, Object> normalized = new LinkedHashMap<>();
        normalized.put("version", 1);
        normalized.put("view", Map.of(
                "id", viewId,
                "caption", caption,
                "icon", icon
        ));

        JsonNode rawCard = root.path("card");
        Map<String, Object> card = new LinkedHashMap<>();
        if (rawCard.isObject() || (!root.has("version") && !fallbackQueryId.isBlank())) {
            card.put("title", firstText(
                    textValue(rawCard.path("title")),
                    caption
            ));
            card.put("description", firstText(
                    textValue(rawCard.path("description")),
                    textValue(root.path("description")),
                    "由模块提供的数据摘要。"
            ));
            card.put("badge", firstText(
                    textValue(rawCard.path("badge")),
                    "模块数据"
            ));
            card.put("icon", firstText(
                    textValue(rawCard.path("icon")),
                    icon
            ));
            card.put("countKey", firstText(textValue(rawCard.path("countKey")), "count"));
            card.put("unit", firstText(textValue(rawCard.path("unit")), "项"));
            card.put(
                    "queryId",
                    firstText(
                            textValue(rawCard.path("queryId")),
                            fallbackQueryId
                    )
            );
        }
        if (!card.isEmpty()) normalized.put("card", Map.copyOf(card));
        normalized.put(
                "examples",
                root.path("examples").isArray()
                        ? root.path("examples").deepCopy()
                        : List.of()
        );
        normalized.put(
                "settings",
                root.path("settings").isArray()
                        ? root.path("settings").deepCopy()
                        : List.of()
        );
        if (root.path("icons").isObject()) {
            normalized.put("icons", root.path("icons").deepCopy());
        }
        if (root.path("assets").isObject()) {
            normalized.put("assets", root.path("assets").deepCopy());
        }
        normalized.put("script", script);
        normalized.put("style", style);
        return mapper.writerWithDefaultPrettyPrinter().writeValueAsString(normalized)
                + System.lineSeparator();
    }

    static String requireDefaultModuleExport(String script) {
        if (!Pattern.compile("(?m)^\\s*export\\s+default\\s+")
                .matcher(script)
                .find()) {
            throw new IllegalArgumentException(
                    "module.js 必须包含顶层 `export default` 挂载函数"
            );
        }
        return script;
    }

    private static String uiAssetName(
            JsonNode root,
            String primary,
            String legacy,
            String extension
    ) {
        String value = textValue(root.path(primary));
        if (value.isBlank() && "styles".equals(legacy)) {
            JsonNode styles = root.path(legacy);
            if (styles.isArray() && !styles.isEmpty()) {
                value = textValue(styles.get(0));
            }
        } else if (value.isBlank()) {
            value = textValue(root.path(legacy));
        }
        if (value.isBlank()) {
            value = "module." + extension;
        }
        if (!value.matches("[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
                || !value.toLowerCase(java.util.Locale.ROOT)
                .endsWith("." + extension)) {
            throw new IllegalArgumentException(
                    extension + " 资源名非法：" + value
            );
        }
        return value;
    }

    private static String derivedViewId(String moduleId) {
        String value = moduleId.startsWith("module_")
                ? moduleId.substring("module_".length())
                : moduleId;
        value = value.toLowerCase(java.util.Locale.ROOT)
                .replaceAll("[^a-z0-9-]+", "-")
                .replaceAll("-+", "-")
                .replaceAll("^-|-$", "");
        if (value.isBlank()) {
            return "generated-module";
        }
        if (!Character.isLetter(value.charAt(0))) {
            value = "view-" + value;
        }
        return value.substring(0, Math.min(value.length(), 64));
    }

    private static String textValue(JsonNode node) {
        return node != null && node.isTextual() ? node.asText().trim() : "";
    }

    private static String firstText(String... values) {
        for (String value : values) {
            if (value != null && !value.isBlank()) {
                return value;
            }
        }
        return "";
    }

    static String ensureParentRelativePath(
            String pom,
            String rootPom,
            ParentCoordinates coordinates
    ) {
        Matcher parent = Pattern.compile(
                "(?s)<parent\\b[^>]*>.*?</parent>"
        ).matcher(pom);
        if (!parent.find()) {
            throw new IllegalStateException("候选 pom.xml 缺少 parent 定义");
        }
        String normalizedParent = "<parent>"
                + System.lineSeparator()
                + "    <groupId>" + xmlEscape(coordinates.groupId()) + "</groupId>"
                + System.lineSeparator()
                + "    <artifactId>" + xmlEscape(coordinates.artifactId()) + "</artifactId>"
                + System.lineSeparator()
                + "    <version>" + xmlEscape(coordinates.version()) + "</version>"
                + System.lineSeparator()
                + "    <relativePath>" + xmlEscape(rootPom) + "</relativePath>"
                + System.lineSeparator()
                + "</parent>";
        return pom.substring(0, parent.start())
                + normalizedParent
                + pom.substring(parent.end());
    }

    static String ensureKernelDependencyVersion(String pom) {
        return kernelDependency(pom, null);
    }

    static String kernelDependency(String pom, Path hostKernel) {
        Matcher dependency = Pattern.compile(
                "(?s)<dependency\\b[^>]*>.*?</dependency>"
        ).matcher(pom);
        while (dependency.find()) {
            String body = dependency.group();
            if (!elementValue(body, "groupId").equals("com.orderly")
                    || !elementValue(body, "artifactId").equals("orderly-kernel")) {
                continue;
            }
            if (hostKernel != null) {
                String pinned = "<dependency><groupId>com.orderly</groupId><artifactId>orderly-kernel</artifactId>"
                        + "<version>${project.version}</version><scope>system</scope><systemPath>"
                        + xmlEscape(hostKernel.toString()) + "</systemPath></dependency>";
                return pom.substring(0, dependency.start()) + pinned + pom.substring(dependency.end());
            }
            Matcher version = Pattern.compile(
                    "(?s)<version\\b[^>]*>.*?</version>"
            ).matcher(body);
            String normalized = version.find()
                    ? version.replaceFirst(Matcher.quoteReplacement(
                            "<version>${project.version}</version>"
                    ))
                    : body.replace(
                            elementTag(body, "artifactId"),
                            elementTag(body, "artifactId")
                                    + System.lineSeparator()
                                    + "            <version>${project.version}</version>"
                    );
            return pom.substring(0, dependency.start())
                    + normalized
                    + pom.substring(dependency.end());
        }
        throw new IllegalStateException(
                "候选 pom.xml 缺少 com.orderly:orderly-kernel 依赖"
        );
    }

    static String ensureModuleArtifactId(String pom, String moduleId) {
        Matcher parent = Pattern.compile(
                "(?s)<parent\\b[^>]*>.*?</parent>"
        ).matcher(pom);
        int searchStart = parent.find() ? parent.end() : 0;
        int dependencies = pom.indexOf("<dependencies", searchStart);
        Matcher artifact = Pattern.compile(
                "(?s)<artifactId\\b[^>]*>[^<]*</artifactId>"
        ).matcher(pom);
        if (!artifact.find(searchStart)
                || (dependencies >= 0 && artifact.start() > dependencies)) {
            throw new IllegalStateException("候选 pom.xml 缺少模块 artifactId");
        }
        return pom.substring(0, artifact.start())
                + "<artifactId>" + xmlEscape(moduleId) + "</artifactId>"
                + pom.substring(artifact.end());
    }

    private static String elementValue(String xml, String element) {
        Matcher matcher = Pattern.compile(
                "(?s)<" + Pattern.quote(element) + "\\b[^>]*>([^<]*)</"
                        + Pattern.quote(element) + ">"
        ).matcher(xml);
        return matcher.find() ? matcher.group(1).trim() : "";
    }

    private static String elementTag(String xml, String element) {
        Matcher matcher = Pattern.compile(
                "(?s)<" + Pattern.quote(element) + "\\b[^>]*>.*?</"
                        + Pattern.quote(element) + ">"
        ).matcher(xml);
        if (!matcher.find()) {
            throw new IllegalStateException("候选 pom.xml 缺少 " + element);
        }
        return matcher.group();
    }

    static ParentCoordinates parentCoordinates(String rootPom) {
        String withoutParent = Pattern.compile(
                "(?s)<parent\\b[^>]*>.*?</parent>"
        ).matcher(rootPom).replaceFirst("");
        return new ParentCoordinates(
                topLevelValue(withoutParent, "groupId"),
                topLevelValue(withoutParent, "artifactId"),
                topLevelValue(withoutParent, "version")
        );
    }

    private static String topLevelValue(String pom, String element) {
        String value = elementValue(pom, element);
        if (value.isBlank()) {
            throw new IllegalStateException("根 pom.xml 缺少 " + element);
        }
        return value;
    }

    private static String xmlEscape(String value) {
        return value.replace("&", "&amp;")
                .replace("<", "&lt;")
                .replace(">", "&gt;")
                .replace("\"", "&quot;")
                .replace("'", "&apos;");
    }

    private String mavenExecutable() {
        String home = System.getenv("MAVEN_HOME");
        if (home == null || home.isBlank()) {
            home = System.getenv("M2_HOME");
        }
        if (home != null && !home.isBlank()) {
            Path executable = Path.of(home, "bin", isWindows() ? "mvn.cmd" : "mvn");
            if (Files.isRegularFile(executable, LinkOption.NOFOLLOW_LINKS)) {
                return executable.toString();
            }
        }
        return isWindows() ? "mvn.cmd" : "mvn";
    }

    private boolean requiresBuild(CodegenSession session) {
        return !("motion".equals(session.mode())
                && "framework".equals(session.motionTarget()));
    }

    private Path workspaceFor(String sessionId) {
        Path workspace = workspacesDirectory.resolve(sessionId).resolve("source").normalize();
        requireInside(workspacesDirectory, workspace, "候选工作区路径越界");
        return workspace;
    }

    private Path targetRoot(CodegenSession session) {
        if ("motion".equals(session.mode())
                && "framework".equals(session.motionTarget())) {
            Path theme = themesDirectory.resolve(session.themeId()).normalize();
            requireInside(themesDirectory, theme, "目标主题路径越界");
            return theme;
        }
        Path module = moduleSourceDirectory.resolve(session.moduleId()).normalize();
        requireInside(moduleSourceDirectory, module, "目标模块路径越界");
        return module;
    }

    private String versionTargetKey(CodegenSession session) {
        return "motion".equals(session.mode())
                && "framework".equals(session.motionTarget())
                ? "theme:" + session.themeId()
                : "module:" + session.moduleId();
    }

    private void restoreFile(Path root, String sessionId, CodegenStep step) {
        Path file = root.resolve(step.path()).normalize();
        requireInside(root, file, "回滚路径越过目标目录");
        if (step.existedBefore()) {
            writeText(file, step.beforeContent());
            return;
        }
        if (Files.exists(file, LinkOption.NOFOLLOW_LINKS)) {
            if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)
                    || Files.isSymbolicLink(file)) {
                throw new IllegalStateException("回滚目标不是普通文件：" + step.path());
            }
            moveToTrash(
                    file,
                    sessionId,
                    step.stepId() + "-" + file.getFileName()
            );
        }
    }

    private boolean liveContentMatches(Path file, String expected) {
        if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)
                || Files.isSymbolicLink(file)) {
            return false;
        }
        try {
            return expected.equals(Files.readString(file, StandardCharsets.UTF_8));
        } catch (IOException exception) {
            return false;
        }
    }

    private void writeText(Path file, String content) {
        try {
            Files.createDirectories(file.getParent());
            Files.writeString(file, content, StandardCharsets.UTF_8);
        } catch (IOException exception) {
            throw new IllegalStateException("写入候选文本文件失败：" + file.getFileName());
        }
    }

    private String readText(Path file) {
        try {
            return Files.readString(file, StandardCharsets.UTF_8);
        } catch (IOException exception) {
            throw new IllegalStateException("读取候选文本文件失败：" + file.getFileName());
        }
    }

    private Path moveToTrash(Path source, String namespace, String name) {
        String safeNamespace = namespace.replaceAll("[^A-Za-z0-9_-]", "_");
        String safeName = name.replaceAll("[^A-Za-z0-9._-]", "_");
        Path target = trashDirectory
                .resolve(safeNamespace)
                .resolve(UUID.randomUUID() + "-" + safeName)
                .normalize();
        requireInside(trashDirectory, target, "代码生成回收站路径越界");
        try {
            Files.createDirectories(target.getParent());
            return Files.move(source, target);
        } catch (IOException exception) {
            throw new IllegalStateException("移动到代码生成回收站失败：" + name, exception);
        }
    }

    private void copyDirectoryIfPresent(Path source, Path destination) {
        if (source == null || !Files.isDirectory(source, LinkOption.NOFOLLOW_LINKS)) {
            try {
                Files.createDirectories(destination);
            } catch (IOException exception) {
                throw new IllegalStateException("创建候选工作区失败", exception);
            }
            return;
        }
        copyDirectory(source, destination, true);
    }

    private void copyDirectory(Path source, Path destination) {
        copyDirectory(source, destination, false);
    }

    private void copyDirectory(Path source, Path destination, boolean omitBuildOutput) {
        if (!Files.isDirectory(source, LinkOption.NOFOLLOW_LINKS)
                || Files.isSymbolicLink(source)) {
            throw new IllegalStateException("复制源必须是普通目录");
        }
        try {
            Files.createDirectories(destination);
            Path buildOutput = source.resolve("target");
            try (Stream<Path> paths = Files.walk(source)) {
                for (Path path : paths.filter(path -> !omitBuildOutput || !path.startsWith(buildOutput))
                        .sorted().toList()) {
                    if (path.equals(source)) {
                        continue;
                    }
                    if (Files.isSymbolicLink(path)) {
                        throw new IllegalStateException("候选目录包含符号链接：" + path);
                    }
                    Path target = destination.resolve(source.relativize(path)).normalize();
                    requireInside(destination, target, "复制目标越过候选目录");
                    if (Files.isDirectory(path, LinkOption.NOFOLLOW_LINKS)) {
                        Files.createDirectories(target);
                    } else if (Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)) {
                        Files.createDirectories(target.getParent());
                        Files.copy(path, target, StandardCopyOption.REPLACE_EXISTING);
                    }
                }
            }
        } catch (IOException exception) {
            throw new IllegalStateException("复制候选目录失败", exception);
        }
    }

    static String hashTree(Path rootDirectory) {
        MessageDigest digest;
        try {
            digest = MessageDigest.getInstance("SHA-256");
            Path buildOutput = rootDirectory.resolve("target").normalize();
            try (Stream<Path> paths = Files.walk(rootDirectory)) {
                paths.filter(path -> !path.equals(rootDirectory))
                        .filter(path -> !path.normalize().startsWith(buildOutput))
                        .sorted(Comparator.comparing(path ->
                                rootDirectory.relativize(path).toString()
                        ))
                        .forEach(path -> {
                            String relative = rootDirectory.relativize(path)
                                    .toString()
                                    .replace('\\', '/');
                            digest.update(relative.getBytes(StandardCharsets.UTF_8));
                            if (Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)
                                    && !Files.isSymbolicLink(path)) {
                                try {
                                    digest.update(Files.readAllBytes(path));
                                } catch (IOException exception) {
                                    throw new IllegalStateException(
                                            "读取版本摘要失败",
                                            exception
                                    );
                                }
                            }
                        });
            }
            return HexFormat.of().formatHex(digest.digest());
        } catch (NoSuchAlgorithmException | IOException exception) {
            throw new IllegalStateException("计算候选版本摘要失败", exception);
        }
    }

    private void reconcileVersions() {
        List<CodegenVersion> versions = new ArrayList<>(loadVersions());
        boolean changed = false;
        for (int index = 0; index < versions.size(); index++) {
            CodegenVersion version = versions.get(index);
            if (!"PENDING_RESTART".equals(version.status())) {
                continue;
            }
            Path target = repositoryRoot.resolve(version.relativePath()).normalize();
            requireInside(repositoryRoot, target, "版本目标路径越过仓库");
            if (Files.isDirectory(target, LinkOption.NOFOLLOW_LINKS)
                    && version.sourceHash().equals(hashTree(target))) {
                versions.set(index, version.withStatus("ACTIVE"));
                changed = true;
            }
        }
        Map<String, String> activeTargets = new LinkedHashMap<>();
        for (int index = 0; index < versions.size(); index++) {
            CodegenVersion version = versions.get(index);
            if ("ACTIVE".equals(version.status())) {
                String prior = activeTargets.putIfAbsent(
                        version.targetKey(),
                        version.versionId()
                );
                if (prior != null) {
                    versions.set(index, version.withStatus("DEPRECATED"));
                    changed = true;
                }
            }
        }
        if (changed) {
            saveVersions(versions);
        }
    }

    private void updateVersionStatus(String versionId, String status) {
        List<CodegenVersion> versions = new ArrayList<>(loadVersions());
        versions.replaceAll(version -> version.versionId().equals(versionId)
                ? version.withStatus(status)
                : version);
        saveVersions(versions);
    }

    private List<CodegenVersion> loadVersions() {
        if (!Files.isRegularFile(ledgerFile, LinkOption.NOFOLLOW_LINKS)) {
            return List.of();
        }
        try {
            return objectMapper.readValue(ledgerFile.toFile(), VERSION_LIST);
        } catch (IOException exception) {
            throw new IllegalStateException("读取模块版本账本失败", exception);
        }
    }

    private void saveVersions(List<CodegenVersion> versions) {
        writeJsonAtomically(ledgerFile, versions);
    }

    private CodegenSession requireSession(String sessionId) {
        if (sessionId == null || !sessionId.matches("[A-Za-z0-9_-]{1,100}")) {
            throw new ApiException(
                    HttpStatus.BAD_REQUEST,
                    "CODEGEN_SESSION_ID_INVALID",
                    "生成会话 ID 非法"
            );
        }
        Path file = sessionsDirectory.resolve(sessionId + ".json").normalize();
        requireInside(sessionsDirectory, file, "生成会话路径越界");
        if (!Files.isRegularFile(file, LinkOption.NOFOLLOW_LINKS)
                || Files.isSymbolicLink(file)) {
            throw new ApiException(
                    HttpStatus.NOT_FOUND,
                    "CODEGEN_SESSION_NOT_FOUND",
                    "生成会话不存在"
            );
        }
        return readSession(file);
    }

    private CodegenSession readSession(Path file) {
        try {
            CodegenSession session = objectMapper.readValue(file.toFile(), CodegenSession.class);
            if (session.schemaVersion() != SCHEMA_VERSION) {
                throw new IllegalStateException("不支持的生成会话版本");
            }
            return session;
        } catch (IOException exception) {
            throw new IllegalStateException("读取生成会话失败", exception);
        }
    }

    private static boolean isNumberableCandidate(CodegenSession session) {
        return "module".equals(session.mode()) && session.moduleId() != null && !session.moduleId().isBlank()
                && ("READY".equals(session.build().status()) || "APPLIED".equals(session.status()));
    }

    private void initializeCandidateVersions() {
        synchronized (candidateVersionCounters) {
            List<CodegenSession> known = storedSessions().stream()
                    .filter(session -> "module".equals(session.mode()))
                    .sorted(Comparator.comparing(CodegenSession::createdAt).thenComparing(CodegenSession::sessionId))
                    .toList();
            for (CodegenSession session : known) {
                if (session.candidateNumber() != null) {
                    candidateVersionCounters.merge(session.moduleId(), session.candidateNumber(), Math::max);
                }
            }
            for (CodegenSession session : known) {
                if (session.candidateNumber() == null && isNumberableCandidate(session)) saveSession(session);
            }
        }
    }

    private void saveSession(CodegenSession session) {
        if (session.candidateNumber() == null && isNumberableCandidate(session)) {
            synchronized (candidateVersionCounters) {
                int next = candidateVersionCounters.getOrDefault(session.moduleId(), 0) + 1;
                writeSession(session.withCandidateNumber(next));
                candidateVersionCounters.put(session.moduleId(), next);
            }
            return;
        }
        writeSession(session);
    }

    private void writeSession(CodegenSession session) {
        Path file = sessionsDirectory.resolve(session.sessionId() + ".json").normalize();
        requireInside(sessionsDirectory, file, "生成会话路径越界");
        writeJsonAtomically(file, session);
    }

    private void writeJsonAtomically(Path target, Object value) {
        Path temporary = target.resolveSibling(
                "." + target.getFileName() + "." + UUID.randomUUID() + ".tmp"
        );
        try {
            Files.createDirectories(target.getParent());
            objectMapper.writerWithDefaultPrettyPrinter()
                    .writeValue(temporary.toFile(), value);
            Files.move(
                    temporary,
                    target,
                    StandardCopyOption.REPLACE_EXISTING,
                    StandardCopyOption.ATOMIC_MOVE
            );
        } catch (java.nio.file.AtomicMoveNotSupportedException exception) {
            try {
                objectMapper.writerWithDefaultPrettyPrinter()
                        .writeValue(temporary.toFile(), value);
                Files.move(temporary, target, StandardCopyOption.REPLACE_EXISTING);
            } catch (IOException nested) {
                throw new IllegalStateException("写入生成数据失败", nested);
            }
        } catch (IOException exception) {
            throw new IllegalStateException("写入生成数据失败", exception);
        }
    }

    private SessionView view(CodegenSession session) {
        List<StepView> steps = session.steps().stream()
                .map(StepView::from)
                .toList();
        List<CodegenVersion> history = loadVersions().stream()
                .filter(version -> version.targetKey().equals(versionTargetKey(session)))
                .sorted(Comparator.comparing(CodegenVersion::createdAt).reversed())
                .toList();
        BuildControl build = activeBuilds.get(session.sessionId());
        return new SessionView(
                session.sessionId(),
                session.mode(),
                session.motionTarget(),
                session.themeId(),
                session.moduleId(),
                session.summary(),
                session.status(),
                session.build().status(),
                session.build().message(),
                session.preview().status(),
                session.preview().url(),
                session.applyVersionId(),
                steps,
                session.interfaces(),
                history,
                session.createdAt(),
                session.updatedAt(),
                session.candidateNumber(),
                repairState(session),
                build == null ? "" : build.id.toString(),
                build != null && build.cancelled && Set.of("QUEUED", "BUILDING").contains(session.build().status())
        );
    }

    private Object lockFor(String sessionId) {
        return sessionLocks.computeIfAbsent(sessionId, ignored -> new Object());
    }

    private void initializeDirectories() {
        try {
            for (Path directory : List.of(
                    root,
                    sessionsDirectory,
                    workspacesDirectory,
                    buildsDirectory,
                    artifactsDirectory,
                    versionsDirectory,
                    trashDirectory
            )) {
                Files.createDirectories(directory);
                if (!Files.isDirectory(directory, LinkOption.NOFOLLOW_LINKS)
                        || Files.isSymbolicLink(directory)) {
                    throw new IllegalStateException("生成数据目录必须是普通本地目录：" + directory);
                }
            }
        } catch (IOException exception) {
            throw new IllegalStateException("初始化代码生成数据目录失败", exception);
        }
    }

    private void resetStalePreviews() {
        try (Stream<Path> files = Files.list(sessionsDirectory)) {
            for (Path file : files
                    .filter(path -> path.getFileName().toString().endsWith(".json"))
                    .filter(path -> Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS))
                    .filter(path -> !Files.isSymbolicLink(path))
                    .toList()) {
                CodegenSession session = readSession(file);
                if (!"STOPPED".equals(session.preview().status())) {
                    saveSession(session.withPreview(new PreviewState("STOPPED", "", "")));
                }
            }
        } catch (IOException exception) {
            throw new IllegalStateException("清理过期代码生成预览状态失败", exception);
        }
    }

    private Path commonProjectRoot(String moduleDirectory, String themeDirectory) {
        Path modules = Path.of(moduleDirectory).toAbsolutePath().normalize();
        Path themes = Path.of(themeDirectory).toAbsolutePath().normalize();
        Path ancestor = modules;
        while (ancestor != null) {
            if (Files.isRegularFile(
                    ancestor.resolve("pom.xml"),
                    LinkOption.NOFOLLOW_LINKS
            )) {
                return ancestor;
            }
            ancestor = ancestor.getParent();
        }
        Path cursor = modules;
        while (cursor != null && !filesEquals(cursor, themes.getParent())) {
            cursor = cursor.getParent();
        }
        if (cursor == null) {
            throw new IllegalStateException("无法确定 Module 与 themes 的公共仓库根目录");
        }
        return cursor;
    }

    private boolean filesEquals(Path left, Path right) {
        return left != null
                && right != null
                && left.toAbsolutePath().normalize()
                .equals(right.toAbsolutePath().normalize());
    }

    private String repositoryRelative(Path target) {
        Path absolute = target.toAbsolutePath().normalize();
        requireInside(repositoryRoot, absolute, "版本目标不在仓库内");
        return repositoryRoot.relativize(absolute).toString().replace('\\', '/');
    }

    private void requireInside(Path rootPath, Path candidate, String message) {
        if (candidate == null
                || !candidate.toAbsolutePath().normalize()
                .startsWith(rootPath.toAbsolutePath().normalize())) {
            throw new IllegalArgumentException(message);
        }
    }

    private String safeProposalPath(String value) {
        String path = value == null ? "" : value.trim().replace('\\', '/');
        if (path.isBlank()
                || path.startsWith("/")
                || path.contains(":")
                || path.contains("\u0000")) {
            throw invalidProposal("模型返回了非法文件路径");
        }
        for (String segment : path.split("/")) {
            if (segment.isBlank() || ".".equals(segment) || "..".equals(segment)) {
                throw invalidProposal("模型返回了未规范化的文件路径：" + path);
            }
        }
        return path;
    }

    private String normalizeProposalPath(String mode, Target target, String path) {
        if (!"motion".equals(mode) || !"framework".equals(target.motionTarget())) {
            return path;
        }
        Set<String> themeFiles = Set.of("motion.css", "tokens.css");
        for (String prefix : List.of(
                "themes/" + target.themeId() + "/",
                target.themeId() + "/"
        )) {
            if (path.startsWith(prefix) && themeFiles.contains(path.substring(prefix.length()))) {
                return path.substring(prefix.length());
            }
        }
        return path;
    }

    private void validateGeneratedModuleContent(String mode, String path, String content) {
        if (path.toLowerCase(Locale.ROOT).endsWith(".css") && CodegenCssVariables.usesSystemMotionPreference(content)) {
            throw invalidProposal("候选 CSS 不得使用系统动效偏好：" + path);
        }
        if (!"module".equals(mode) || !MODULE_CSS_PATH.equals(path)) {
            return;
        }
        for (String marker : MODULE_SHELL_LAYOUT_MARKERS) {
            if (content.contains(marker)) {
                throw invalidProposal(
                        "生成模块 CSS 不得依赖宿主侧栏或应用壳布局：" + marker
                );
            }
        }
    }

    private String boundedTitle(String value, String fallback) {
        String title = value == null || value.isBlank() ? fallback : value.trim();
        return title.length() <= 200 ? title : title.substring(0, 200);
    }

    private String trim(String value) {
        return value == null ? "" : value.trim();
    }

    private String tail(String value, int maximum) {
        return value.length() <= maximum ? value : value.substring(value.length() - maximum);
    }

    private String safeMessage(Throwable exception) {
        String message = exception.getMessage();
        return message == null || message.isBlank()
                ? "候选构建失败"
                : tail(message, 1800);
    }

    private boolean isWindows() {
        return System.getProperty("os.name", "")
                .toLowerCase(java.util.Locale.ROOT)
                .contains("win");
    }

    private static ApiException invalidRequest(String message) {
        return new ApiException(HttpStatus.BAD_REQUEST, "CODEGEN_INVALID_REQUEST", message);
    }

    static ApiException publicProposalFailure(ApiException exception) {
        if (!"CODEGEN_INVALID_PROPOSAL".equals(exception.code())) return exception;
        String detail = exception.getMessage();
        String message;
        if (detail.contains("重复文件路径")) {
            message = "提案包含重复文件路径";
        } else if (detail.contains("模块 ID")) {
            message = "候选模块 ID 无效、冲突或与所选目标不一致";
        } else if (detail.contains("非法文件路径") || detail.contains("未规范化的文件路径")
                || detail.contains("路径不在允许范围") || detail.contains("只允许修改")) {
            message = "提案包含非法路径或超出允许的修改范围";
        } else if (detail.contains("400 KiB") || detail.contains("900 KiB") || detail.contains("大小限制")) {
            message = "候选文件内容超过大小限制";
        } else if (detail.contains("必需文件") || detail.contains("执行器源码") || detail.contains("缺少契约")) {
            message = "候选缺少模块契约、入口或其他必需文件";
        } else if (detail.startsWith("候选模块契约")) {
            message = "候选模块契约未通过格式或内容校验";
        } else if (detail.startsWith("候选模块 UI")) {
            message = "候选模块 UI 清单或脚本未通过校验";
        } else if (detail.contains("宿主侧栏") || detail.contains("CSS 变量")) {
            message = "候选样式使用了禁止的宿主布局或未定义的变量";
        } else if (detail.contains("文件类型")) {
            message = "提案包含不支持的文件类型";
        } else {
            message = "候选提案的结构或内容未通过校验";
        }
        return new ApiException(exception.status(), exception.code(), message,
                exception.details().get("candidateDiagnostic") instanceof CandidateDiagnostic d
                        ? Map.of("candidateDiagnostic", d) : Map.of());
    }

    private ApiException invalidProposal(String message) {
        return new ApiException(HttpStatus.BAD_GATEWAY, "CODEGEN_INVALID_PROPOSAL", message);
    }

    /** Stop preview hosts and worker threads owned by this service. */
    @PreDestroy
    public void shutdown() {
        synchronized (generationTasks) {
            for (GenerationTask task : generationTasks.values()) {
                if (task.view().status() == GenerationStatus.RUNNING) {
                    LOGGER.info("codegen_task diagnosticId={} outcome=interrupted source=host_shutdown stage={}",
                            task.diagnosticId(), task.view().stage());
                }
            }
            workers.shutdownNow();
        }
        previewService.stopAll();
    }

    private record Target(
            String moduleId,
            String motionTarget,
            String themeId,
            Path sourceRoot
    ) {
    }

    record ParentCoordinates(String groupId, String artifactId, String version) {
    }

    /** Generate request assembled by the module UI. */
    public record GenerateRequest(
            String mode,
            String prompt,
            String targetModuleId,
            String motionTarget,
            String themeId,
            List<Map<String, Object>> moduleCatalog,
            List<Map<String, Object>> motionScopes,
            List<Map<String, Object>> motionNodes,
            List<Map<String, Object>> motionAnnotations,
            String model,
            String reasoningEffort,
            List<Attachment> attachments,
            boolean attachmentsConfirmed,
            Long modelSettingsVersion,
            boolean interactivePreview,
            String sourceSessionId,
            String modelSource,
            Integer repairAttempts
    ) {
        public GenerateRequest(String mode, String prompt, String targetModuleId, String motionTarget,
                               String themeId, List<Map<String, Object>> moduleCatalog,
                               List<Map<String, Object>> motionScopes, List<Map<String, Object>> motionNodes,
                               List<Map<String, Object>> motionAnnotations, String model, String reasoningEffort,
                               List<Attachment> attachments, boolean attachmentsConfirmed, Long modelSettingsVersion,
                               boolean interactivePreview, String sourceSessionId, String modelSource) {
            this(mode, prompt, targetModuleId, motionTarget, themeId, moduleCatalog, motionScopes,
                    motionNodes, motionAnnotations, model, reasoningEffort, attachments, attachmentsConfirmed,
                    modelSettingsVersion, interactivePreview, sourceSessionId, modelSource, null);
        }

        public GenerateRequest(String mode, String prompt, String targetModuleId, String motionTarget,
                               String themeId, List<Map<String, Object>> moduleCatalog,
                               List<Map<String, Object>> motionScopes, List<Map<String, Object>> motionNodes,
                               List<Map<String, Object>> motionAnnotations, String model, String reasoningEffort,
                               List<Attachment> attachments, boolean attachmentsConfirmed, Long modelSettingsVersion,
                               boolean interactivePreview, String sourceSessionId) {
            this(mode, prompt, targetModuleId, motionTarget, themeId, moduleCatalog, motionScopes,
                    motionNodes, motionAnnotations, model, reasoningEffort, attachments, attachmentsConfirmed,
                    modelSettingsVersion, interactivePreview, sourceSessionId, null);
        }

        public GenerateRequest(String mode, String prompt, String targetModuleId, String motionTarget,
                               String themeId, List<Map<String, Object>> moduleCatalog,
                               List<Map<String, Object>> motionScopes, List<Map<String, Object>> motionNodes,
                               List<Map<String, Object>> motionAnnotations, String model, String reasoningEffort,
                               List<Attachment> attachments, boolean attachmentsConfirmed, Long modelSettingsVersion,
                               boolean interactivePreview) {
            this(mode, prompt, targetModuleId, motionTarget, themeId, moduleCatalog, motionScopes,
                    motionNodes, motionAnnotations, model, reasoningEffort, attachments, attachmentsConfirmed,
                    modelSettingsVersion, interactivePreview, null);
        }

        public GenerateRequest(String mode, String prompt, String targetModuleId, String motionTarget,
                               String themeId, List<Map<String, Object>> moduleCatalog,
                               List<Map<String, Object>> motionScopes, List<Map<String, Object>> motionNodes,
                               List<Map<String, Object>> motionAnnotations) {
            this(mode, prompt, targetModuleId, motionTarget, themeId, moduleCatalog, motionScopes,
                    motionNodes, motionAnnotations, null, null, List.of(), false, null, false);
        }

        public GenerateRequest(String mode, String prompt, String targetModuleId, String motionTarget,
                               String themeId, List<Map<String, Object>> moduleCatalog,
                               List<Map<String, Object>> motionScopes, List<Map<String, Object>> motionNodes,
                               List<Map<String, Object>> motionAnnotations, String model, String reasoningEffort,
                               List<Attachment> attachments, boolean attachmentsConfirmed, Long modelSettingsVersion) {
            this(mode, prompt, targetModuleId, motionTarget, themeId, moduleCatalog, motionScopes,
                    motionNodes, motionAnnotations, model, reasoningEffort, attachments, attachmentsConfirmed,
                    modelSettingsVersion, false);
        }

        public GenerateRequest {
            if (repairAttempts != null && (repairAttempts < 0 || repairAttempts > 3)) {
                throw new ApiException(HttpStatus.BAD_REQUEST, "CODEGEN_INVALID_REQUEST", "自动修复次数必须为 0 至 3");
            }
            attachments = attachments == null ? List.of() : java.util.Collections.unmodifiableList(new ArrayList<>(attachments));
            moduleCatalog = moduleCatalog == null ? List.of() : List.copyOf(moduleCatalog);
            motionScopes = motionScopes == null ? List.of() : List.copyOf(motionScopes);
            motionNodes = motionNodes == null ? List.of() : List.copyOf(motionNodes);
            motionAnnotations = motionAnnotations == null
                    ? List.of()
                    : List.copyOf(motionAnnotations);
        }
    }

    public record Attachment(String name, String content) {}

    /** Persisted generation session. */
    public record CodegenSession(
            int schemaVersion,
            String sessionId,
            String mode,
            String motionTarget,
            String themeId,
            String targetModuleId,
            String moduleId,
            String prompt,
            String summary,
            String status,
            List<CodegenStep> steps,
            Map<String, Object> interfaces,
            String formalSourceHash,
            BuildState build,
            PreviewState preview,
            String applyVersionId,
            String reuseNote,
            String createdAt,
            String updatedAt,
            Integer candidateNumber
    ) {
        public CodegenSession {
            steps = List.copyOf(steps == null ? List.of() : steps);
            interfaces = Map.copyOf(interfaces == null ? Map.of() : interfaces);
        }

        private CodegenSession withCandidateNumber(int number) {
            return new CodegenSession(schemaVersion, sessionId, mode, motionTarget, themeId, targetModuleId, moduleId,
                    prompt, summary, status, steps, interfaces, formalSourceHash, build, preview, applyVersionId,
                    reuseNote, createdAt, updatedAt, number);
        }

        private CodegenSession withSteps(List<CodegenStep> nextSteps, Map<String, Object> nextInterfaces) {
            return new CodegenSession(schemaVersion, sessionId, mode, motionTarget, themeId, targetModuleId, moduleId,
                    prompt, summary, status, nextSteps, nextInterfaces, formalSourceHash, build, preview, applyVersionId,
                    reuseNote, createdAt, Instant.now().toString(), candidateNumber);
        }

        private CodegenSession withBuild(BuildState nextBuild, String timestamp) {
            return new CodegenSession(
                    schemaVersion,
                    sessionId,
                    mode,
                    motionTarget,
                    themeId,
                    targetModuleId,
                    moduleId,
                    prompt,
                    summary,
                    status,
                    steps,
                    interfaces,
                    formalSourceHash,
                    nextBuild,
                    preview,
                    applyVersionId,
                    reuseNote,
                    createdAt,
                    timestamp,
                    candidateNumber
            );
        }

        private CodegenSession withPreview(PreviewState nextPreview) {
            return new CodegenSession(
                    schemaVersion,
                    sessionId,
                    mode,
                    motionTarget,
                    themeId,
                    targetModuleId,
                    moduleId,
                    prompt,
                    summary,
                    status,
                    steps,
                    interfaces,
                    formalSourceHash,
                    build,
                    nextPreview,
                    applyVersionId,
                    reuseNote,
                    createdAt,
                    Instant.now().toString(),
                    candidateNumber
            );
        }

        private CodegenSession withApplied(
                String nextStatus,
                String versionId,
                String timestamp
        ) {
            return new CodegenSession(
                    schemaVersion,
                    sessionId,
                    mode,
                    motionTarget,
                    themeId,
                    targetModuleId,
                    moduleId,
                    prompt,
                    summary,
                    nextStatus,
                    steps,
                    interfaces,
                    formalSourceHash,
                    build,
                    new PreviewState("STOPPED", "", ""),
                    versionId,
                    reuseNote,
                    createdAt,
                    timestamp,
                    candidateNumber
            );
        }

        private CodegenSession withRollback(
                List<CodegenStep> nextSteps,
                String nextStatus,
                String buildStatus,
                String timestamp
        ) {
            String buildMessage = switch (nextStatus) {
                case "ROLLED_BACK" -> "所有步骤已回滚。";
                case "PARTIALLY_ROLLED_BACK" -> "已回滚选中步骤及后续步骤，重启后加载更新后的版本。";
                default -> "部分步骤已回滚，等待重建剩余候选。";
            };
            return new CodegenSession(
                    schemaVersion,
                    sessionId,
                    mode,
                    motionTarget,
                    themeId,
                    targetModuleId,
                    moduleId,
                    prompt,
                    summary,
                    nextStatus,
                    List.copyOf(nextSteps),
                    interfaces,
                    formalSourceHash,
                    new BuildState(
                            buildStatus,
                            buildMessage,
                            "",
                            "",
                            ""
                    ),
                    new PreviewState("STOPPED", "", ""),
                    applyVersionId,
                    reuseNote,
                    createdAt,
                    timestamp,
                    candidateNumber
            );
        }
    }

    /** One generated file operation; later steps can be rolled back as a cascade. */
    public record CodegenStep(
            String stepId,
            int index,
            String title,
            String path,
            String status,
            boolean existedBefore,
            String beforeContent,
            String afterContent
    ) {
        private CodegenStep withStatus(String nextStatus) {
            return new CodegenStep(
                    stepId,
                    index,
                    title,
                    path,
                    nextStatus,
                    existedBefore,
                    beforeContent,
                    afterContent
            );
        }

        private CodegenStep withAfterContent(String nextAfterContent) {
            return new CodegenStep(
                    stepId,
                    index,
                    title,
                    path,
                    status,
                    existedBefore,
                    beforeContent,
                    nextAfterContent
            );
        }
    }

    /** Candidate build state. */
    public record BuildState(
            String status,
            String message,
            String jarPath,
            String startedAt,
            String finishedAt
    ) {
        public BuildState {
            status = status == null ? "PENDING" : status;
            message = message == null ? "" : message;
            jarPath = jarPath == null ? "" : jarPath;
            startedAt = startedAt == null ? "" : startedAt;
            finishedAt = finishedAt == null ? "" : finishedAt;
        }
    }

    /** Candidate mirror state. */
    public record PreviewState(String status, String url, String startedAt) {
        public PreviewState {
            status = status == null ? "STOPPED" : status;
            url = url == null ? "" : url;
            startedAt = startedAt == null ? "" : startedAt;
        }
    }

    /** Applied source version recognized by the framework ledger. */
    public record CodegenVersion(
            String versionId,
            String targetKey,
            String moduleId,
            String mode,
            String status,
            String sessionId,
            String sourceHash,
            String createdAt,
            String relativePath
    ) {
        private CodegenVersion withStatus(String nextStatus) {
            return new CodegenVersion(
                    versionId,
                    targetKey,
                    moduleId,
                    mode,
                    nextStatus,
                    sessionId,
                    sourceHash,
                    createdAt,
                    relativePath
            );
        }
    }

    /** Session list item without file bodies. */
    public record SessionSummary(
            String sessionId,
            String mode,
            String moduleId,
            String status,
            String buildStatus,
            String previewStatus,
            int stepCount,
            String createdAt,
            String updatedAt,
            Integer candidateNumber
    ) {
        private static SessionSummary from(CodegenSession session) {
            return new SessionSummary(
                    session.sessionId(),
                    session.mode(),
                    session.moduleId(),
                    session.status(),
                    session.build().status(),
                    session.preview().status(),
                    session.steps().size(),
                    session.createdAt(),
                    session.updatedAt(),
                    session.candidateNumber()
            );
        }
    }

    /** Safe step projection used by the module UI. */
    public record StepView(
            String stepId,
            int index,
            String title,
            String path,
            String status,
            boolean existedBefore,
            int bytes
    ) {
        private static StepView from(CodegenStep step) {
            return new StepView(
                    step.stepId(),
                    step.index(),
                    step.title(),
                    step.path(),
                    step.status(),
                    step.existedBefore(),
                    step.afterContent().getBytes(StandardCharsets.UTF_8).length
            );
        }
    }

    /** Full session view returned to the frontend. */
    public record SessionView(
            String sessionId,
            String mode,
            String motionTarget,
            String themeId,
            String moduleId,
            String summary,
            String status,
            String buildStatus,
            String buildMessage,
            String previewStatus,
            String previewUrl,
            String applyVersionId,
            List<StepView> steps,
            Map<String, Object> interfaces,
            List<CodegenVersion> versions,
            String createdAt,
            String updatedAt,
            Integer candidateNumber,
            String repairState,
            String buildId,
            boolean buildCancelling
    ) {
        public SessionView {
            steps = List.copyOf(steps == null ? List.of() : steps);
            interfaces = Map.copyOf(interfaces == null ? Map.of() : interfaces);
            versions = List.copyOf(versions == null ? List.of() : versions);
        }
    }

    /** Explicit diff content; only fetched for one selected step. */
    public record StepDiff(
            String stepId,
            String path,
            boolean existedBefore,
            String beforeContent,
            String afterContent,
            String status
    ) {
    }
}
