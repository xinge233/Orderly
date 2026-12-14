package com.orderly.host.runtime;

import com.orderly.host.api.ApiException;
import com.orderly.host.event.ExecutionJournal;
import com.orderly.host.execution.ActionExecutionCore;
import com.orderly.host.execution.AiActionService;
import com.orderly.host.execution.ExecutionRecord;
import com.orderly.host.modulecontrol.ModuleControlService;
import com.orderly.host.runtime.LocalRuleProgram.Binding;
import com.orderly.host.runtime.LocalRuleProgram.Poll;
import com.orderly.host.system.SystemFeatureService;
import com.orderly.kernel.LocalRuleSpec;
import com.orderly.kernel.ModuleInvocation;
import com.orderly.kernel.ModuleResult;
import com.orderly.kernel.RiskLevel;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;
import java.time.Instant;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.locks.ReentrantLock;

/** 单进程、默认关闭的观测服务。启动时不恢复启用态或待确认票据。服务端没有无人值守的确认入口。 */
@Service
public final class LocalRuleService {
    private static final String COLLECTION = "orderly_local_rules";
    private final WorkspaceRuntime runtime;
    private final ActionExecutionCore core;
    private final AiActionService actions;
    private final ModuleControlService modules;
    private final SystemFeatureService features;
    private final ExecutionJournal journal;
    private final List<LocalRuleProgram> programs;
    private final Set<String> active = ConcurrentHashMap.newKeySet();
    private final Map<String, Pending> pending = new ConcurrentHashMap<>();
    private final Map<String, ReentrantLock> locks = new ConcurrentHashMap<>();
    private final ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor(r -> {
        var thread = new Thread(r, "orderly-local-observer");
        thread.setDaemon(true);
        return thread;
    });

    public LocalRuleService(WorkspaceRuntime runtime, ActionExecutionCore core, AiActionService actions,
            ModuleControlService modules, SystemFeatureService features, ExecutionJournal journal,
            ObjectProvider<LocalRuleProgram> programs) {
        this.runtime = runtime;
        this.core = core;
        this.actions = actions;
        this.modules = modules;
        this.features = features;
        this.journal = journal;
        this.programs = programs.orderedStream().toList();
    }

    @PostConstruct
    void start() { worker.scheduleWithFixedDelay(this::tick, 12, 12, TimeUnit.SECONDS); }

    @PreDestroy
    void stop() { worker.shutdownNow(); active.clear(); pending.clear(); }

    record Pending(String id, Instant expiresAt, Poll poll) {}
    record Applying(Binding binding, Poll poll) {}
    private static final ThreadLocal<Applying> APPLYING = new ThreadLocal<>();

    static Applying applying(ModuleInvocation invocation) {
        var selected = APPLYING.get();
        if (selected == null) return null;
        var calls = selected.poll().calls();
        for (int i = 0; i < calls.size(); i++) {
            var call = calls.get(i);
            if (("a" + (i + 1)).equals(invocation.stepId()) && call.moduleId().equals(invocation.moduleId())
                    && call.actionId().equals(invocation.actionId()) && call.arguments().equals(invocation.arguments()))
                return selected;
        }
        throw conflict("确认步骤与当前规则不一致");
    }

    private ExecutionRecord apply(Binding binding, Poll poll) {
        if (APPLYING.get() != null) throw conflict("不支持嵌套规则");
        APPLYING.set(new Applying(binding, poll));
        try {
            return actions.executeAiPlan(poll.calls());
        } finally {
            APPLYING.remove();
        }
    }

    void tick() {
        for (String id : List.copyOf(active)) {
            var lock = locks.computeIfAbsent(id, ignored -> new ReentrantLock());
            if (!lock.tryLock()) continue;
            try {
                if (active.contains(id)) observe(find(null, id), false);
            } catch (RuntimeException failed) {
                // 即使元数据不可读取也要立即停止。没有成功复核的旧票据永不执行。
                active.remove(id);
                pending.remove(id);
            } finally {
                lock.unlock();
            }
        }
    }

    private Binding resolve(String id, ModuleInvocation call) {
        if (!features.aiPlansEnabled()) throw conflict("计划功能已关闭，请先在设置中开启");
        var owner = core.requireAiTarget(call.moduleId(), call.actionId());
        if (core.isControlAction(call.moduleId(), call.actionId()) || owner.risk() != RiskLevel.WRITE
                || !owner.action().confirmationRequired()) throw conflict("规则登记必须是需确认的写入");
        core.validateArguments(owner.action(), call.arguments());
        LocalRuleSpec spec = owner.module().localRuleSpec(call);
        if (spec == null) throw conflict("该接口未声明受支持的规则");
        for (var tool : spec.tools().values()) {
            var module = modules.requireEnabledBusinessModule(tool.moduleId());
            if (tool.query()) {
                if (module.queries().stream().noneMatch(q -> q.id().equals(tool.id()))
                        || !modules.isQueryAiCallableEnabled(tool.moduleId(), tool.id()))
                    throw conflict("关联查询不可用，已停止观测");
            } else {
                var target = core.requireAiTarget(tool.moduleId(), tool.id());
                if (target.risk() != RiskLevel.WRITE || !target.action().confirmationRequired()
                        || core.isControlAction(tool.moduleId(), tool.id()) || tool.id().equals(call.actionId())) {
                    throw conflict("规则仅允许逐次确认的非治理写入");
                }
            }
        }
        var result = new Binding(id, call, spec, runtime);
        program(result);
        return result;
    }

    private LocalRuleProgram program(Binding binding) {
        return programs.stream().filter(p -> p.kind().equals(binding.spec().kind())).findFirst()
                .orElseThrow(() -> conflict("没有受信任的规则程序"));
    }

    ModuleResult register(ModuleInvocation call) {
        String id = runtime.newId();
        var binding = resolve(id, call);
        var spec = binding.spec();
        program(binding).validate(binding);
        var row = new LinkedHashMap<String, Object>();
        row.put("id", id);
        row.put("owner", call.moduleId());
        row.put("action", call.actionId());
        row.put("createdBy", call.planId());
        row.put("stepId", call.stepId());
        row.put("args", call.arguments());
        row.put("kind", spec.kind());
        row.put("summary", spec.summary());
        row.put("identity", spec.identity());
        row.put("state", Map.of());
        synchronized (this) {
            var existing = rows().stream().filter(r -> !"REVOKED".equals(r.get("status"))).toList();
            if (existing.size() >= 24) throw conflict("本机最多登记 24 条规则");
            if (existing.stream().anyMatch(r -> call.moduleId().equals(r.get("owner"))
                    && spec.kind().equals(r.get("kind")) && spec.identity().equals(r.get("identity"))))
                throw conflict("已有相同范围的规则，请管理原规则");
            persist(row, "DISABLED", "已登记，仍关闭；启用后每次写入均须确认");
        }
        return new ModuleResult("已登记为关闭状态，请在规则面板核对并启用",
                Map.of("ruleId", id, "enabled", false, "summary", spec.summary()));
    }

    void rollback(ModuleInvocation call, String id) {
        var lock = locks.computeIfAbsent(id, ignored -> new ReentrantLock());
        if (!lock.tryLock()) throw conflict("规则正在处理，请稍后撤销");
        try {
            var row = find(call.moduleId(), id);
            if (!call.planId().equals(row.get("createdBy")) || !call.stepId().equals(row.get("stepId"))
                    || !call.actionId().equals(row.get("action"))) throw conflict("不是本次登记的规则");
            if (!"REVOKED".equals(row.get("status"))) deactivate(row, true);
        } finally { lock.unlock(); }
    }

    private void deactivate(Map<String, Object> row, boolean revoke) {
        String id = value(row, "id");
        active.remove(id);
        pending.remove(id);
        if (revoke) {
            row.put("state", Map.of());
            row.put("args", Map.of());
            row.remove("identity");
        }
        persist(row, revoke ? "REVOKED" : "PAUSED", revoke
                ? "已撤销规则。此前已确认的业务结果仍保留，可在执行历史单独撤销" : "暂停并作废待确认计划");
    }

    public Map<String, Object> list(String owner) {
        var result = new ArrayList<Map<String, Object>>();
        for (var saved : rows()) {
            if (!owner.equals(saved.get("owner")) || "REVOKED".equals(saved.get("status"))) continue;
            String id = value(saved, "id");
            var row = new LinkedHashMap<String, Object>();
            for (var key : List.of("id", "kind", "summary", "status", "updatedAt", "note", "executionId", "audit"))
                if (saved.containsKey(key)) row.put(key, saved.get(key));
            // 展示时从当前授权解析昵称，不接受模型提供的根名；保留短编号区分重名。
            // 已保存的授权 ID、规则定义和确认票据始终按原值核验。
            var args = map(saved.get("args"));
            String root = value(args, "rootId");
            String caption = "";
            if (!root.isBlank()) {
                caption = "「" + runtime.ruleRootLabel(root) + "」〔" + root.substring(0, Math.min(8, root.length())) + "〕";
                String summary = value(saved, "summary");
                int index = summary.indexOf(root + " / ");
                row.put("summary", index >= 0 && index == summary.lastIndexOf(root + " / ")
                        ? summary.substring(0, index) + caption + summary.substring(index + root.length())
                        : "授权目录" + caption + "。" + summary);
            }
            row.put("enabled", active.contains(id));
            if (!active.contains(id) && Set.of("PENDING", "WATCHING", "EXECUTING").contains(saved.get("status"))) {
                row.put("status", "PAUSED");
                row.put("note", "未恢复后台观测，请复核执行历史后手动启用");
            }
            Pending plan = pending.get(id);
            if (active.contains(id) && plan != null && Instant.now().isBefore(plan.expiresAt())) {
                row.put("plan", Map.of("id", plan.id(), "expiresAt", plan.expiresAt().toString(),
                        "summary", (caption.isEmpty() ? "" : "授权目录" + caption + "。") + plan.poll().summary(),
                        "steps", plan.poll().calls()));
            }
            result.add(row);
        }
        return Map.of("items", result, "count", result.size());
    }

    public Map<String, Object> change(String owner, String id, String operation, String planId) {
        var row = find(owner, id);
        var lock = locks.computeIfAbsent(id, ignored -> new ReentrantLock());
        if (!lock.tryLock()) throw conflict("该规则正在处理，请稍后重试");
        try {
            row = find(owner, id);
            if ("REVOKED".equals(row.get("status"))) throw conflict("规则已撤销");
            if ("revoke".equals(operation) || "pause".equals(operation)) {
                deactivate(row, "revoke".equals(operation));
                return list(owner);
            }
            if ("enable".equals(operation)) {
                if (active.contains(id)) throw conflict("规则已开启");
                Binding binding = binding(row);
                row.put("state", program(binding).enable(binding, map(row.get("state"))));
                persist(row, "WATCHING", "已启用，仅本进程观测；业务写入前逐次确认");
                active.add(id);
                observe(row, false);
                return list(owner);
            }
            if (!active.contains(id)) throw conflict("规则未启用或已暂停");
            if ("check".equals(operation)) {
                observe(row, false);
                return list(owner);
            }
            if (!"confirm".equals(operation) && !"skip".equals(operation)) throw conflict("不支持的操作");
            var previous = pending.get(id);
            if (previous == null || !previous.id().equals(planId) || !Instant.now().isBefore(previous.expiresAt()))
                throw conflict("待确认计划已变化、失效或已处理");
            var current = observe(row, true);
            if (current == null || current != previous) throw conflict("来源或目标已变化，请核对最新计划");
            pending.remove(id);
            if ("skip".equals(operation)) {
                row.put("state", previous.poll().next());
                persist(row, "WATCHING", "已忽略本次变更，未执行写入");
                return list(owner);
            }
            Binding binding = binding(row);
            var program = program(binding);
            persist(row, "EXECUTING", "已人工确认，开始执行");
            ExecutionRecord record;
            try {
                record = program.confirm(binding, previous.poll(),
                        () -> apply(binding, previous.poll()));
                row.put("executionId", record.executionId());
                if ("COMPLETED".equals(record.status())) {
                    row.put("state", program.completed(binding, previous.poll(), record));
                    persist(row, "WATCHING", "本次已执行；可在历史中单独撤销");
                } else block(row, "执行未完成：" + record.status() + "。请检查回滚与历史再启用");
            } catch (RuntimeException failure) {
                block(row, "执行或回读异常，已暂停。请先核对执行历史和目标，禁止自动重试");
                throw conflict("规则未能完整执行，请检查历史记录");
            }
            return Map.of("execution", record, "rules", list(owner));
        } finally { lock.unlock(); }
    }

    private Pending observe(Map<String, Object> row, boolean confirming) {
        String id = value(row, "id");
        try {
            Binding binding = binding(row);
            Poll poll = program(binding).inspect(binding, map(row.get("state")));
            boolean changed = !poll.state().equals(row.get("state"));
            row.put("state", poll.state());
            if (poll.calls().isEmpty()) {
                if (pending.remove(id) != null || changed || !"WATCHING".equals(row.get("status")))
                    persist(row, "WATCHING", "没有待处理变更");
                return null;
            }
            for (var call : poll.calls()) {
                if (binding.spec().tools().values().stream().noneMatch(t -> !t.query()
                        && t.moduleId().equals(call.moduleId()) && t.id().equals(call.actionId())))
                    throw conflict("待确认动作未在模板中声明");
            }
            actions.preview(poll.calls());
            Pending old = pending.get(id);
            if (old != null && Instant.now().isBefore(old.expiresAt()) && old.poll().equals(poll)) return old;
            var next = new Pending(runtime.newId(), Instant.now().plusSeconds(300), poll);
            pending.put(id, next);
            persist(row, "PENDING", "已生成计划，等待核对并确认；五分钟内有效");
            return next;
        } catch (RuntimeException error) {
            block(row, error instanceof RuleConflict ? error.getMessage() : "授权失效、接口受限或来源无法核实，请检查范围");
            if (confirming) throw conflict("当前计划不再有效，未执行写入");
            return null;
        }
    }

    private void block(Map<String, Object> row, String reason) {
        active.remove(value(row, "id"));
        pending.remove(value(row, "id"));
        persist(row, "BLOCKED", reason);
    }

    private Binding binding(Map<String, Object> row) {
        var call = new ModuleInvocation(value(row, "owner"), value(row, "action"),
                value(row, "createdBy"), value(row, "stepId"), map(row.get("args")));
        var bound = resolve(value(row, "id"), call);
        if (!bound.spec().kind().equals(row.get("kind")) || !bound.spec().identity().equals(row.get("identity"))
                || !bound.spec().summary().equals(row.get("summary"))) throw conflict("规则范围或定义已变更，请重新登记");
        return bound;
    }

    private List<Map<String, Object>> rows() { return runtime.readItems(COLLECTION); }

    private Map<String, Object> find(String owner, String id) {
        var row = rows().stream().filter(r -> id.equals(r.get("id")) && (owner == null || owner.equals(r.get("owner"))))
                .findFirst().orElseThrow(() -> conflict("未找到规则"));
        return new LinkedHashMap<>(row);
    }

    private synchronized void persist(Map<String, Object> row, String status, String note) {
        String id = value(row, "id");
        String at = Instant.now().toString();
        row.put("status", status);
        row.put("note", note);
        row.put("updatedAt", at);
        var audit = new ArrayList<Object>();
        if (row.get("audit") instanceof List<?> list) audit.addAll(list);
        audit.add(Map.of("at", at, "status", status, "note", note));
        if (audit.size() > 24) audit.removeFirst();
        row.put("audit", audit);
        var rows = new ArrayList<>(rows());
        rows.removeIf(saved -> id.equals(saved.get("id")));
        rows.add(Map.copyOf(row));
        runtime.writeItems(COLLECTION, rows);
        journal.append("LOCAL_RULE", id, null, value(row, "owner"), value(row, "action"), status, note);
    }

    static final class RuleConflict extends IllegalArgumentException {
        RuleConflict(String message) { super(message); }
    }

    static ApiException conflict(String message) {
        return new ApiException(HttpStatus.CONFLICT, "LOCAL_RULE_CONFLICT", message);
    }

    @SuppressWarnings("unchecked")
    static Map<String, Object> map(Object value) {
        return value instanceof Map<?, ?> m ? (Map<String, Object>) m : Map.of();
    }

    static String value(Map<String, Object> row, String key) { return Objects.toString(row.get(key), ""); }
}
