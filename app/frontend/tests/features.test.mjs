import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { OrderlyApi } from "../src/api.js";
import {
    EVENT_ORIGIN,
    inferEventOrigin,
    normalizeExecutionRecord,
    normalizeEvent,
    statusLabel
} from "../src/models.js";
import {
    normalizeAiPlanFeature,
    normalizePlanningFeature,
    SettingsStore
} from "../src/settings.js";

function read(relativePath) {
    return readFile(new URL(relativePath, import.meta.url), "utf8");
}

function between(source, startMarker, endMarker) {
    const start = source.indexOf(startMarker);
    const end = source.indexOf(endMarker, start + startMarker.length);
    assert.notEqual(start, -1, `缺少起始标记：${startMarker}`);
    assert.notEqual(end, -1, `缺少结束标记：${endMarker}`);
    return source.slice(start, end);
}

function memoryStorage() {
    let value = null;
    return {
        getItem() {
            return value;
        },
        setItem(_key, next) {
            value = next;
        },
        removeItem() {
            value = null;
        }
    };
}

test("feature and execution API calls use the host contract", async () => {
    const requests = [];
    const api = new OrderlyApi({
        fetchImpl: async (url, options) => {
            requests.push({ url, options });
            return new Response("{}", { status: 200 });
        }
    });

    await api.getSystemFeatures();
    await api.setPlanningEnabled(true);
    await api.setAiPlanEnabled(false);
    await api.getExecutions();
    await api.getExecution("execution/a?b");
    await api.rollbackExecution("execution/a?b");

    assert.deepEqual(requests.map(({ url }) => url), [
        "/api/system/features",
        "/api/system/features/planning",
        "/api/system/features/ai-plan",
        "/api/executions",
        "/api/executions/execution%2Fa%3Fb",
        "/api/executions/execution%2Fa%3Fb/rollback"
    ]);
    assert.deepEqual(
        requests.slice(1).map(({ options }) => [
            options.method,
            options.body ? JSON.parse(options.body) : null
        ]),
        [
            ["PUT", { enabled: true }],
            ["PUT", { enabled: false }],
            ["GET", null],
            ["GET", null],
            ["POST", {}]
        ]
    );
});

test("external file drags are limited to declared module drop zones", async () => {
    const app = await read("../src/app.js");
    const mainForm = await read("../../../app/desktop/webview2-host/src/MainForm.cs");
    const previewWindow = await read("../../../app/desktop/webview2-host/src/PreviewWindow.cs");

    assert.match(app, /INTERNAL_MODULE_DRAG_MIME = "application\/x-orderly-module-card"/);
    assert.match(app, /closest\("\[data-orderly-file-drop-zone\]"\)/);
    assert.match(app, /executeActionWithFile: \(actionId, argumentsValue, file, confirmed = true, options = \{\}\)/);
    assert.match(app, /stageModuleUpload: \(requestValue, file, options = \{\}\)/);
    assert.match(app, /cleanupModuleUpload: \(uploadPath, options = \{\}\)/);
    assert.match(app, /event\.dataTransfer\?\.setData\(INTERNAL_MODULE_DRAG_MIME, module\.moduleId\)/);
    assert.match(mainForm, /webView\.AllowExternalDrop = true/);
    assert.match(previewWindow, /webView\.AllowExternalDrop = false/);
});

test("planning features default to disabled and never enter local appearance storage", () => {
    assert.equal(normalizePlanningFeature(undefined), false);
    assert.equal(normalizePlanningFeature({ planningEnabled: true }), true);
    assert.equal(normalizePlanningFeature({ planningEnabled: "yes" }), false);
    assert.equal(normalizeAiPlanFeature(undefined), true);
    assert.equal(normalizeAiPlanFeature({ aiPlanEnabled: false }), false);
    assert.equal(normalizeAiPlanFeature({ aiPlanEnabled: "no" }), true);

    const storage = memoryStorage();
    const store = new SettingsStore({ storage, storageKey: "features" });
    store.update({ planningEnabled: true, aiPlanEnabled: false, motion: "minimal" });

    assert.equal("planningEnabled" in store.getSnapshot(), false);
    assert.equal("aiPlanEnabled" in store.getSnapshot(), false);
    assert.doesNotMatch(storage.getItem(), /planningEnabled/);
    assert.doesNotMatch(storage.getItem(), /aiPlanEnabled/);
});

test("AI query-result sharing is immutable and absent from appearance settings", async () => {
    const app = await read("../src/app.js");
    const settings = await read("../src/settings.js");
    const aiSettings = between(
        app,
        "function renderAiSettings",
        "function renderSystemSettings"
    );
    const persist = between(
        app,
        "async function persistAiSettings",
        "async function clearAiSettings"
    );

    assert.doesNotMatch(aiSettings, /allowSendQueryResultsToModel/);
    assert.doesNotMatch(persist, /allowSendQueryResultsToModel/);
    assert.doesNotMatch(persist, /localStorage|settingsStore/);
    assert.doesNotMatch(settings, /allowSendQueryResultsToModel/);
});

test("event origins are explicit or inferred from legacy type and plan id", () => {
    assert.equal(inferEventOrigin({ origin: "module-control" }), EVENT_ORIGIN.MODULE_CONTROL);
    assert.equal(inferEventOrigin({ type: "AI_DIRECT_EXECUTION" }), EVENT_ORIGIN.AI_DIRECT);
    assert.equal(inferEventOrigin({ type: "SYSTEM_FEATURE" }), EVENT_ORIGIN.SYSTEM);
    assert.equal(inferEventOrigin({ planId: "plan-1" }), EVENT_ORIGIN.PLAN);
    assert.equal(inferEventOrigin({}), EVENT_ORIGIN.SYSTEM);
    assert.equal(inferEventOrigin({ origin: "legacy" }), EVENT_ORIGIN.LEGACY);
    assert.equal(normalizeEvent({ seq: 1 }).origin, EVENT_ORIGIN.UNKNOWN);
});

test("execution records preserve rollback identity and availability", () => {
    const completed = normalizeExecutionRecord({
        id: "exec-1",
        origin: "AI_DIRECT",
        status: "COMPLETED",
        goal: "整理待办",
        stepCount: 2,
        canRollback: true,
        rollbackDisabledReason: "",
        createdAt: "2026-11-15T10:00:00Z",
        startedAt: "2026-11-15T10:01:00Z",
        completedAt: "2026-11-15T10:02:00Z",
        updatedAt: "2026-11-15T10:03:00Z"
    });
    const partial = normalizeExecutionRecord({
        executionId: "exec-2",
        origin: "MODULE_CONTROL",
        status: "PARTIALLY_ROLLED_BACK",
        canRollback: true
    });
    const unsupported = normalizeExecutionRecord({
        executionId: "exec-3",
        origin: "MODULE_CONTROL",
        status: "COMPLETED",
        canRollback: false,
        rollbackDisabledReason: "系统记录不可回滚"
    });

    assert.equal(completed.executionId, "exec-1");
    assert.equal(completed.origin, EVENT_ORIGIN.AI_DIRECT);
    assert.equal(completed.goal, "整理待办");
    assert.equal(completed.stepCount, 2);
    assert.equal(completed.canRollback, true);
    assert.equal(completed.startedAt, "2026-11-15T10:01:00Z");
    assert.equal(completed.completedAt, "2026-11-15T10:02:00Z");
    assert.equal(completed.updatedAt, "2026-11-15T10:03:00Z");
    assert.equal(partial.canRollback, true);
    assert.equal(partial.goal, "执行 #exec-2");
    assert.equal(statusLabel(partial.status), "部分回滚");
    assert.equal(statusLabel("STOPPING"), "停止中");
    assert.equal(unsupported.canRollback, false);
    assert.equal(unsupported.rollbackDisabledReason, "系统记录不可回滚");
});

test("frontend gates plan surfaces with host state and keeps history independently available", async () => {
    const app = await read("../src/app.js");
    const html = await read("../index.html");
    const applyFeature = between(
        app,
        "function applyPlanningFeatureState",
        "function setSettingsStatus"
    );
    const overview = between(app, "function renderOverview", "async function loadOverviewCounts");
    const history = between(app, "async function loadHistory", "function renderHistory");
    const settings = between(app, "function persistPlanningFeature", "function settingRow");
    const aiExecutionPolicy = between(
        app,
        "function persistAiPlanFeature",
        "function renderSystemSettings"
    );

    assert.match(app, /const HISTORY_VIEWS = new Set\(\["timeline", "summary", "recycle"\]\);/);
    assert.match(applyFeature, /document\.documentElement\.dataset\.planning/);
    assert.doesNotMatch(applyFeature, /#ai-dock|aiDialog/);
    assert.doesNotMatch(app, /aiDialog\?\.setEnabled/);
    assert.match(overview, /const planningRegions = state\.planningEnabled/);
    assert.match(overview, /data-planning-region="plan"/);
    assert.match(overview, /data-planning-region="execution"/);
    assert.match(app, /input\.id = "plan-goal-input"/);
    assert.match(app, /input\.setAttribute\("aria-label", "计划目标"\)/);
    assert.match(app, /void draftGoal\(input\.value\)/);
    const fillCommand = between(app, "function fillCommand", "function connectEventStream");
    assert.match(fillCommand, /#plan-goal-input/);
    assert.match(fillCommand, /navigate\("overview"\)/);
    assert.doesNotMatch(fillCommand, /aiDialog/);
    assert.match(history, /Promise\.allSettled\(\[\s*api\.getExecutions\(\),\s*api\.getRuns\(\),\s*api\.getEvents\(\)/);
    assert.ok(history.indexOf("api.getExecutions()") < history.indexOf("api.getRuns()"));
    assert.match(app, /const HISTORY_EVENT_LIMIT = 30;/);
    assert.doesNotMatch(app, /ROLLBACK_ORIGINS/);
    assert.match(app, /if \(!run\.canRollback\)/);
    assert.match(app, /state\.historyEventLimit \+= HISTORY_EVENT_LIMIT/);
    assert.match(app, /显示更多事件/);
    assert.match(app, /state\.historyRunLimit \+= HISTORY_EVENT_LIMIT/);
    assert.match(app, /显示更多执行/);
    assert.match(settings, /api\.setPlanningEnabled\(enabled\)/);
    assert.match(settings, /normalizePlanningFeature/);
    assert.match(settings, /input\.checked = previous;/);
    assert.match(settings, /setSettingsStatus\(message, \{ error: true \}\)/);
    assert.match(aiExecutionPolicy, /api\.setAiPlanEnabled\(enabled\)/);
    assert.match(aiExecutionPolicy, /normalizeAiPlanFeature/);
    assert.match(aiExecutionPolicy, /input\.checked = previous;/);
    assert.match(aiExecutionPolicy, /setSettingsStatus\(message, \{ error: true \}\)/);
    assert.match(app, /"aiPlanEnabled",\s*"允许 AI 生成计划"/);
    assert.doesNotMatch(app, /api\.rollbackPlan\(/);
    assert.match(app, /api\.rollbackExecution\(/);
    assert.match(app, /rail\.id = "history-view-rail"/);
    assert.match(app, /\[\"timeline\", \"事件时间线\"\], \[\"summary\", \"运行摘要\"\]/);
    assert.match(html, /id="history-detail-dialog"/);
    assert.match(html, /id="history-rollback-dialog"/);
});

test("running history rows stay static instead of reusing feedback pulse motion", async () => {
    const app = await read("../src/app.js");
    const executionTimeline = between(
        app,
        "function renderTimeline",
        "function renderRunSummary"
    );
    const historyTimeline = between(
        app,
        "function renderHistoryEvents",
        "function historyStatusIcon"
    );

    for (const timeline of [executionTimeline, historyTimeline]) {
        assert.doesNotMatch(timeline, /dataset\.motionScope\s*=\s*"feedback"/);
        assert.doesNotMatch(timeline, /dataset\.motionState\s*=\s*motionStateForStatus/);
    }
    assert.doesNotMatch(app, /function motionStateForStatus/);
    assert.match(historyTimeline, /item\.dataset\.status = status;/);
    assert.match(historyTimeline, /historyStatusText\(status\)/);
});

test("live events only redraw history content when the timeline is selected", async () => {
    const app = await read("../src/app.js");
    const source = between(app, "function connectEventStream()", "function scheduleHistoryRefresh()");
    const redraw = [];
    const state = {
        activeView: "history",
        historyView: "summary",
        historyLoadedAt: "2026-12-02T00:00:00Z",
        historyHasNewEvents: false,
        events: []
    };
    const connect = new Function("state", "redraw", `
        let eventStream;
        let eventRenderQueued = false;
        const api = { streamEvents: (handlers) => { eventStream = handlers; return handlers; } };
        const aiDialog = null;
        const normalizeEvent = (event) => event;
        const mergeEvents = (current, incoming) => [...current, ...incoming];
        const emitFrameworkEvent = () => {};
        const window = { requestAnimationFrame: (callback) => callback() };
        const applyEventStatuses = () => {};
        const renderTimeline = () => {};
        const renderHistoryContent = () => redraw.push(state.historyView);
        const renderHistorySyncStatus = () => {};
        ${source}
        connectEventStream();
        return eventStream.onEvent;
    `);
    const onEvent = connect(state, redraw);
    onEvent({ status: "RUNNING" });
    assert.deepEqual(redraw, []);
    assert.equal(state.historyHasNewEvents, false);

    state.historyView = "timeline";
    onEvent({ status: "RUNNING" });
    assert.deepEqual(redraw, ["timeline"]);
    assert.equal(state.historyHasNewEvents, true);
    assert.equal(state.events.length, 2);
});

test("motion preview iframes do not hold host event-stream connections", async () => {
    const app = await read("../src/app.js");
    const bootstrap = between(app, "async function bootstrap", "async function loadModuleUis");

    assert.match(bootstrap, /const previewRequest = motionPreviewRequest\(\);/);
    assert.match(bootstrap, /if \(!previewRequest\) \{\s*connectEventStream\(\);/);
    assert.match(bootstrap, /if \(!previewRequest\) \{\s*scheduleModuleBuildPoll\(\);/);
});

test("preview console replays AI module-call feedback without host side effects", async () => {
    const preview = await read("../preview/dev-preview.js");
    const css = await read("../preview/dev-preview.css");
    const playback = between(preview, "async function playAiModuleCallSequence", "function createConsole");

    assert.match(preview, /import \{ icon \} from "\.\.\/src\/icons\.js";/);
    assert.match(preview, /element\("button", "preview-console__ai-motion", "AI 调用"\)/);
    assert.match(preview, /querySelectorAll\("\.nav-item--module\[data-module-id\]"\)/);
    assert.match(playback, /moduleButton\.dataset\.aiActivity = "running"/);
    assert.match(playback, /element\("span", "nav-ai-progress"\)/);
    assert.match(playback, /element\("span", "nav-ai-result"\)/);
    assert.match(playback, /icon\("check-plain", 12\)/);
    assert.match(playback, /result\.dataset\.phase = "success"/);
    assert.match(playback, /querySelector\("#nav-ai-result-layer"\)/);
    assert.match(playback, /result\.classList\.add\("is-leaving"\)/);
    assert.match(playback, /root\.dataset\.orderlyPreviewAiCallPlaying = "true"/);
    assert.match(playback, /querySelector\("#mobile-menu"\)\?\.click\(\)/);
    assert.match(playback, /openedMobileSidebar[\s\S]*?querySelector\("#mobile-scrim"\)\?\.click\(\)/);
    assert.match(playback, /root\.dataset\.motion = previousMotion/);
    assert.match(playback, /previousMotion === "none"[\s\S]*?root\.dataset\.motion = "gentle"/);
    assert.doesNotMatch(playback, /fetch\(|OrderlyApi|interpretGoal|confirmAiPlan/);
    assert.doesNotMatch(playback, /#ai-launcher|ai-composer-close/);
    assert.match(css, /\.preview-console__actions/);
    assert.match(css, /\.preview-console__ai-motion\[data-playing="true"\]/);
    assert.match(css, /\.nav-ai-result::before[\s\S]*?background:\s*var\(--nav-ai-result-edge\)/);
    assert.match(css, /\.nav-ai-result::after[\s\S]*?filter:\s*none/);
    assert.doesNotMatch(css, /preview-ai-ring|ai-launcher__ring|ai-launcher__status/);
});

test("preview console demonstrates an accessible custom dialog without host side effects", async () => {
    const preview = await read("../preview/dev-preview.js");
    const css = await read("../preview/dev-preview.css");
    const dialogDemo = between(preview, "function createPreviewDemoDialog", "function createConsole");

    assert.match(preview, /element\("button", "preview-console__dialog", "弹窗"\)/);
    assert.match(preview, /dialogButton\.setAttribute\("aria-haspopup", "dialog"\)/);
    assert.match(dialogDemo, /element\("dialog", "preview-demo-dialog"\)/);
    assert.match(dialogDemo, /dialog\.setAttribute\("aria-labelledby", "preview-demo-title"\)/);
    assert.match(dialogDemo, /dialog\.setAttribute\("aria-describedby", "preview-demo-description"\)/);
    assert.match(dialogDemo, /dialog\.close\(returnValue\)/);
    assert.match(dialogDemo, /trigger\.focus\(\{ preventScroll: true \}\)/);
    assert.match(preview, /demoDialog\.showModal\(\)/);
    assert.doesNotMatch(dialogDemo, /fetch\(|OrderlyApi|interpretGoal|confirmAiPlan/);

    assert.match(css, /\.preview-demo-dialog::backdrop/);
    assert.match(css, /\.preview-demo-dialog\[open\][\s\S]*?animation:/);
    assert.match(css, /@media \(max-width: 620px\)[\s\S]*?\.preview-demo-dialog \{[\s\S]*?max-width: calc\(100vw - 16px\)/);
});

test("preview console quickly previews module sidebar notices without host side effects", async () => {
    const preview = await read("../preview/dev-preview.js");
    const css = await read("../preview/dev-preview.css");
    const noticePreview = between(preview, "function createSidebarNoticePreview", "function element");

    assert.match(preview, /import \{ createSidebarNoticeController \} from "\.\.\/src\/sidebar-notice\.js";/);
    assert.match(preview, /element\(\s*"button",\s*"preview-console__sidebar-notice",\s*"侧栏通知"\s*\)/);
    assert.match(noticePreview, /querySelector\("#module-sidebar-notice-layer"\)/);
    assert.match(noticePreview, /createSidebarNoticeController\(\{/);
    assert.match(noticePreview, /key: "dev-preview-sidebar-notice"/);
    assert.match(noticePreview, /mode: "transient"/);
    assert.match(noticePreview, /durationMs: 12000/);
    assert.match(noticePreview, /querySelector\("#mobile-menu"\)\?\.click\(\)/);
    assert.match(noticePreview, /querySelector\("#mobile-scrim"\)\?\.click\(\)/);
    assert.match(noticePreview, /button\.dataset\.previewing = "true"/);
    assert.match(noticePreview, /dismissActive\?\.\(\)/);
    assert.match(noticePreview, /sidebar\.classList\.contains\("is-expanded"\)[\s\S]*?sidebarRect\.left \+ collapsedWidth/);
    assert.match(noticePreview, /new MutationObserver\(\(\) => followSidebarMotion\(\)\)/);
    assert.match(noticePreview, /window\.requestAnimationFrame\(tick\)/);
    assert.match(noticePreview, /notice\.style\.left = `\$\{left\}px`/);
    assert.doesNotMatch(noticePreview, /fetch\(|OrderlyApi|interpretGoal|confirmAiPlan|executeAction/);

    assert.match(css, /\.preview-console__sidebar-notice\[data-previewing="true"\]/);
    assert.match(css, /\.preview-sidebar-notice__status/);
    assert.match(noticePreview, /icon\("check-plain", 13\)/);
    assert.match(css, /\.preview-sidebar-notice__status-icon/);
    assert.doesNotMatch(noticePreview, /preview-sidebar-notice__dot/);
    assert.match(css, /@media \(max-width: 820px\)[\s\S]*?\.preview-console__sidebar-notice/);
});

test("settings provide reusable accessible help tooltips", async () => {
    const app = await read("../src/app.js");
    const css = await read("../styles/app.css");
    const helper = between(app, "function settingHelp", "function settingRow");

    assert.match(helper, /function settingLabel/);
    assert.match(helper, /icon\("info", 15\)/);
    assert.match(helper, /tooltip\.setAttribute\("role", "tooltip"\)/);
    assert.match(helper, /trigger\.setAttribute\("aria-describedby", tooltip\.id\)/);
    assert.match(helper, /event\.key === "Escape"/);

    assert.match(
        app,
        /"aiPlanEnabled",\s*"允许 AI 生成计划",[\s\S]*?开启后，AI 可先生成需要确认的计划/
    );
    assert.match(
        app,
        /"aiPlanEnabled",\s*"允许 AI 生成计划",[\s\S]*?写入与删除仍由宿主统一校验/
    );
    assert.match(css, /\.setting-help__trigger:hover \+ \.setting-help__tooltip/);
    assert.match(css, /\.setting-help__trigger:focus-visible \+ \.setting-help__tooltip/);
    assert.doesNotMatch(css, /\.setting-help:hover \.setting-help__tooltip/);
    assert.doesNotMatch(css, /\.setting-help:focus-within \.setting-help__tooltip/);
    assert.match(
        css,
        /@media \(max-width: 620px\)[\s\S]*?\.setting-help \{[\s\S]*?position: static;/
    );
    assert.match(css, /max-width: calc\(100% - var\(--space-8\)\);/);
});

test("慢模块不阻塞总览和其他计数，迟到响应不覆盖后续刷新", async () => {
    const source = await read("../src/app.js");
    const functions = between(source, "let overviewCountGeneration", "function renderModuleCards");
    const overview = between(source, "async function loadOverview(", "function renderOverview(");
    const entranceFlag = between(source, "let overviewOpeningEntrancePending", "async function loadOverview(");
    const metrics = new Map();
    const pending = [];
    const state = {
        modules: ["fast", "slow"].map(moduleId => ({ moduleId })),
        moduleUi: { fast: { card: { queryId: "count" } }, slow: { card: { queryId: "count" } } },
        moduleCounts: {}, activeView: "overview"
    };
    const api = { queryModule: id => id === "fast" ? 0 : new Promise(resolve => pending.push(resolve)) };
    let renders = 0;
    const start = new Function("state", "api", "isModuleVisible", "readCount", "CSS", "document",
        "renderOverview", "renderNavigation",
        entranceFlag + functions + overview + "return loadOverview;")(
        state, api, () => true, value => value, { escape: id => id },
        { querySelector: key => {
            if (!metrics.has(key)) metrics.set(key, {});
            return metrics.get(key);
        } }, () => renders++, () => {});
    await start();
    assert.equal(renders, 1);
    assert.equal(state.moduleCounts.fast, 0);
    assert.equal(state.moduleCounts.slow, undefined);
    await start();
    pending[1](5);
    pending[0](9);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(state.moduleCounts.slow, 5);
});
