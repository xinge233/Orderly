package com.orderly.host.ai;

import com.orderly.host.contract.ActionContract;
import com.orderly.host.contract.ContractCatalog;
import com.orderly.host.contract.ModuleContract;
import com.orderly.host.modulecontrol.ModuleControlCoordinator;
import com.orderly.host.modulecontrol.ModuleControlService;
import com.orderly.host.system.SystemFeatureService;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.function.Supplier;
import java.util.regex.Pattern;

/** 从现有治理状态生成供模型解释的有界只读快照。 */
@Service
public class AiProductContext {
    private static final int MAX_MODULES = 20;
    private static final int MAX_INTERFACES = 18;
    private static final int MAX_TOTAL_INTERFACES = 100;
    private static final int MAX_TITLE = 64;
    private static final Pattern PRODUCT_QUESTION = Pattern.compile(
            "归序|orderly|模[块组]|系统功能|设置入口|(?:文件|写入|删除)权限|"
                    + "api\\s*key|"
                    + "(?:ai|人工智能).{0,16}(?:可用|权限|能否|不能|能做|能不能|计划|记忆|接入)",
            Pattern.CASE_INSENSITIVE
    );
    private static final Pattern HELP_QUESTION = Pattern.compile("为什么|怎么|如何|能否|能不能|可以|支持|入口|权限|开关|不可用");
    private static final Pattern SENSITIVE_TITLE = Pattern.compile("(?i)https?:|[\\\\/:]|[a-z0-9_-]{24,}");

    private final ContractCatalog catalog;
    private final ModuleControlService modules;
    private final SystemFeatureService features;
    private final ModuleControlCoordinator coordinator;

    public AiProductContext(ContractCatalog catalog, ModuleControlService modules, SystemFeatureService features,
                            ModuleControlCoordinator coordinator) {
        this.catalog = catalog;
        this.modules = modules;
        this.features = features;
        this.coordinator = coordinator;
    }

    public <T> T readCurrent(Supplier<T> operation) {
        return coordinator.read(operation);
    }

    public AiContracts.ProductContext capture(String request) {
        return readCurrent(() -> collect(request));
    }

    private AiContracts.ProductContext collect(String request) {
        if (request == null || request.isBlank()) return null;
        var catalogModules = catalog.businessModules();
        var lower = request.toLowerCase(Locale.ROOT);
        if (!PRODUCT_QUESTION.matcher(lower).find() && !(HELP_QUESTION.matcher(lower).find()
                && catalogModules.stream().anyMatch(module -> mentions(lower, module.title())))) {
            return null;
        }

        var rows = new ArrayList<AiContracts.ProductModule>();
        boolean complete = catalogModules.size() <= MAX_MODULES;
        var ordered = catalogModules.stream().sorted(
                Comparator.comparing((ModuleContract module) -> !mentions(lower, module.title()))
                        .thenComparingInt(ModuleContract::order)
                        .thenComparing(ModuleContract::moduleId)).limit(MAX_MODULES).toList();
        int remaining = MAX_TOTAL_INTERFACES;
        for (ModuleContract module : ordered) {
            String moduleId = module.moduleId();
            boolean enabled = modules.isEnabled(moduleId);
            var interfaces = new ArrayList<AiContracts.ProductInterface>();
            module.actions().forEach(action -> interfaces.add(new AiContracts.ProductInterface(
                    title(action.title(), "动作"), "ACTION",
                    actionStatus(moduleId, action, enabled)
            )));
            module.queries().forEach(query -> interfaces.add(new AiContracts.ProductInterface(
                    title(query.title(), "查询"), "QUERY", !enabled
                    ? AiContracts.ProductInterfaceStatus.MODULE_DISABLED
                    : modules.isQueryAiCallableEnabled(moduleId, query.id())
                    ? AiContracts.ProductInterfaceStatus.AVAILABLE : AiContracts.ProductInterfaceStatus.AI_DISABLED
            )));
            int limit = Math.min(MAX_INTERFACES, remaining);
            complete &= interfaces.size() <= limit;
            var relevant = interfaces.stream().sorted(Comparator.comparing(
                    (AiContracts.ProductInterface item) -> !mentions(lower, item.title())))
                    .limit(limit).toList();
            remaining -= relevant.size();
            rows.add(new AiContracts.ProductModule(title(module.title(), "本地业务模块"), enabled, relevant));
        }
        return new AiContracts.ProductContext(features.aiChatEnabled(), features.aiPlansEnabled(), complete, rows);
    }

    private AiContracts.ProductInterfaceStatus actionStatus(
            String moduleId, ActionContract action, boolean enabled
    ) {
        if (!enabled) return AiContracts.ProductInterfaceStatus.MODULE_DISABLED;
        if (!modules.isActionAiCallableEnabled(moduleId, action.id())) {
            return AiContracts.ProductInterfaceStatus.AI_DISABLED;
        }
        return modules.isActionWithinAiRiskLimit(moduleId, action.risk())
                ? AiContracts.ProductInterfaceStatus.AVAILABLE : AiContracts.ProductInterfaceStatus.RISK_LIMIT;
    }

    private boolean mentions(String request, String label) {
        String safe = title(label, "");
        return !safe.isBlank() && request.contains(safe.toLowerCase(Locale.ROOT));
    }

    private String title(String value, String fallback) {
        if (value == null || value.isBlank() || SENSITIVE_TITLE.matcher(value).find()
                || value.codePoints().anyMatch(character -> Character.isISOControl(character)
                    || Character.getType(character) == Character.FORMAT)) return fallback;
        String text = value.strip();
        return text.substring(0, text.offsetByCodePoints(0, Math.min(MAX_TITLE,
                text.codePointCount(0, text.length()))));
    }
}
