package com.orderly.host.ai;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.orderly.host.contract.ActionContract;
import com.orderly.host.contract.ContractCatalog;
import com.orderly.host.contract.ModuleContract;
import com.orderly.host.contract.QueryContract;
import com.orderly.host.modulecontrol.ModuleControlCoordinator;
import com.orderly.host.modulecontrol.ModuleControlService;
import com.orderly.host.system.SystemFeatureService;
import com.orderly.kernel.RiskLevel;
import org.junit.jupiter.api.Test;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class AiProductContextTest {
    @Test
    void reportsOnlyDisplayDataAndReflectsCurrentGovernance() throws Exception {
        var catalog = mock(ContractCatalog.class);
        var modules = mock(ModuleControlService.class);
        var features = mock(SystemFeatureService.class);
        var context = new AiProductContext(catalog, modules, features, new ModuleControlCoordinator());
        var writing = new ActionContract("sample.write", "写入笔记", "PRIVATE_DESCRIPTION",
                RiskLevel.WRITE, true, null, List.of(), null);
        var removed = new QueryContract("sample.read", "查找笔记", "PRIVATE_QUERY", List.of());
        var other = new QueryContract("sample.other", "D:\\private\\notes.md", "PRIVATE_PATH", List.of());
        var sample = new ModuleContract("sample", "样例模块", "PRIVATE_MODULE", 1, null,
                List.of(writing), List.of(removed, other), List.of());
        when(catalog.businessModules()).thenReturn(List.of(sample));
        when(features.aiChatEnabled()).thenReturn(true);
        when(features.aiPlansEnabled()).thenReturn(false);

        assertThat(context.capture("讲个笑话")).isNull();
        assertThat(context.capture("怎么打开电视？")).isNull();
        var initiallyDisabled = context.capture("归序能做什么？");
        assertThat(initiallyDisabled.modules().getFirst().interfaces()).allSatisfy(item ->
                assertThat(item.status()).isEqualTo(AiContracts.ProductInterfaceStatus.MODULE_DISABLED));

        when(modules.isEnabled("sample")).thenReturn(true);
        when(modules.isActionAiCallableEnabled("sample", "sample.write")).thenReturn(true);
        var restricted = context.capture("样例模块能写入笔记吗？");
        assertThat(restricted.modules().getFirst().interfaces()).contains(
                new AiContracts.ProductInterface("写入笔记", "ACTION", AiContracts.ProductInterfaceStatus.RISK_LIMIT),
                new AiContracts.ProductInterface("查找笔记", "QUERY", AiContracts.ProductInterfaceStatus.AI_DISABLED));
        assertThat(new ObjectMapper().writeValueAsString(restricted))
                .doesNotContain("PRIVATE_", "sample.write", "sample.read", "notes.md", "parameters");

        when(modules.isActionWithinAiRiskLimit("sample", RiskLevel.WRITE)).thenReturn(true);
        var updated = context.capture("归序能帮我创建笔记吗？");
        assertThat(updated.modules().getFirst().interfaces().getFirst().status())
                .isEqualTo(AiContracts.ProductInterfaceStatus.AVAILABLE);
        assertThat(restricted.modules().getFirst().interfaces().getFirst().status())
                .isEqualTo(AiContracts.ProductInterfaceStatus.RISK_LIMIT);
    }
}
