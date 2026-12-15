import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("规则面板只提交服务端待确认标识，必须预览并经人工确认", async () => {
    const source = await readFile(new URL("../../main/resources/orderly-ui/module.js", import.meta.url), "utf8");
    assert.match(source, /context\.localRules\(rule\.id, operation, rule\.plan\?\.id\)/);
    assert.match(source, /if \(busy \|\| \(prompt && !window\.confirm\(prompt\)\)\) return/);
    assert.match(source, /"confirm", "确认这次"/);
    assert.match(source, /"revoke", "撤销规则"/);
    assert.doesNotMatch(source, /executeAction\(rule\./);
});

test("周期日程只拉取月视窗，提交当地时间含明确偏移", async () => {
    const { calendarSeriesWindow, calendarLocalOffset } = await import(
        new URL("../../main/resources/orderly-ui/module.js", import.meta.url));
    const local = new Date(2100, 0, 1, 9, 0, 0);
    const range = calendarSeriesWindow(local);
    assert.ok(new Date(range.from) < local && new Date(range.to) > new Date(2100, 1, 5));
    assert.equal(Date.parse(calendarLocalOffset("2100-01-01T09:00")), local.getTime());
    assert.throws(() => calendarLocalOffset("2100-02-29T09:00"));
});

test("跳转前复核稳定 ID，不误开同名、回收、已解除或已禁用的目标", async () => {
    const { openLinkedMaterial } = await import(new URL("../../main/resources/orderly-ui/module.js", import.meta.url));
    const selected = { id: "link", title: "同名", eventId: "event", materialId: "right", available: true };
    const calls = [];
    let items = [selected];
    const ctx = { query: async () => ({ items }), openReference: (...args) => calls.push(args) };
    await openLinkedMaterial(ctx, "event", selected);
    for (const bad of [[], [{ ...selected, materialId: "wrong" }], [{ ...selected, available: false }]]) {
        items = bad;
        await assert.rejects(openLinkedMaterial(ctx, "event", selected), /不可用/);
    }
    assert.deepEqual(calls, [["module_materials", "right"]]);
});

test("module_calendar orders mixed offsets, equal instants and sub-millisecond times consistently", async () => {
    const calendarUrl = new URL("../../main/resources/orderly-ui/module.js", import.meta.url);
    const { compareCalendarTimes } = await import(calendarUrl);
    const first = "2100-01-01T09:30:00+08:00";
    const second = "2100-01-01T09:30:00.000000001+08:00";
    const later = "2099-12-31T23:45:00-02:00";
    const sameInstant = "2100-01-01T01:45:00Z";
    assert.deepEqual(["", sameInstant, later, second, first].sort(compareCalendarTimes),
        [first, second, sameInstant, later, ""]);
    assert.equal(compareCalendarTimes(later, sameInstant), 0);
    const code = await readFile(calendarUrl, "utf8");
    assert.match(code, /compareCalendarTimes\(left\.dueAt, right\.dueAt\)/);
    assert.match(code, /compareCalendarTimes\(left\.at, right\.at\)/);
});

test("module_calendar refreshes from terminal host events and cleans up subscriptions", async () => {
    const calendarUrl = new URL(
        "../../main/resources/orderly-ui/module.js",
        import.meta.url
    );
    const calendar = await readFile(calendarUrl, "utf8");
    const { calendarDataEvent } = await import(calendarUrl);
    const moduleId = "module_calendar";

    assert.equal(calendarDataEvent({ type: "STEP", moduleId, status: "COMPLETED" }, moduleId), true);
    assert.equal(calendarDataEvent({ type: "STEP", moduleId, status: "FAILED" }, moduleId), true);
    assert.equal(calendarDataEvent({ type: "ROLLBACK_STEP", moduleId, status: "ROLLED_BACK" }, moduleId), true);
    assert.equal(calendarDataEvent({ type: "ROLLBACK_STEP", moduleId, status: "FAILED" }, moduleId), true);
    assert.equal(calendarDataEvent({ type: "STEP", moduleId, status: "RUNNING" }, moduleId), false);
    assert.equal(calendarDataEvent({ type: "STEP", moduleId: "module_todo", status: "COMPLETED" }, moduleId), false);
    assert.equal(calendarDataEvent({ type: "EXECUTION", moduleId: null, status: "COMPLETED" }, moduleId), false);
    assert.match(calendar, /context\.subscribeEvents\(handleFrameworkEvent\)/);
    assert.match(calendar, /CALENDAR_EVENT_REFRESH_DELAY/);
    assert.match(calendar, /window\.clearTimeout\(dataRefreshTimer\)/);
    assert.match(calendar, /dataRefreshInFlight/);
    assert.match(calendar, /unsubscribeEvents\?\.\(\)/);
});

test("module_calendar aligns clock ticks to wall-clock second boundaries", async () => {
    const calendarUrl = new URL(
        "../../main/resources/orderly-ui/module.js",
        import.meta.url
    );
    const calendar = await readFile(calendarUrl, "utf8");
    const { clockDelayUntilNextSecond } = await import(calendarUrl);

    assert.equal(clockDelayUntilNextSecond(30_999), 5);
    assert.equal(clockDelayUntilNextSecond(30_000), 1004);
    assert.equal(clockDelayUntilNextSecond(30_001), 1003);
    assert.equal(clockDelayUntilNextSecond(Number.NaN), 1004);
    assert.match(calendar, /startClock\(\);/);
    assert.match(calendar, /window\.setTimeout\(tickClock, clockDelayUntilNextSecond\(\)\)/);
    assert.match(calendar, /document\.addEventListener\("visibilitychange", clockVisibilityHandler\)/);
    assert.match(calendar, /function stopClock\(\)[\s\S]*?window\.clearTimeout\(clockTimer\)/);
    assert.doesNotMatch(calendar, /setInterval\(renderClock/);
});
test("module_calendar exposes reminder controls and contract fields", async () => {
    const calendarUrl = new URL(
        "../../main/resources/orderly-ui/module.js",
        import.meta.url
    );
    const moduleUrl = new URL(
        "../../main/resources/orderly-ui/module.json",
        import.meta.url
    );
    const contractUrl = new URL(
        "../../main/resources/orderly-modules/module_calendar.json",
        import.meta.url
    );
    const calendar = await readFile(calendarUrl, "utf8");
    const moduleUi = JSON.parse(await readFile(moduleUrl, "utf8"));
    const contract = JSON.parse(await readFile(contractUrl, "utf8"));

    assert.match(calendar, /createReminderControl\(\)/);
    assert.match(calendar, /reminderEnabled: reminder\.enabled\.checked/);
    assert.match(calendar, /reminderOffsetMinutes: Number\(reminder\.offset\.value\)/);
    assert.match(calendar, /startAt\.step = "1"/);
    assert.match(calendar, /endAt\.step = "1"/);
    assert.match(calendar, /dueAt\.step = "1"/);
    assert.match(calendar, /toISOString\(\)\.slice\(0, includeSeconds \? 19 : 16\)/);
    assert.match(calendar, /formatDateTime\(item\.remindAt, true\)/);
    assert.match(calendar, /includeMilliseconds/);
    assert.ok(moduleUi.settings.some((item) => item.key === "defaultReminderMinutes"));

    const eventCreate = contract.actions.find((item) => item.id === "calendar.event.create");
    const todoCreate = contract.actions.find((item) => item.id === "calendar.todo.create");
    for (const action of [eventCreate, todoCreate]) {
        assert.ok(action.parameters.some((item) => item.name === "reminderEnabled"));
        assert.ok(action.parameters.some((item) => item.name === "reminderOffsetMinutes"));
    }
});

test("module_calendar publishes the reviewed single-rail agenda layout", async () => {
    const calendarUrl = new URL(
        "../../main/resources/orderly-ui/module.js",
        import.meta.url
    );
    const styleUrl = new URL(
        "../../main/resources/orderly-ui/module.css",
        import.meta.url
    );
    const calendar = await readFile(calendarUrl, "utf8");
    const style = await readFile(styleUrl, "utf8");

    assert.match(calendar, /calendar-workspace calendar-concept/);
    assert.match(calendar, /rail\.append\(miniCalendar, todoPanel\)/);
    assert.match(calendar, /workspace\.append\(rail, schedulePanel\)/);
    assert.match(calendar, /const now = make\("div", "calendar-concept-now"\)/);
    assert.match(calendar, /now\.append\(clock, weatherLine\)/);
    assert.match(calendar, /scheduleHead\.append\(scheduleTitle, addEventButton, now\)/);
    assert.match(calendar, /const agendaHead = make\("header", "calendar-concept-agenda-head"\)/);
    assert.match(calendar, /agendaHead\.append\(agendaTitle, agendaStatus\)/);
    assert.match(calendar, /scheduleTitle\.textContent = fullDate\(state\.selectedDate\)/);
    assert.match(calendar, /scheduleTitle\.append\(` · 星期\$\{selectedWeekday\}`\)/);
    assert.match(calendar, /appendAgendaSlots\(byHour\)/);
    assert.match(calendar, /Math\.min\(8, \.\.\.byHour\.keys\(\)\)/);
    assert.match(calendar, /Math\.max\(18, \.\.\.byHour\.keys\(\)\)/);
    assert.doesNotMatch(calendar, /createSpaceDialog|spacePanel|focusTitle|calendar-hero/);

    assert.match(
        style,
        /\.calendar-workspace\s*\{[\s\S]*?grid-template-columns:\s*minmax\(235px,\s*0\.32fr\) minmax\(0,\s*1fr\)/
    );
    assert.match(style, /\.calendar-workspace\s*\{[\s\S]*?grid-column:\s*1 \/ -1/);
    assert.match(style, /\.calendar-concept-slot\s*\{[\s\S]*?grid-template-columns:\s*3\.4rem minmax\(0,\s*1fr\)/);
    assert.match(style, /\.calendar-concept \.calendar-schedule-panel\s*\{[\s\S]*?row-gap:/);
    assert.match(style, /\.calendar-agenda-item\s*\{[\s\S]*?background:\s*var\(--color-accent-soft\)/);
    assert.doesNotMatch(style, /calendar-space|calendar-hero|calendar-focus|calendar-clock-block/);
});

test("module_calendar fills spare desktop workspace height without changing hour minimums", async () => {
    const root = "../../main/resources/orderly-ui/";
    const [script, style, frame] = await Promise.all([
        readFile(new URL(root + "module.js", import.meta.url), "utf8"),
        readFile(new URL(root + "module.css", import.meta.url), "utf8"),
        readFile(new URL("../../../../../app/frontend/styles/app.css", import.meta.url), "utf8")
    ]);
    assert.match(script, /workspace\.dataset\.moduleLayout = "viewport"/);
    assert.match(style, /@media \(min-width: 821px\)\s*\{[\s\S]*?\.calendar-schedule-panel\s*\{[^}]*align-self:\s*stretch/);
    assert.match(style, /\.calendar-concept \.calendar-agenda\s*\{[^}]*flex:\s*1 0 auto;[^}]*align-content:\s*stretch/);
    assert.match(style, /\.calendar-concept-slot\s*\{[^}]*min-height:\s*44px/);
    assert.match(frame, /\.main-content:has\([^{}\n]*\[data-module-layout="viewport"\][^{}\n]*\)\s*\{[^}]*padding-bottom:\s*var\(--space-10\)/);
});

test("日程表只保留标题和当日状态，不创建联动规则按钮或刷新角标", async () => {
    const source = await readFile(new URL("../../main/resources/orderly-ui/module.js", import.meta.url), "utf8");
    assert.match(source, /const agendaTitle = make\("h2", "", "日程表"\);/);
    assert.doesNotMatch(source, /rulesButton|refreshRuleNotice|make\("button", [^\n]*"联动规则"/);
    assert.match(source, /agendaStatus\.textContent = "这一天没有日程或待办。"/);
    assert.match(source, /addEventButton\.addEventListener\("click", \(\) => openEventDialog\(\)\)/);
    assert.match(source, /addTodoButton\.addEventListener\("click", \(\) => openTodoDialog\(\)\)/);
});
