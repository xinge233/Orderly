package com.orderly.host.reminder;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.orderly.host.runtime.WorkspaceRuntime;
import com.orderly.kernel.ModuleReminder;
import com.orderly.kernel.ModuleRuntime;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.context.ApplicationEventPublisher;

import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;

class ReminderOwnerBindingTest {

    @TempDir
    Path temporaryDirectory;

    @Test
    void bindsReminderOwnerInHostInsteadOfAcceptingCallerSuppliedModuleId() throws Exception {
        ObjectMapper mapper = new ObjectMapper().findAndRegisterModules();
        ReminderScheduler scheduler = new ReminderScheduler(
                mapper,
                mock(ApplicationEventPublisher.class),
                temporaryDirectory.toString()
        );
        WorkspaceRuntime runtime = new WorkspaceRuntime(
                temporaryDirectory.toString(),
                mapper,
                scheduler
        );
        try {
            runtime.initialize();
            ModuleRuntime calendar = runtime.bindModule("module_calendar");
            ModuleRuntime todo = runtime.bindModule("module_todo");
            calendar.replaceReminders(List.of(new ModuleReminder(
                    "event:owned-by-calendar",
                    "日程提醒",
                    Instant.now().plus(Duration.ofDays(1))
            )));
            todo.replaceReminders(List.of(new ModuleReminder(
                    "todo:owned-by-todo",
                    "待办提醒",
                    Instant.now().plus(Duration.ofDays(1))
            )));

            assertThat(scheduler.pendingForShutdown().items())
                    .extracting(ReminderScheduler.Pending::moduleId)
                    .containsExactlyInAnyOrder("module_calendar", "module_todo");
            assertThatThrownBy(() -> runtime.replaceReminders(List.of(new ModuleReminder(
                    "event:unbound",
                    "未绑定提醒",
                    Instant.now().plus(Duration.ofDays(1))
            ))))
                    .isInstanceOf(IllegalStateException.class)
                    .hasMessageContaining("模块绑定");
        } finally {
            scheduler.close();
        }
    }
}
