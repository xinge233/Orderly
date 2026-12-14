package com.orderly.host.runtime;

import com.orderly.host.contract.ContractCatalog;
import com.orderly.host.execution.ActionExecutionCore;
import com.orderly.host.execution.AiActionService.ActionCall;
import com.orderly.host.modulecontrol.ModuleControlService;
import com.orderly.kernel.ModuleInvocation;
import com.orderly.kernel.OriginalTransfer;
import com.orderly.kernel.RiskLevel;
import org.springframework.stereotype.Service;

import java.time.Duration;
import java.time.Instant;
import java.util.HashMap;
import java.util.List;
import java.util.UUID;
import java.util.function.Supplier;

/** 只签发已注册的模块动作。AI 与手动入口共享授权、身份检查和一次性执行范围。 */
@Service
public final class OriginalTransfers {
    private static final Duration LIFETIME = Duration.ofMinutes(5);
    private final WorkspaceRuntime runtime;
    private final ActionExecutionCore core;
    private final ModuleControlService modules;
    private final ContractCatalog catalog;

    public OriginalTransfers(WorkspaceRuntime runtime, ActionExecutionCore core, ModuleControlService modules,
                             ContractCatalog catalog) {
        this.runtime = runtime;
        this.core = core;
        this.modules = modules;
        this.catalog = catalog;
    }

    public OriginalReview review(String planId, List<ActionCall> calls, String localOwner) {
        var tickets = new HashMap<String, OriginalReview.Ticket>();
        for (int i = 0; i < calls.size(); i++) {
            ActionCall call = calls.get(i);
            var request = new ModuleInvocation(call.moduleId(), call.actionId(), planId, "a" + (i + 1), call.arguments());
            OriginalTransfer spec = descriptor(request, localOwner);
            if (spec == null) continue;
            if (tickets.size() >= 8) throw new IllegalArgumentException("单个计划最多传递 8 份原件");
            tickets.put(request.stepId(), OriginalReview.inspect(runtime, request, spec));
        }
        return tickets.isEmpty() ? null : new OriginalReview(planId, Instant.now().plus(LIFETIME), tickets);
    }

    public boolean needsReview(List<ActionCall> calls) {
        for (ActionCall call : calls) {
            var request = new ModuleInvocation(call.moduleId(), call.actionId(), UUID.randomUUID().toString(),
                    "a1", call.arguments());
            if (descriptor(request, null) != null) return true;
        }
        return false;
    }

    private OriginalTransfer descriptor(ModuleInvocation request, String localOwner) {
        boolean ai = localOwner == null;
        var target = ai ? core.requireAiTarget(request.moduleId(), request.actionId())
                : core.requirePlanTarget(request.moduleId(), request.actionId());
        if (core.isControlAction(request.moduleId(), request.actionId())) return null;
        OriginalTransfer spec = target.module().reviewOriginal(request, runtime.bindModule(request.moduleId()));
        if (spec == null) return null;
        if (target.risk() != RiskLevel.WRITE || !target.action().confirmationRequired()) {
            throw new IllegalArgumentException("原件传递必须声明写入风险和确认");
        }
        core.validateArguments(target.action(), request.arguments());
        String peer = spec.peerModule();
        var peerModule = modules.requireEnabledBusinessModule(peer);
        boolean declared = spec.exporting()
                ? peerModule.actions().stream().anyMatch(a -> a.id().equals(spec.peerInterface()) && a.risk() == RiskLevel.WRITE)
                : peerModule.queries().stream().anyMatch(q -> q.id().equals(spec.peerInterface()));
        if (!declared) throw new IllegalArgumentException("原件传递所需协作接口未开放");
        if (ai) {
            if (spec.exporting()) core.requireAiTarget(peer, spec.peerInterface());
            else if (!modules.isQueryAiCallableEnabled(peer, spec.peerInterface())) {
                throw new IllegalArgumentException("来源查询已关闭 AI 调用");
            }
        } else if (!(spec.exporting() ? request.moduleId() : peer).equals(localOwner)) {
            throw new IllegalArgumentException("原件传递必须从所属模块发起");
        }
        return spec;
    }

    public <T> T confirm(OriginalReview review, String planId, String localOwner, Supplier<T> operation) {
        return review.confirmed(planId, Instant.now(), ticket -> {
            var spec = descriptor(ticket.request(), localOwner);
            if (!ticket.spec().equals(spec) || !ticket.equals(OriginalReview.inspect(runtime, ticket.request(), spec))) {
                throw new IllegalArgumentException("预览后的原件、授权或目标已变化，请重新预览");
            }
        }, operation);
    }

    public ActionCall localCall(String actionId, java.util.Map<String, Object> args) {
        return new ActionCall(catalog.moduleIdForAction(actionId), actionId, args);
    }
}
