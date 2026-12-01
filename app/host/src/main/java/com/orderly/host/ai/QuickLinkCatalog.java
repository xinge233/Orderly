package com.orderly.host.ai;

import com.orderly.host.contract.ContractCatalog;
import com.orderly.host.modulecontrol.ModuleControlService;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;

/** 为聊天生成并复核宿主可见的页面、设置和业务模块快捷入口。 */
@Service
public class QuickLinkCatalog {
    private static final int MAX_MODULES = 20;
    private static final List<AiContracts.QuickLink> FIXED = fixedLinks();

    private final ContractCatalog catalog;
    private final ModuleControlService modules;

    public QuickLinkCatalog(ContractCatalog catalog, ModuleControlService modules) {
        this.catalog = catalog;
        this.modules = modules;
    }

    public List<AiContracts.QuickLink> current() {
        var result = new ArrayList<AiContracts.QuickLink>(FIXED);
        catalog.businessModules().stream()
                .filter(module -> modules.isEnabled(module.moduleId()))
                .limit(MAX_MODULES)
                .forEach(module -> result.add(new AiContracts.QuickLink(
                        "module:" + module.moduleId(),
                        module.title(),
                        "MODULE"
                )));
        return List.copyOf(result);
    }

    public List<AiContracts.QuickLink> accept(List<AiContracts.QuickLink> proposed) {
        if (proposed == null || proposed.isEmpty()) return List.of();
        var allowed = new LinkedHashMap<String, AiContracts.QuickLink>();
        current().forEach(link -> allowed.put(link.id(), link));
        var ids = new java.util.LinkedHashSet<String>();
        var selectedIds = new ArrayList<String>();
        for (AiContracts.QuickLink link : proposed) {
            if (link == null || link.id() == null || !ids.add(link.id())) continue;
            if (allowed.containsKey(link.id())) selectedIds.add(link.id());
            if (selectedIds.size() == 3) break;
        }
        return selectedIds.stream().map(allowed::get).toList();
    }

    private static List<AiContracts.QuickLink> fixedLinks() {
        return List.of(
                new AiContracts.QuickLink("overview", "打开总览", "PAGE"),
                new AiContracts.QuickLink("history", "打开历史记录", "PAGE"),
                new AiContracts.QuickLink("settings:ai", "打开 AI 接入设置", "SETTINGS"),
                new AiContracts.QuickLink("settings:ai-memory", "打开 AI 记忆", "SETTINGS"),
                new AiContracts.QuickLink("memory:temporary", "查看暂时记忆", "MEMORY"),
                new AiContracts.QuickLink("memory:short", "查看短期记忆", "MEMORY"),
                new AiContracts.QuickLink("memory:long", "查看长期记忆", "MEMORY"),
                new AiContracts.QuickLink("memory:permanent", "查看永久记忆", "MEMORY"),
                new AiContracts.QuickLink("memory:candidate", "查看记忆候选", "MEMORY"),
                new AiContracts.QuickLink("memory:system", "查看系统记忆", "MEMORY")
        );
    }
}
