package com.orderly.module.calendar;

import com.orderly.kernel.AuthorizedFileRoot;
import com.orderly.kernel.FileEntry;
import com.orderly.kernel.FileReadResult;
import com.orderly.kernel.FileWriteResult;
import com.orderly.kernel.ModuleInvocation;
import com.orderly.kernel.ModuleReminder;
import com.orderly.kernel.ModuleResult;
import com.orderly.kernel.ModuleRuntime;
import com.orderly.kernel.TrashEntry;
import org.junit.jupiter.api.Test;

import java.nio.file.Path;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class CalendarModuleTest {

    private final CalendarModule module = new CalendarModule();
    private final InMemoryRuntime runtime = new InMemoryRuntime();

    @Test
    void initializesCalendarOwnedTodoAndEventStateIdempotently() {
        module.initialize(runtime);
        module.initialize(runtime);

        assertThat(runtime.readItems("calendar")).hasSize(1);
        assertThat(runtime.readItems("module_calendar_todos")).hasSize(1);
    }

    @Test
    void migratesLegacyEventsToTheCurrentCalendarListContract() {
        runtime.writeItems("calendar", List.of(new LinkedHashMap<>(Map.of(
                "id", "calendar-seed-1",
                "title", "项目评审",
                "startAt", "2026-11-18T10:00:00+08:00",
                "endAt", "2026-11-18T11:00:00+08:00"
        ))));

        module.initialize(runtime);

        Map<String, Object> migrated = runtime.readItems("calendar").getFirst();
        assertThat(migrated)
                .containsEntry("status", "SCHEDULED")
                .containsEntry("createdAt", "2026-11-18T10:00:00+08:00")
                .containsKey("updatedAt");
        assertThat(String.valueOf(migrated.get("updatedAt"))).isNotBlank();
        assertThat(module.query("calendar.list", Map.of(), runtime))
                .containsEntry("count", 1);
    }

    @Test
    void createsUpdatesCompletesAndRollsBackCalendarTodo() {
        module.initialize(runtime);
        ModuleInvocation create = invocation(
                "calendar.todo.create",
                Map.of(
                        "title", "整理评审结论",
                        "dueAt", "2026-12-01 09:30",
                        "category", "工作",
                        "annotation", "补充风险项"
                )
        );
        Map<String, Object> snapshot = module.prepareSnapshot(create, runtime);
        ModuleResult created = module.execute(create, runtime);
        String id = String.valueOf(nested(created.output(), "item").get("id"));

        assertThat(runtime.readItems("module_calendar_todos"))
                .anyMatch(item -> id.equals(item.get("id")));

        ModuleInvocation update = invocation(
                "calendar.todo.update",
                Map.of("id", id, "annotation", "补充风险项与负责人")
        );
        module.execute(update, runtime);
        assertThat(runtime.readItems("module_calendar_todos"))
                .filteredOn(item -> id.equals(item.get("id")))
                .singleElement()
                .extracting(item -> item.get("annotation"))
                .isEqualTo("补充风险项与负责人");

        ModuleInvocation complete = invocation("calendar.todo.complete", Map.of("id", id));
        module.execute(complete, runtime);
        assertThat(runtime.readItems("module_calendar_todos"))
                .filteredOn(item -> id.equals(item.get("id")))
                .singleElement()
                .extracting(item -> item.get("status"))
                .isEqualTo("COMPLETED");

        module.rollback(create, snapshot, created.output(), runtime);
        assertThat(runtime.readItems("module_calendar_todos"))
                .noneMatch(item -> id.equals(item.get("id")));
    }

    @Test
    void schedulesReconcilesAndCancelsEventAndTodoReminders() {
        module.initialize(runtime);
        String eventStart = OffsetDateTime.now().plusDays(2).withNano(0).toString();
        ModuleInvocation eventCreate = invocation(
                "calendar.event.create",
                Map.of(
                        "title", "提醒测试日程",
                        "startAt", eventStart,
                        "reminderEnabled", true,
                        "reminderOffsetMinutes", 15
                )
        );
        ModuleResult eventResult = module.execute(eventCreate, runtime);
        String eventId = String.valueOf(nested(eventResult.output(), "event").get("id"));

        assertThat(runtime.reminders)
                .singleElement()
                .satisfies(reminder -> {
                    assertThat(reminder.reminderId()).isEqualTo("event:" + eventId);
                    assertThat(reminder.title()).contains("提醒测试日程");
                    assertThat(reminder.remindAt()).isEqualTo(
                            OffsetDateTime.parse(eventStart).minusMinutes(15).toInstant()
                    );
                });

        String newStart = OffsetDateTime.now().plusDays(3).withNano(0).toString();
        module.execute(invocation(
                "calendar.event.reschedule",
                Map.of(
                        "eventId", eventId,
                        "newStartAt", newStart,
                        "reminderEnabled", true,
                        "reminderOffsetMinutes", 30
                )
        ), runtime);
        assertThat(runtime.reminders)
                .singleElement()
                .extracting(ModuleReminder::remindAt)
                .isEqualTo(OffsetDateTime.parse(newStart).minusMinutes(30).toInstant());

        module.execute(invocation("calendar.event.cancel", Map.of("eventId", eventId)), runtime);
        assertThat(runtime.reminders).isEmpty();

        String dueAt = OffsetDateTime.now().plusDays(4).withNano(0).toString();
        ModuleResult todoResult = module.execute(invocation(
                "calendar.todo.create",
                Map.of(
                        "title", "提醒测试待办",
                        "dueAt", dueAt,
                        "reminderEnabled", true,
                        "reminderOffsetMinutes", 5
                )
        ), runtime);
        String todoId = String.valueOf(nested(todoResult.output(), "item").get("id"));
        assertThat(runtime.reminders)
                .singleElement()
                .extracting(ModuleReminder::reminderId)
                .isEqualTo("todo:" + todoId);
        module.execute(invocation("calendar.todo.complete", Map.of("id", todoId)), runtime);
        assertThat(runtime.reminders).isEmpty();
    }

    @Test
    void createsReschedulesCancelsAndRollsBackEvents() {
        module.initialize(runtime);
        ModuleInvocation create = invocation(
                "calendar.event.create",
                Map.of(
                        "title", "方案讨论",
                        "startAt", "2026-12-02T10:00:00+08:00",
                        "endAt", "2026-12-02T11:00:00+08:00"
                )
        );
        Map<String, Object> createSnapshot = module.prepareSnapshot(create, runtime);
        ModuleResult created = module.execute(create, runtime);
        String id = String.valueOf(nested(created.output(), "event").get("id"));

        ModuleInvocation reschedule = invocation(
                "calendar.event.reschedule",
                Map.of("eventId", id, "newStartAt", "2026-12-02T14:00:00+08:00")
        );
        Map<String, Object> rescheduleSnapshot = module.prepareSnapshot(reschedule, runtime);
        module.execute(reschedule, runtime);
        assertThat(runtime.readItems("calendar"))
                .filteredOn(item -> id.equals(item.get("id")))
                .singleElement()
                .satisfies(item -> {
                    assertThat(item.get("startAt")).isEqualTo("2026-12-02T14:00:00+08:00");
                    assertThat(item.get("endAt")).isEqualTo("2026-12-02T15:00+08:00");
                });
        module.rollback(reschedule, rescheduleSnapshot, Map.of(), runtime);
        assertThat(runtime.readItems("calendar"))
                .filteredOn(item -> id.equals(item.get("id")))
                .singleElement()
                .extracting(item -> item.get("startAt"))
                .isEqualTo("2026-12-02T10:00:00+08:00");

        ModuleInvocation cancel = invocation("calendar.event.cancel", Map.of("eventId", id));
        module.execute(cancel, runtime);
        assertThat(runtime.readItems("calendar"))
                .filteredOn(item -> id.equals(item.get("id")))
                .singleElement()
                .extracting(item -> item.get("status"))
                .isEqualTo("CANCELLED");

        module.rollback(create, createSnapshot, created.output(), runtime);
        assertThat(runtime.readItems("calendar"))
                .noneMatch(item -> id.equals(item.get("id")));
    }

    @Test
    void acceptsLocalIsoDateTimeWithoutOffsetAndUsesSystemZone() {
        module.initialize(runtime);

        ModuleResult created = module.execute(invocation(
                "calendar.event.create",
                Map.of(
                        "title", "本地 ISO 日程",
                        "startAt", "2026-12-04T10:30",
                        "endAt", "2026-12-04T11:30"
                )
        ), runtime);

        Map<String, Object> event = nested(created.output(), "event");
        String startAt = String.valueOf(event.get("startAt"));
        String endAt = String.valueOf(event.get("endAt"));
        OffsetDateTime normalizedStart = OffsetDateTime.parse(startAt);
        assertThat(normalizedStart.getOffset())
                .isEqualTo(ZoneId.systemDefault().getRules().getOffset(normalizedStart.toLocalDateTime()));
        assertThat(startAt).startsWith("2026-12-04T10:30");
        assertThat(endAt).startsWith("2026-12-04T11:30");

        ModuleResult todo = module.execute(invocation(
                "calendar.todo.create",
                Map.of("title", "本地 ISO 待办", "dueAt", "2026-12-05T09:15")
        ), runtime);
        assertThat(String.valueOf(nested(todo.output(), "item").get("dueAt")))
                .startsWith("2026-12-05T09:15");
    }

    @Test
    void preservesSecondAndMillisecondPrecisionWhenCalculatingReminders() {
        module.initialize(runtime);
        String localStart = OffsetDateTime.now()
                .plusDays(2)
                .withNano(456_000_000)
                .format(DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss.SSS"));

        ModuleResult created = module.execute(invocation(
                "calendar.event.create",
                Map.of(
                        "title", "秒级提醒日程",
                        "startAt", localStart,
                        "reminderEnabled", true,
                        "reminderOffsetMinutes", 1
                )
        ), runtime);

        String normalizedStart = String.valueOf(nested(created.output(), "event").get("startAt"));
        Instant expected = OffsetDateTime.parse(normalizedStart).minusMinutes(1).toInstant();
        assertThat(expected.toString()).contains(".456");
        assertThat(runtime.reminders)
                .singleElement()
                .extracting(ModuleReminder::remindAt)
                .isEqualTo(expected);
    }

    @Test
    void restoresCalendarDataWhenReminderSynchronizationFailsAfterWrite() {
        module.initialize(runtime);
        runtime.failNextReminderReplace = true;
        String startAt = OffsetDateTime.now().plusDays(5).withNano(0).toString();

        assertThatThrownBy(() -> module.execute(invocation(
                "calendar.event.create",
                Map.of(
                        "title", "提醒同步失败",
                        "startAt", startAt,
                        "reminderEnabled", true,
                        "reminderOffsetMinutes", 10
                )
        ), runtime))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("提醒同步失败");

        assertThat(runtime.readItems("calendar"))
                .noneMatch(item -> "提醒同步失败".equals(item.get("title")));
        assertThat(runtime.reminders).isEmpty();
    }

    @Test
    void rejectsAmbiguousLegacyTitleAndInvalidTime() {
        module.initialize(runtime);
        ModuleInvocation create = invocation(
                "calendar.event.create",
                Map.of("title", "项目评审", "startAt", "2026-12-03T10:00:00+08:00")
        );
        module.execute(create, runtime);

        assertThatThrownBy(() -> module.execute(invocation(
                "calendar.reschedule",
                Map.of("title", "项目评审", "newStartAt", "2026-12-03T12:00:00+08:00")
        ), runtime))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("多个同名日程");

        assertThatThrownBy(() -> module.execute(invocation(
                "calendar.event.create",
                Map.of("title", "错误时间", "startAt", "not-a-time")
        ), runtime))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("时间必须");
    }

    @Test
    void ordersCalendarQueriesByInstantKeepingUndatedTodosAndEqualTimeOrder() {
        // 同一时刻的两条日程使用相差一天的本地日期；相同时间保持输入顺序。
        List<Map<String, Object>> events = List.of(
                Map.of("title", "同刻甲", "startAt", "2100-01-01T01:45:00Z"),
                Map.of("title", "同刻乙", "startAt", "2099-12-31T23:45:00-02:00"),
                Map.of("title", "早会", "startAt", "2100-01-01T09:30:00+08:00")
        );
        List<Map<String, Object>> todos = List.of(
                Map.of("title", "午间", "dueAt", "2100-01-01T02:00:00-02:00"),
                Map.of("title", "早会后", "dueAt", "2100-01-01T09:30:00.000000001+08:00"),
                Map.of("title", "未定", "dueAt", "")
        );
        runtime.writeItems("calendar", events);
        runtime.writeItems("module_calendar_todos", todos);

        assertThat(queryTitles("calendar.list")).containsExactly("早会", "同刻甲", "同刻乙");
        assertThat(queryTitles("calendar.todo.list")).containsExactly("未定", "早会后", "午间");
        assertThat(queryTitles("calendar.agenda"))
                .containsExactly("早会", "早会后", "同刻甲", "同刻乙", "午间");
        assertThat(runtime.readItems("calendar")).isEqualTo(events);
        assertThat(runtime.readItems("module_calendar_todos")).isEqualTo(todos);
    }

    private List<String> queryTitles(String queryId) {
        List<?> rows = (List<?>) module.query(queryId, Map.of(), runtime).get("items");
        return rows.stream().map(row -> (String) ((Map<?, ?>) row).get("title")).toList();
    }

    private ModuleInvocation invocation(String actionId, Map<String, Object> arguments) {
        return new ModuleInvocation(
                CalendarModule.MODULE_ID,
                actionId,
                "plan-test",
                "step-test",
                arguments
        );
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> nested(Map<String, Object> source, String key) {
        return (Map<String, Object>) source.get(key);
    }

    private static final class InMemoryRuntime implements ModuleRuntime {

        private final Map<String, List<Map<String, Object>>> collections = new LinkedHashMap<>();
        private List<ModuleReminder> reminders = List.of();
        private boolean failNextReminderReplace;

        @Override
        public String workspaceLabel() {
            return "test";
        }

        @Override
        public List<AuthorizedFileRoot> listFileRoots() {
            return List.of();
        }

        @Override
        public Path resolveAuthorizedPath(String rootId, String relativePath) {
            throw new UnsupportedOperationException();
        }

        @Override
        public List<FileEntry> listAuthorizedDirectory(Path directory) {
            throw new UnsupportedOperationException();
        }

        @Override
        public FileReadResult readGrantedText(String token, int offset, int maxChars) {
            throw new UnsupportedOperationException();
        }

        @Override
        public void openFile(Path file) {
            throw new UnsupportedOperationException();
        }

        @Override
        public Path createAuthorizedTextFile(Path file, String content) {
            throw new UnsupportedOperationException();
        }

        @Override
        public FileWriteResult writeAuthorizedTextFile(
                Path file,
                String content,
                boolean overwrite,
                String planId,
                String stepId
        ) {
            throw new UnsupportedOperationException();
        }

        @Override
        public FileWriteResult writeAuthorizedBinaryFile(
                Path stagedFile,
                Path target,
                boolean overwrite,
                String planId,
                String stepId
        ) {
            throw new UnsupportedOperationException();
        }

        @Override
        public Path resolveWorkspacePath(String relativePath) {
            throw new UnsupportedOperationException();
        }

        @Override
        public boolean exists(Path path) {
            throw new UnsupportedOperationException();
        }

        @Override
        public List<FileEntry> listDirectory(Path directory) {
            throw new UnsupportedOperationException();
        }

        @Override
        public Path createDirectory(Path directory) {
            throw new UnsupportedOperationException();
        }

        @Override
        public Path createTextFile(Path file, String content) {
            throw new UnsupportedOperationException();
        }

        @Override
        public String readTextFile(Path file) {
            throw new UnsupportedOperationException();
        }

        @Override
        public void move(Path source, Path target) {
            throw new UnsupportedOperationException();
        }

        @Override
        public TrashEntry moveToTrash(Path source, String planId, String stepId) {
            throw new UnsupportedOperationException();
        }

        @Override
        public TrashEntry moveToTrashForRecovery(Path source, String planId, String stepId) {
            throw new UnsupportedOperationException();
        }

        @Override
        public Path restoreFromTrash(String trashId) {
            throw new UnsupportedOperationException();
        }

        @Override
        public List<TrashEntry> listTrash() {
            return List.of();
        }

        @Override
        public List<Map<String, Object>> readItems(String collection) {
            return collections.getOrDefault(collection, List.of()).stream()
                    .map(LinkedHashMap::new)
                    .map(Map::copyOf)
                    .toList();
        }

        @Override
        public boolean hasItems(String collection) {
            return collections.containsKey(collection);
        }

        @Override
        public void writeItems(String collection, List<Map<String, Object>> items) {
            collections.put(collection, items.stream().map(LinkedHashMap::new).map(Map::copyOf).toList());
        }

        @Override
        public void replaceReminders(List<ModuleReminder> reminders) {
            if (failNextReminderReplace) {
                failNextReminderReplace = false;
                throw new IllegalStateException("提醒同步失败");
            }
            this.reminders = List.copyOf(reminders);
        }

        @Override
        public String newId() {
            return UUID.randomUUID().toString();
        }

        @Override
        public String relativePath(Path path) {
            throw new UnsupportedOperationException();
        }
    }
}
