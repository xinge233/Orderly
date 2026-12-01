package com.orderly.host.ai;

import org.junit.jupiter.api.Test;

import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class QuickLinkCatalogTest {
    @Test
    void onlyReturnsCurrentCatalogEntriesWithHostLabels() {
        var catalog = mock(com.orderly.host.contract.ContractCatalog.class);
        var modules = mock(com.orderly.host.modulecontrol.ModuleControlService.class);
        when(catalog.businessModules()).thenReturn(List.of());
        var links = new QuickLinkCatalog(catalog, modules);

        List<AiContracts.QuickLink> proposed = java.util.Arrays.asList(
                new AiContracts.QuickLink("memory:short", "模型标签", "MEMORY"),
                new AiContracts.QuickLink("https://example.com", "外部地址", "PAGE"),
                new AiContracts.QuickLink("memory:short", "重复", "MEMORY")
        );
        assertThat(links.accept(proposed))
                .containsExactly(new AiContracts.QuickLink("memory:short", "查看短期记忆", "MEMORY"));
    }
}
