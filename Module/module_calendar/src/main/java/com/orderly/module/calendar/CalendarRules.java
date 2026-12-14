package com.orderly.module.calendar;

import com.orderly.kernel.LocalRuleSpec;
import com.orderly.kernel.LocalRuleSpec.Tool;
import com.orderly.kernel.ModuleInvocation;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;

/** 固定模板是唯一的规则参数来源。绝不接受模型指定接口、脚本、正文或免确认开关。 */
final class CalendarRules {
    private CalendarRules() {}
    static LocalRuleSpec template(ModuleInvocation call) {
        if ("calendar.rule.watch".equals(call.actionId())) {
            String root = required(call, "rootId");
            String path = required(call, "directory");
            return new LocalRuleSpec("FILE_ARRIVAL",
                    "授权根 " + root + " / " + path + "。仅本层、启用后的新文件；逐个确认同名待办，不处理已有文件。",
                    root + ":" + path.toLowerCase(Locale.ROOT), Map.of(
                    "files", new Tool("module_fs", "fs.list", true),
                    "todo", new Tool(CalendarModule.MODULE_ID, "calendar.todo.create", false)));
        }
        return null;
    }

    private static String required(ModuleInvocation call, String key) {
        String value = Objects.toString(call.arguments().get(key), "");
        if (value.isBlank() || !value.equals(value.strip()) || value.length() > 320
                || value.codePoints().anyMatch(Character::isISOControl))
            throw new IllegalArgumentException("请核对规则范围：" + key);
        return value;
    }
}
