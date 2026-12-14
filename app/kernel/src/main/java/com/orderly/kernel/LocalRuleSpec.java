package com.orderly.kernel;

import java.util.Map;
import java.util.Objects;

/** 受信任模块声明的固定规则模板，不接受用户脚本、任意回调或目标动作。 */
public record LocalRuleSpec(String kind, String summary, String identity, Map<String, Tool> tools) {
    public record Tool(String moduleId, String id, boolean query) {
        public Tool {
            if (moduleId == null || moduleId.isBlank() || id == null || id.isBlank()) {
                throw new IllegalArgumentException("规则接口缺失");
            }
        }
    }

    public LocalRuleSpec {
        if (kind == null || !kind.matches("[A-Z_]{1,48}") || summary == null || summary.isBlank()
                || summary.length() > 800 || identity == null || identity.isBlank() || identity.length() > 1024) {
            throw new IllegalArgumentException("本地规则的范围不完整");
        }
        tools = Map.copyOf(Objects.requireNonNull(tools));
        if (tools.isEmpty()) throw new IllegalArgumentException("规则没有声明协作接口");
    }
}
