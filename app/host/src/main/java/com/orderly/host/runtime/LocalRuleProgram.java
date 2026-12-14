package com.orderly.host.runtime;

import com.orderly.host.execution.AiActionService.ActionCall;
import com.orderly.host.execution.ExecutionRecord;
import com.orderly.kernel.LocalRuleSpec;
import com.orderly.kernel.ModuleInvocation;
import java.util.List;
import java.util.Map;
import java.util.function.Supplier;

/** 仅宿主内置程序能产生待确认的动作。观测不得执行写入，确认只允许由服务端在复核后发起。 */
interface LocalRuleProgram {
    String kind();
    record Binding(String id, ModuleInvocation request, LocalRuleSpec spec, WorkspaceRuntime runtime) {
        String argument(String key) {
            String value = String.valueOf(request.arguments().getOrDefault(key, "")).trim();
            if (value.isBlank()) throw new IllegalArgumentException("缺少规则范围：" + key);
            return value;
        }

        LocalRuleSpec.Tool tool(String alias) {
            var tool = spec.tools().get(alias);
            if (tool == null) throw new IllegalArgumentException("缺少规则协作接口");
            return tool;
        }

        ActionCall step(String alias, Map<String, Object> args) {
            var tool = tool(alias);
            if (tool.query()) throw new IllegalArgumentException("规则动作不能使用只读接口");
            return new ActionCall(tool.moduleId(), tool.id(), args);
        }
    }

    /** state 是此次观测后仍需保留的基线；应用或跳过后才使用 next。 */
    record Poll(Map<String, Object> state, String fingerprint, String summary,
                List<ActionCall> calls, Map<String, Object> next) {
        public Poll {
            state = Map.copyOf(state);
            calls = List.copyOf(calls);
            next = Map.copyOf(next);
            if (calls.size() > 2 || (!calls.isEmpty() && (fingerprint.isBlank() || summary.isBlank()))) {
                throw new IllegalArgumentException("规则步骤或签名不完整");
            }
        }
        static Poll idle(Map<String, Object> state) { return new Poll(state, "", "", List.of(), state); }
    }

    /** 只核实选定目录与权限；在启用前不枚举目录。 */
    default void validate(Binding binding) {}

    /** 检查所有关键权限和范围，建立本次启用基线，不做业务写入。 */
    Map<String, Object> enable(Binding binding, Map<String, Object> last);
    Poll inspect(Binding binding, Map<String, Object> state);
    default ExecutionRecord confirm(Binding binding, Poll poll, Supplier<ExecutionRecord> operation) {
        return operation.get();
    }
    default Map<String, Object> completed(Binding binding, Poll poll, ExecutionRecord result) { return poll.next(); }
}
