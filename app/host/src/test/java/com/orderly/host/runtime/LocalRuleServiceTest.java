package com.orderly.host.runtime;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.orderly.host.contract.ActionContract;
import com.orderly.host.contract.ModuleContract;
import com.orderly.host.event.ExecutionJournal;
import com.orderly.host.execution.ActionExecutionCore;
import com.orderly.host.execution.AiActionService;
import com.orderly.host.execution.ExecutionRecord;
import com.orderly.host.modulecontrol.ModuleControlService;
import com.orderly.host.system.SystemFeatureService;
import com.orderly.kernel.*;
import org.junit.jupiter.api.*;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.ObjectProvider;
import java.nio.file.Path;
import java.util.List;
import java.util.Map;
import static org.assertj.core.api.Assertions.*;
import static org.mockito.Mockito.*;

class LocalRuleServiceTest {
    @TempDir Path temp;
    private final AiActionService actions = mock(AiActionService.class);
    private final ActionExecutionCore core = mock(ActionExecutionCore.class);
    private final ModuleControlService modules = mock(ModuleControlService.class);
    private final SystemFeatureService features = mock(SystemFeatureService.class);
    private final ExecutionJournal journal = mock(ExecutionJournal.class);
    private final ObjectProvider<LocalRuleProgram> programs = mock(ObjectProvider.class);
    private final ModuleInvocation request = new ModuleInvocation("fixture", "fixture.register", "plan", "a1", Map.of());
    private WorkspaceRuntime runtime;
    private LocalRuleService service;
    private String id;
    private String input = "first";

    private final LocalRuleProgram program = new LocalRuleProgram() {
        public String kind() { return "FIXTURE"; }
        public Map<String, Object> enable(Binding binding, Map<String, Object> previous) { return previous; }
        public Poll inspect(Binding binding, Map<String, Object> state) {
            if (input.equals(state.get("last"))) return Poll.idle(state);
            return new Poll(state, input, "示例：" + input,
                    List.of(binding.step("add", Map.of("value", input))), Map.of("last", input));
        }
    };

    @BeforeEach void init() {
        runtime = new WorkspaceRuntime(temp.resolve("data").toString(), new ObjectMapper());
        runtime.initialize();
        var module = mock(OrderlyModule.class);
        var contract = mock(ModuleContract.class);
        when(module.localRuleSpec(any())).thenReturn(new LocalRuleSpec("FIXTURE", "仅限隔离测试", "scope",
                Map.of("add", new LocalRuleSpec.Tool("fixture", "fixture.add", false))));
        for (String action : List.of("fixture.register", "fixture.add")) {
            var declared = new ActionContract(action, "示例", "", RiskLevel.WRITE, true, "", List.of(), null);
            when(core.requireAiTarget("fixture", action))
                    .thenReturn(new ActionExecutionCore.ResolvedAction(contract, declared, module));
        }
        when(features.aiPlansEnabled()).thenReturn(true);
        when(modules.requireEnabledBusinessModule("fixture")).thenReturn(contract);
        when(programs.orderedStream()).thenAnswer(inv -> java.util.stream.Stream.of(program));
        when(actions.executeAiPlan(anyList())).thenReturn(new ExecutionRecord("run", "demo", "AI_PLAN", "COMPLETED",
                List.of(), Map.of(), Map.of(), Map.of(), List.of(), null, null, null, null));
        service = new LocalRuleService(runtime, core, actions, modules, features, journal, programs);
        id = service.register(request).output().get("ruleId").toString();
    }

    @AfterEach void stop() { service.stop(); }

    @SuppressWarnings("unchecked")
    private Map<String, Object> row() {
        return ((List<Map<String, Object>>) service.list("fixture").get("items")).getFirst();
    }
    private String ticket() { return LocalRuleService.value(LocalRuleService.map(row().get("plan")), "id"); }
    private void change(String operation, String token) { service.change("fixture", id, operation, token); }

    @Test void disabledByDefaultChecksAgainOnConfirmAndNeverReplays() {
        service.tick();
        assertThat(row()).containsEntry("enabled", false).doesNotContainKey("plan");
        assertThatThrownBy(() -> service.register(request)).hasMessageContaining("已有");
        change("enable", null);
        String first = ticket();
        assertThat(first).isNotBlank();
        service.tick();
        assertThat(ticket()).isEqualTo(first);
        verify(actions, never()).executeAiPlan(anyList());
        input = "second";
        assertThatThrownBy(() -> change("confirm", first)).hasMessageContaining("变化");
        String second = ticket();
        assertThat(second).isNotBlank().isNotEqualTo(first);
        change("confirm", second);
        assertThatThrownBy(() -> change("confirm", second)).isInstanceOf(RuntimeException.class);
        service.tick();
        assertThat(row()).containsEntry("executionId", "run").doesNotContainKey("plan");
        verify(actions, times(1)).executeAiPlan(anyList());
    }

    @Test void pauseSkipRevokeAndCrossOwnerFailClosed() {
        change("enable", null);
        String token = ticket();
        assertThatThrownBy(() -> service.change("other", id, "confirm", token)).isInstanceOf(RuntimeException.class);
        change("pause", null);
        assertThatThrownBy(() -> change("confirm", token)).isInstanceOf(RuntimeException.class);
        change("enable", null);
        change("skip", ticket());
        service.tick();
        assertThat(row()).doesNotContainKey("plan");
        service.rollback(request, id);
        assertThat(service.list("fixture")).containsEntry("count", 0);
        assertThatThrownBy(() -> change("enable", null)).isInstanceOf(RuntimeException.class);
        verify(actions, never()).executeAiPlan(anyList());
    }

    @Test void restartOrLostPermissionInvalidatesEveryOutstandingPlan() {
        change("enable", null);
        String token = ticket();
        service.stop();
        service = new LocalRuleService(runtime, core, actions, modules, features, journal, programs);
        assertThat(row()).containsEntry("status", "PAUSED").doesNotContainKey("plan");
        assertThatThrownBy(() -> change("confirm", token)).isInstanceOf(RuntimeException.class);
        change("enable", null);
        when(features.aiPlansEnabled()).thenReturn(false);
        service.tick();
        assertThat(row()).containsEntry("status", "BLOCKED").doesNotContainKey("plan");
        verify(actions, never()).executeAiPlan(anyList());
    }
}
