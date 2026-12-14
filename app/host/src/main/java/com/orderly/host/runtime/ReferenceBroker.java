package com.orderly.host.runtime;

import com.orderly.host.contract.ContractCatalog;
import com.orderly.host.modulecontrol.ModuleControlService;
import com.orderly.kernel.ResourceReference;
import java.util.Optional;
import org.springframework.stereotype.Component;

/** 受宿主治理的单层引用代理。模块间不直接调用，也不得借另一个模块绕开被停用的查询。 */
@Component
final class ReferenceBroker {
    private final ModuleControlService controls;
    private final ContractCatalog catalog;
    private final ThreadLocal<Boolean> resolving = new ThreadLocal<>();

    ReferenceBroker(ModuleControlService controls, ContractCatalog catalog) {
        this.controls = controls;
        this.catalog = catalog;
    }

    Optional<ResourceReference> resolve(WorkspaceRuntime runtime, String owner, String peer, String query, String id) {
        if (owner == null || peer == null || owner.equals(peer) || id == null
                || !id.matches("[A-Za-z0-9_-]{1,128}") || resolving.get() != null) return Optional.empty();
        resolving.set(true);
        try {
            return controls.withEnabledBusinessModule(owner, ignored ->
                    controls.withEnabledBusinessModule(peer, target -> {
                        if (!catalog.requireExecutor(owner).acceptsReference(peer, query)
                                || target.queries().stream().noneMatch(q -> q.id().equals(query))
                                || !controls.isQueryAiCallableEnabled(peer, query)) return Optional.empty();
                        return catalog.requireExecutor(peer).describeReference(query, id, runtime.bindModule(peer))
                                .filter(item -> id.equals(item.id()));
                    }));
        } catch (RuntimeException unavailable) {
            return Optional.empty();
        } finally {
            resolving.remove();
        }
    }
}
