package com.orderly.host.reminder;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.orderly.kernel.ModuleReminder;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.context.ApplicationEventPublisher;

import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.function.BooleanSupplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.timeout;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;

class ReminderSchedulerTest {

    @TempDir
    Path temporaryDirectory;

    @Test
    void firesDueReminderOnceAndRestoresDeliveryStateAcrossRestart() throws Exception {
        ObjectMapper mapper = new ObjectMapper().findAndRegisterModules();
        ApplicationEventPublisher publisher = mock(ApplicationEventPublisher.class);
        ReminderScheduler scheduler = new ReminderScheduler(
                mapper,
                publisher,
                temporaryDirectory.toString()
        );
        Instant remindAt = Instant.now().minusSeconds(1);
        ModuleReminder reminder = new ModuleReminder("event:reminder-1", "日程 · 测试", remindAt);
        try {
            scheduler.start();
            scheduler.replaceModuleReminders("module_calendar", List.of(reminder));
            await(() -> !scheduler.notificationsAfter(0).items().isEmpty(), Duration.ofSeconds(3));

            assertThat(scheduler.notificationsAfter(0).items())
                    .singleElement()
                    .satisfies(item -> {
                        assertThat(item.moduleId()).isEqualTo("module_calendar");
                        assertThat(item.reminderId()).isEqualTo("event:reminder-1");
                        assertThat(item.title()).isEqualTo("日程 · 测试");
                    });
            ReminderScheduler.Notification notification =
                    scheduler.notificationsAfter(0).items().getFirst();
            assertThat(scheduler.acknowledge(notification.seq(), "PRESENTED")).isTrue();
            assertThat(scheduler.notificationsAfter(0).items()).isEmpty();
            assertThat(scheduler.acknowledge(notification.seq(), "PRESENTED")).isFalse();
            verify(publisher, timeout(2_000).times(1))
                    .publishEvent(any(ReminderScheduler.DueEvent.class));
            verify(publisher, times(1))
                    .publishEvent(any(ReminderScheduler.PresentationEvent.class));
        } finally {
            scheduler.close();
        }

        ReminderScheduler restarted = new ReminderScheduler(
                mapper,
                publisher,
                temporaryDirectory.toString()
        );
        try {
            restarted.start();
            restarted.replaceModuleReminders("module_calendar", List.of(reminder));
            Thread.sleep(1_300);
            assertThat(restarted.notificationsAfter(0).items()).isEmpty();
            verify(publisher, times(1)).publishEvent(any(ReminderScheduler.DueEvent.class));
            verify(publisher, times(1))
                    .publishEvent(any(ReminderScheduler.PresentationEvent.class));
        } finally {
            restarted.close();
        }
    }

    @Test
    void pendingShutdownSnapshotFiltersHorizonAndModuleCancellationRemovesReminders() {
        ReminderScheduler scheduler = new ReminderScheduler(
                new ObjectMapper().findAndRegisterModules(),
                mock(ApplicationEventPublisher.class),
                temporaryDirectory.toString()
        );
        try {
            scheduler.replaceModuleReminders("module_calendar", List.of(
                    new ModuleReminder("event:near", "近日程", Instant.now().plus(Duration.ofDays(1))),
                    new ModuleReminder("todo:far", "远期待办", Instant.now().plus(Duration.ofDays(40)))
            ));

            ReminderScheduler.PendingBatch pending = scheduler.pendingForShutdown();
            assertThat(pending.items()).extracting(ReminderScheduler.Pending::reminderId)
                    .containsExactly("event:near");
            assertThat(pending.totalCount()).isEqualTo(2);

            scheduler.setModuleEnabled("module_calendar", false);
            assertThat(scheduler.pendingForShutdown().items()).isEmpty();
            scheduler.setModuleEnabled("module_calendar", true);
            assertThat(scheduler.pendingForShutdown().items()).hasSize(1);

            scheduler.cancelModule("module_calendar");
            assertThat(scheduler.pendingForShutdown().items()).isEmpty();
            assertThat(scheduler.pendingForShutdown().totalCount()).isZero();
        } finally {
            scheduler.close();
        }
    }

    private static void await(BooleanSupplier condition, Duration timeout) throws Exception {
        Instant deadline = Instant.now().plus(timeout);
        while (Instant.now().isBefore(deadline)) {
            if (condition.getAsBoolean()) {
                return;
            }
            Thread.sleep(50);
        }
        throw new AssertionError("等待条件超时");
    }
}
