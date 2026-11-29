import test from "node:test";
import assert from "node:assert/strict";
import {
    executionDurationLabel,
    filterHistoryEvents,
    filterHistoryRuns,
    groupHistoryEventsByDay,
    hasActiveHistoryFilters,
    historyEventTitle,
    historyStatusGroup,
    normalizeHistoryFilters,
    sortHistoryEvents
} from "../src/history.js";

function event(sequence, timestamp, overrides = {}) {
    return {
        sequence,
        timeValue: Date.parse(timestamp),
        timestamp,
        title: `事件 ${sequence}`,
        message: `消息 ${sequence}`,
        origin: "PLAN",
        status: "COMPLETED",
        moduleId: "module_todo",
        actionId: "todo.create",
        ...overrides
    };
}

test("history filters normalize and report active state", () => {
    assert.deepEqual(normalizeHistoryFilters({ query: "  日程 ", origin: "ai-query", status: "failed" }), {
        query: "日程",
        origin: "AI_QUERY",
        status: "FAILED"
    });
    assert.equal(hasActiveHistoryFilters({}), false);
    assert.equal(hasActiveHistoryFilters({ query: "失败" }), true);
});

test("status families preserve execution semantics", () => {
    assert.equal(historyStatusGroup("COMPLETED"), "SUCCESS");
    assert.equal(historyStatusGroup("ROLLED_BACK"), "ATTENTION");
    assert.equal(historyStatusGroup("ROLLBACK_FAILED"), "FAILED");
    assert.equal(historyStatusGroup("EXECUTING"), "RUNNING");
    assert.equal(historyStatusGroup("UNKNOWN"), "NEUTRAL");
});

test("events are filtered, sorted newest first and grouped by local day", () => {
    const events = [
        event(1, "2026-11-27T01:00:00Z"),
        event(2, "2026-11-28T01:00:00Z", { origin: "AI_QUERY", status: "FAILED" }),
        event(3, "2026-11-28T02:00:00Z", { origin: "AI_DIRECT", status: "SUCCESS" })
    ];
    const sorted = sortHistoryEvents(events);
    const filtered = filterHistoryEvents(events, { origin: "AI_QUERY", status: "FAILED" });
    const groups = groupHistoryEventsByDay(sorted, new Date("2026-11-28T12:00:00+08:00"));

    assert.deepEqual(sorted.map((item) => item.sequence), [3, 2, 1]);
    assert.deepEqual(filtered.map((item) => item.sequence), [2]);
    assert.equal(groups.length, 2);
    assert.equal(groups[0].label, "今天");
    assert.equal(groups[1].label, "昨天");
    assert.equal(historyEventTitle({ message: "  已创建日程  " }), "已创建日程");
});

test("execution filters cover goal, origin and status and use update order", () => {
    const runs = [
        { executionId: "exec-1", goal: "整理待办", origin: "PLAN", status: "COMPLETED", updatedAt: "2026-11-28T02:00:00Z" },
        { executionId: "exec-2", goal: "查找日程", origin: "AI_QUERY", status: "FAILED", updatedAt: "2026-11-28T03:00:00Z" }
    ];
    assert.deepEqual(
        filterHistoryRuns(runs, { query: "日程", origin: "AI_QUERY", status: "FAILED" })
            .map((run) => run.executionId),
        ["exec-2"]
    );
    assert.deepEqual(
        filterHistoryRuns(runs, {}).map((run) => run.executionId),
        ["exec-2", "exec-1"]
    );
});

test("execution duration is conservative for invalid and valid times", () => {
    assert.equal(executionDurationLabel("", "2026-11-28T00:00:00Z"), "");
    assert.equal(executionDurationLabel("2026-11-28T00:00:00Z", "2026-11-28T00:00:15Z"), "不足 1 分钟");
    assert.equal(executionDurationLabel("2026-11-28T00:00:00Z", "2026-11-28T01:05:00Z"), "1 小时 5 分钟");
});
