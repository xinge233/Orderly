import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const moduleUrl = new URL(
    "../../main/resources/orderly-ui/module.js",
    import.meta.url
);
const styleUrl = new URL(
    "../../main/resources/orderly-ui/module.css",
    import.meta.url
);
const appUrl = new URL(
    "../../../../../app/frontend/src/app.js",
    import.meta.url
);
const contractUrl = new URL(
    "../../main/resources/orderly-modules/module_system_codegen.json",
    import.meta.url
);
const codegenModule = await import(moduleUrl.href);

test("preview annotations support click, reverse drag, and clamped edge releases", () => {
    const region = codegenModule.previewAnnotationRegion;
    const bounds = { left: 20, top: 10, width: 200, height: 100 };
    assert.deepEqual(region(bounds, { x: 120, y: 60 }), { x: .5, y: .5, width: 0, height: 0 });
    assert.deepEqual(region(bounds, { x: 170, y: 85 }, { x: 70, y: 35 }),
        { x: .25, y: .25, width: .5, height: .5 });
    assert.deepEqual(region(bounds, { x: -10, y: -20 }, { x: 300, y: 120 }),
        { x: 0, y: 0, width: 1, height: 1 });
    assert.equal(region({ ...bounds, width: 0 }, { x: 40, y: 40 }), null);
    assert.equal(codegenModule.previewAnnotationText([
        { region: { x: .25, y: .25, width: .5, height: .5 }, comment: "move title" }
    ]), "1. [25%, 25% 至 75%, 75%] move title");
});

test("annotation request names the iframe coordinate space and keeps fractional precision", () => {
    const frame = { left: 285, top: 140, width: 600, height: 400 };
    const rect = codegenModule.previewAnnotationRegion(frame, { x: 484, y: 300 }, { x: 688, y: 412 });
    const note = { region: rect, comment: "加红色长方形" };
    const request = codegenModule.mergePreviewAnnotationDraft("保留现有布局", [note], {
        kind: "candidate", viewport: { width: 1200, height: 800 }
    }).draft;
    assert.match(request, /^保留现有布局\n\n界面批注/);
    assert.match(request, /当前候选版本的模块预览 iframe 可视区/);
    assert.match(request, /1200 × 800 CSS px/);
    assert.match(request, /不可原样套到这些容器/);
    assert.match(request, /33\.17%, 40% 至 67\.17%, 68%/);
    assert.match(codegenModule.previewAnnotationBasis("installed", { width: 0, height: 800 }), /当前运行版本/);
    assert.doesNotMatch(codegenModule.previewAnnotationBasis("installed", { width: 0, height: 800 }), /CSS px/);
    assert.match(codegenModule.mergePreviewAnnotationDraft("", [note]).draft, /仅表示大致区域/);
});

test("build click chains a validated plan once but never starts a build on a question or failure", async () => {
    const code = await readFile(moduleUrl, "utf8");
    assert.match(code, /generate\("module", \{ buildAfterPlan: building \}\)/);
    assert.match(code, /buildAfterPlan: parent\.buildAfterPlan === true/);
    const pollCode = code.slice(code.indexOf("function pollGeneration"), code.indexOf("async function startGeneration"));
    const plan = [{ title: "增加搜索", detail: "只搜索当前列表" }];
    for (const scenario of [
        { status: "PLANNED", expected: 1 },
        { status: "PLANNED", automatic: false, expected: 0 },
        { status: "PLANNED", stopping: true, expected: 0 },
        { status: "PLANNED", activeId: "different", expected: 0 },
        { status: "PLANNED", target: "module_changed", expected: 0 },
        { status: "PLANNED", draft: "另一项需求", expected: 0 },
        { status: "NEEDS_CLARIFICATION", expected: 0 },
        { status: "FAILED", expected: 0 },
        { status: "CANCELLED", expected: 0 }
    ]) {
        const task = {
            taskId: "plan-1", mode: "module", planning: true, moduleTarget: "module_demo",
            sourceSessionId: "candidate-1", buildAfterPlan: scenario.automatic ?? true, stopping: scenario.stopping,
            submittedDraft: "增加搜索", prompt: "增加搜索"
        };
        const state = {
            mode: "module", generation: task, busy: true, moduleTarget: scenario.target ?? task.moduleTarget,
            sourceSessionId: task.sourceSessionId, modulePrompt: scenario.draft ?? task.prompt
        };
        const timers = [], builds = [];
        let reads = 0;
        const finishGeneration = (t) => { t.finishedAt = 1; state.busy = false; };
        const poll = runInNewContext("(" + pollCode + ")", {
            root: { isConnected: true, querySelector: () => null }, state,
            setTimeout: (fn) => timers.push(fn), AbortSignal, render: () => {}, acceptModulePreviewFrames: () => {},
            listOf: (value) => value ?? [], finishGeneration, refreshPlanBook: async () => true,
            markGenerationCancelled: (t) => { t.cancelled = true; finishGeneration(t); },
            shouldAutoBuildModulePlan: codegenModule.shouldAutoBuildModulePlan,
            activePlanVersion: () => ({ id: scenario.activeId ?? task.taskId, plan }), retryableGenerationError: (error) => { throw error; },
            request: async () => {
                reads++;
                return { status: scenario.status, startedAt: "2026-12-08T00:00:00Z", plan,
                    message: "搜索哪个列表？" };
            },
            startPlanBuild: async (t) => {
                assert.equal(state.busy, false);
                builds.push(t.planTaskId);
                state.generation = { taskId: "build-1" };
            }
        });
        poll(task);
        const callback = timers.shift();
        await callback();
        await callback();
        assert.equal(builds.length, scenario.expected, JSON.stringify(scenario));
        assert.equal(reads, 1);
        if (scenario.status === "NEEDS_CLARIFICATION") {
            assert.equal(task.question, "搜索哪个列表？");
            assert.equal(task.buildAfterPlan, true);
        }
    }
});

test("module apply is offered only for the matching ready candidate mirror", () => {
    const { canApplyModulePreview, codegenVisibleModes } = codegenModule;
    const session = { mode: "module", status: "GENERATED", buildStatus: "READY",
        previewStatus: "READY", moduleId: "module_demo", sessionId: "s" };
    const target = { kind: "candidate", sessionId: "s", key: "s" };
    assert.deepEqual(codegenVisibleModes.map(([mode]) => mode), ["module"]);
    assert.equal(canApplyModulePreview(session, target, { key: "s" }), true);
    assert.equal(canApplyModulePreview(session, target, { key: "old" }), false);
    assert.equal(canApplyModulePreview({ ...session, previewStatus: "STOPPED" }, target, { key: "s" }), false);
    assert.equal(canApplyModulePreview({ ...session, applyVersionId: "v1" }, target, { key: "s" }), false);
});

test("module output rate distinguishes live estimates from final provider usage", () => {
    const live = { modelUsage: { completionTokens: 75, durationMs: 3000, live: true, estimated: true } };
    assert.equal(codegenModule.moduleTokenRate(live), "输出速率 · 约 25 token/s");
    assert.equal(codegenModule.moduleTokenRate({ ...live, stage: "VALIDATING" }), "Token 速率 · 服务未提供");
    assert.equal(codegenModule.moduleTokenRate({
        modelUsage: { completionTokens: 120, durationMs: 3000, live: false, estimated: false }
    }), "平均输出速率 · 40 token/s");
});

const moduleVersion = (id, date, details = {}) => ({
    sessionId: id, moduleId: "module_timer", mode: "module", buildStatus: "READY", status: "GENERATED",
    createdAt: "2026-12-06T00:00:0" + date + "Z", candidateNumber: date, ...details
});

test("candidate history keeps a failed prior version numbered but unavailable for selection", () => {
    const v1 = moduleVersion("old", 1, { updatedAt: "2026-12-07T00:00:00Z" });
    const v2 = moduleVersion("middle", 2);
    const v3 = moduleVersion("new", 3);
    const list = [v3, v1, v2, moduleVersion("never-ready", 4, { buildStatus: "FAILED", candidateNumber: null }),
        moduleVersion("motion", 4, { mode: "motion" }), moduleVersion("applied", 4, { status: "APPLIED" }),
        moduleVersion("unrelated", 4, { moduleId: "module_todo" })];
    const versions = codegenModule.moduleCandidateVersions(list, "module_timer");
    assert.deepEqual(versions.map(({ number, sessionId }) => [number, sessionId]),
        [[4, "applied"], [3, "new"], [2, "middle"], [1, "old"]]);
    assert.equal(versions.at(-1).sessionId, "old");
    assert.equal(versions[1].sessionId, "new");
    assert.equal(versions[0].status, "APPLIED");
    const rebuilt = codegenModule.moduleCandidateVersions(
        list.map((entry) => entry.sessionId === v1.sessionId ? { ...entry, buildStatus: "FAILED" } : entry),
        "module_timer"
    );
    assert.deepEqual(rebuilt.map(({ number, sessionId }) => [number, sessionId]),
        [[4, "applied"], [3, "new"], [2, "middle"], [1, "old"]]);
    assert.equal(rebuilt.at(-1).selectable, false);
    assert.equal(rebuilt[2].selectable, true);
});

test("a successful build switches only the unchanged target to its own ready candidate", () => {
    const { nextModuleCandidate } = codegenModule;
    const target = { mode: "module", moduleTarget: "module_timer", sourceSessionId: "old" };
    const task = { ...target, sessionId: "new" };
    const ready = moduleVersion("new", 3);
    assert.deepEqual(nextModuleCandidate(target, task, ready),
        { moduleTarget: "module_timer", sourceSessionId: "new" });
    const creating = { mode: "module", moduleTarget: "", sourceSessionId: "" };
    assert.deepEqual(nextModuleCandidate(creating, { ...creating, sessionId: "new" }, ready),
        { moduleTarget: "module_timer", sourceSessionId: "new" });
    assert.equal(nextModuleCandidate({ ...target, sourceSessionId: "other" }, task, ready), null);
    assert.equal(nextModuleCandidate({ ...target, mode: "motion" }, task, ready), null);
    assert.equal(nextModuleCandidate(target, { ...task, planning: true }, ready), null);
    assert.equal(nextModuleCandidate(target, { ...task, cancelled: true }, ready), null);
    assert.equal(nextModuleCandidate(target, task, { ...ready, buildStatus: "FAILED" }), null);
    assert.equal(nextModuleCandidate(target, task, { ...ready, buildStatus: "BUILDING" }), null);
    assert.equal(nextModuleCandidate(target, task, { ...ready, sessionId: "old" }), null);
});

test("the module version panel selects full candidates and has no step rollback", async () => {
    const source = await readFile(moduleUrl, "utf8");
    const modulePanel = source.slice(source.indexOf("body.append(buildPlanHistory());"),
        source.indexOf("function buildModulePreviewPanel"));
    assert.match(modulePanel, /moduleCandidateVersions/);
    assert.match(modulePanel, /selectModuleCandidateVersion\(version\)/);
    assert.doesNotMatch(modulePanel, /rollbackStep/);
});

test("the build command requires an eligible accepted plan", () => {
    const { isStartBuildCommand, canStartPlannedBuild } = codegenModule;
    assert.equal(isStartBuildCommand(" 开始构建！ "), true);
    assert.equal(isStartBuildCommand("请生成开始构建按钮"), false);
    assert.equal(canStartPlannedBuild({ planning: true, planTaskId: "plan" }), false);
    assert.equal(canStartPlannedBuild({ finishedAt: 1000, planning: true, planTaskId: "plan" }), true);
    assert.equal(canStartPlannedBuild({
        finishedAt: 1000, planTaskId: "plan", session: { buildStatus: "READY" }
    }), false);
});

test("only the active plan for the selected source can drive actions", () => {
    const { currentCodegenPlan } = codegenModule;
    const old = { id: "old", targetModuleId: "", sourceSessionId: "", prompt: "archived" };
    const active = { id: "new", targetModuleId: "module_example", sourceSessionId: "candidate" };
    const book = { activePlanId: "new", versions: [old, active] };
    assert.equal(currentCodegenPlan(book, "", ""), null);
    assert.equal(currentCodegenPlan(book, "module_example", ""), null);
    assert.equal(currentCodegenPlan(book, "module_example", "candidate"), active);
    assert.equal(currentCodegenPlan({ ...book, activePlanId: "" }, "module_example", "candidate"), null);
});

test("plan revision and clearing serialize only their endpoint fields", () => {
    const { planRevisionBody, planClearBody } = codegenModule;
    const prior = { id: "current", plan: [{ title: "step" }], reviews: [{ comment: "old comment" }] };
    assert.deepEqual(planRevisionBody("  refine step  "), { instruction: "refine step" });
    assert.deepEqual(planRevisionBody({ instruction: "refine", history: [prior] }), { instruction: "" });
    assert.deepEqual(planClearBody(prior, "unsent draft", [
        { name: "note.md", content: "unsent note", path: "private" }
    ]), {
        planTaskId: "current",
        draft: "unsent draft",
        attachments: [{ name: "note.md", content: "unsent note" }]
    });
});

test("module progress cards keep their identity and reflect host results", () => {
    const { moduleStageCards, moduleBuildCard } = codegenModule;
    const event = (sequence, stage, status = "RUNNING") => ({ sequence, stage, status, at: sequence });
    const events = [event(1, "PREPARING"), event(2, "WAITING_FOR_MODEL"), event(3, "MODEL_OUTPUT")];
    const snapshot = moduleStageCards(events, true);
    assert.deepEqual(snapshot.map(({ status }) => status), ["passed", "passed", "active"]);
    const failed = moduleStageCards([...events, event(4, "MODEL_OUTPUT", "FAILED")], true);
    assert.deepEqual(failed.map(({ key }) => key), snapshot.map(({ key }) => key));
    assert.equal(failed.at(-1).status, "failed");
    const planned = moduleStageCards([
        ...events, event(4, "VALIDATING"), event(5, "VALIDATING", "PLANNED")
    ], true);
    assert.ok(planned.every(({ status }) => status === "passed"));
    assert.equal(moduleBuildCard({}, { buildStatus: "QUEUED" }), null);
    const buildTask = { buildEvents: [{ status: "BUILDING", at: "start" }] };
    assert.deepEqual(moduleBuildCard(buildTask, { buildStatus: "BUILDING" }), { at: "start", status: "active" });
    assert.deepEqual(moduleBuildCard(buildTask, { buildStatus: "READY" }), { at: "start", status: "passed" });
});

test("plan report appends validation after streamed and final plan items", () => {
    const { modulePlanReportCards } = codegenModule;
    const events = [
        { sequence: 1, stage: "MODEL_OUTPUT", status: "RUNNING" },
        { sequence: 2, stage: "VALIDATING", status: "RUNNING" }
    ];
    const steps = [{ title: "first" }, { title: "late final step" }];
    const order = (rows) => rows.map(({ stage, step }) => stage?.stage ?? step.title);
    assert.deepEqual(order(modulePlanReportCards(events, steps.slice(0, 1), false)), ["MODEL_OUTPUT", "first"]);
    assert.deepEqual(order(modulePlanReportCards(events, steps, true)),
        ["MODEL_OUTPUT", "first", "late final step", "VALIDATING"]);
    const invalid = modulePlanReportCards([...events, { status: "FAILED" }], [], true);
    assert.equal(invalid.at(-1).stage.status, "failed");
});

test("module prompt badge uses active generation rather than the previous session", () => {
    const { modulePromptBadge } = codegenModule;
    const ready = { buildStatus: "READY" };
    const generating = { label: "正在生成", ready: false };
    assert.deepEqual(modulePromptBadge(true, { submitting: true }, ready), generating);
    assert.deepEqual(modulePromptBadge(true, { planning: true }, null), generating);
    assert.deepEqual(modulePromptBadge(true, null, { buildStatus: "BUILDING" }), generating);
    assert.deepEqual(modulePromptBadge(true, { finishedAt: 42 }, ready), { label: "READY", ready: true });
    assert.equal(modulePromptBadge(true, null, null).label, "等待生成");
});

test("generation progress follows the actual host stage and candidate build result", () => {
    const task = { stage: "WAITING_FOR_MODEL", reconnecting: true };
    const waiting = codegenModule.generationProgress(task, null);
    assert.equal(waiting.stage, "等待模型开始输出");
    assert.match(waiting.message, /正在重连/);
    assert.deepEqual(waiting.steps.map(([, state]) => state), ["done", "active", "pending", "pending"]);

    assert.equal(codegenModule.generationProgress({ stage: "MODEL_OUTPUT" }, null).stage, "模型正在生成");
    const stopped = codegenModule.generationProgress({ stage: "MODEL_OUTPUT", cancelled: true }, null);
    assert.equal(stopped.stage, "已停止");
    assert.equal(stopped.active, false);
    assert.equal(stopped.steps[1][1], "stopped");

    const rejected = codegenModule.generationProgress({ stage: "VALIDATING", error: "提案校验失败" }, null);
    assert.equal(rejected.active, false);
    assert.equal(rejected.steps[2][1], "failed");

    const failed = codegenModule.generationProgress(null, { buildStatus: "FAILED", buildMessage: "构建错误" });
    assert.equal(failed.message, "构建错误");
    assert.equal(failed.steps[3][1], "failed");

    const ready = codegenModule.generationProgress(null, { buildStatus: "READY" });
    assert.equal(ready.stage, "候选就绪");
    assert.equal(ready.active, false);
    assert.ok(ready.steps.every(([, state]) => state === "done"));
});

test("rollback progress and elapsed time follow the current candidate build", () => {
    const { generationElapsed, generationProgress } = codegenModule;
    const now = Date.parse("2026-12-02T13:28:20Z");
    const task = { startedAt: now - 120_000, finishedAt: now - 90_000 };
    const all = { status: "ROLLED_BACK", buildStatus: "ROLLED_BACK", buildMessage: "旧的重建提示" };
    assert.equal(generationProgress(task, all).stage, "候选已回滚");
    assert.equal(generationProgress(task, all).message, "所有步骤已回滚。");
    assert.equal(generationProgress(task, all).active, false);
    assert.deepEqual(generationProgress(task, all).steps, []);
    assert.equal(generationElapsed(task, all, now), "");
    assert.equal(codegenModule.codegenPreviewAction({ ...all, sessionId: "candidate" }).label, "候选已回滚");

    const partial = { status: "GENERATED", steps: [{ status: "GENERATED" }, { status: "ROLLED_BACK" }] };
    for (const [buildStatus, label, active] of [
        ["QUEUED", "回滚后等待重建", true],
        ["BUILDING", "正在重建剩余候选", true],
        ["READY", "重建后候选就绪", false],
        ["FAILED", "回滚后重建失败", false]
    ]) {
        const session = { ...partial, buildStatus, updatedAt: "2026-12-02T13:28:15Z" };
        assert.equal(generationProgress(task, session).stage, label);
        assert.equal(generationProgress(task, session).active, active);
        const elapsed = buildStatus === "BUILDING" ? "重建已用时 5 秒" : "";
        assert.equal(generationElapsed(task, session, now), elapsed);
        assert.equal(generationElapsed(null, session, now), elapsed);
    }
    const applied = { ...partial, status: "PARTIALLY_ROLLED_BACK", buildStatus: "STALE", buildMessage: "重启后生效" };
    assert.equal(generationProgress(task, applied).stage, "已部分回滚");
    assert.equal(generationProgress(task, applied).message, "重启后生效");
    assert.equal(generationProgress(task, applied).active, false);
    assert.equal(generationElapsed(task, applied, now), "");
    assert.equal(generationElapsed(task, { buildStatus: "READY" }, now), "已用时 30 秒");
});

test("codegen target catalog contains business modules only and preserves order", () => {
    const modules = codegenModule.normalizeCodegenModules([
        {
            moduleId: "module_todo",
            title: "待办",
            source: "business",
            order: 20,
            actions: [{ id: "todo.create", title: "创建待办", risk: "WRITE" }]
        },
        {
            moduleId: "module_system_control",
            title: "模组设置",
            source: "system",
            order: 10000,
            system: { role: "MODULE_CONTROL" }
        },
        {
            moduleId: "module_fs",
            title: "文件",
            source: "business",
            order: 10,
            queries: [{ id: "fs.list", title: "列出文件" }]
        }
    ]);

    assert.deepEqual(modules.map((module) => module.moduleId), [
        "module_fs",
        "module_todo"
    ]);
    assert.equal(modules[0].order, 10);
});

test("interface rows expose actions, queries and planner rules without a second schema", () => {
    const rows = codegenModule.interfaceRows({
        actions: [{
            id: "todo.create",
            title: "创建待办",
            risk: "WRITE",
            parameters: [{ name: "title" }, { name: "dueAt" }]
        }],
        queries: [{
            id: "todo.list",
            title: "待办列表",
            parameters: []
        }],
        plannerRules: [{
            id: "todo.rule.create",
            title: "创建待办规则",
            pattern: "创建待办"
        }]
    });

    assert.deepEqual(rows.map((row) => [row.kind, row.id, row.risk]), [
        ["Action", "todo.create", "WRITE"],
        ["Query", "todo.list", "READ_ONLY"],
        ["Plan", "todo.rule.create", "LOCAL"]
    ]);
});

test("module model label shows the effective model for either source", () => {
    const { moduleModelLabel } = codegenModule;
    assert.equal(moduleModelLabel("global", "deepseek-flash", false), "模型未选择");
    assert.equal(moduleModelLabel("global", "global-selected-model", true), "全局:global-selected-model");
    assert.equal(moduleModelLabel("module", "module-selected-model", true), "模组:module-selected-model");
});

test("module generation requires a valid configuration version before attachment confirmation", async () => {
    const source = await readFile(moduleUrl, "utf8");
    const code = source.slice(source.indexOf("async function startGeneration("), source.indexOf("async function generate("));
    assert.match(code, /!Number\.isSafeInteger\(modelSettingsVersion\) \|\| modelSettingsVersion < 0/);
    assert.match(code, /confirmAttachments\(attachments, settings, modelSource,/);
    assert.match(code, /modelSource !== state\.modelSource[\s\S]*modelSettingsVersion !== state\.modelSettings\?\.settingsVersion/);
    assert.match(code, /attachmentsConfirmed: true[\s\S]*modelSource, modelSettingsVersion/);
});

test("system service delegates generation to the protected host API", async () => {
    const contract = JSON.parse(await readFile(contractUrl, "utf8"));
    const source = await readFile(moduleUrl, "utf8");
    const style = await readFile(styleUrl, "utf8");

    assert.equal(contract.moduleId, "module_system_codegen");
    assert.equal(contract.system.role, "SYSTEM_SERVICE");
    assert.equal(contract.system.protected, true);
    assert.deepEqual(contract.system.capabilities, []);
    assert.deepEqual(contract.actions, []);
    assert.deepEqual(contract.queries, []);
    assert.match(source, /\/api\/codegen\/sessions/);
    assert.match(source, /request\("\/api\/codegen\/tasks",/);
    assert.match(source, /"X-Orderly-Task-Id": taskId/);
    assert.match(source, /generate-codegen/);
    assert.match(source, /preview-codegen/);
    assert.match(source, /restoreSession/);
    assert.match(source, /codegenPreviewAction/);
    assert.match(source, /target = "_blank"/);
    assert.match(source, /module-codegen-ui-preview-link/);
    assert.doesNotMatch(source, /globalThis\.open\(/);
    assert.match(source, /apply-codegen-version/);
    assert.match(source, /rollback-codegen-step/);
    assert.match(source, /module-codegen-ui-layout is-module-workspace/);
    assert.match(source, /module-codegen-ui-module-prompt-panel/);
    assert.match(source, /module-codegen-ui-target-trigger/);
    assert.match(source, /function openApiDialog/);
    assert.match(source, /dialog\.showModal\(\)/);
    assert.match(source, /context\.openSettings\("ai"\)/);
    assert.match(source, /else if \(isStartBuildCommand\(state\.modulePrompt\)\) \{[\s\S]*?!canBuild[\s\S]*?return;[\s\S]*?void startPlanBuild\(task\);/);
    assert.match(source, /else if \(building && canBuild\) \{[\s\S]*?void startPlanBuild\(task\);/);
    assert.match(source, /else if \(version && !building\) \{\s*void reviseModulePlan\(version\);/);
    assert.match(source, /else if \(!version\) \{\s*void generate\("module", \{ buildAfterPlan: building \}\);/);
    assert.match(source, /action: "review-codegen-plan"/);
    assert.match(source, /action: "clear-codegen-plan"/);
    assert.doesNotMatch(source, /autoBuild|自动进入构建/);
    assert.match(source, /api\/codegen\/tasks\/\$\{task\.planTaskId\}\/build/);
    assert.match(source, /module-codegen-ui-motion-studio/);
    assert.match(source, /module-codegen-ui-motion-target-panel/);
    assert.match(source, /module-codegen-ui-hook-card/);
    assert.match(source, /module-codegen-ui-motion-progress/);
    assert.match(source, /module-codegen-ui-motion-composer-region/);
    assert.match(source, /buildMotionCandidateActions/);
    assert.match(source, /buildMotionProgressSteps/);
    assert.match(source, /state\.generation\?\.mode === "motion" \|\| state\.session/);
    assert.match(source, /buildMotionProgressPanel\(\)/);
    assert.match(source, /state\.status = "版本已回滚，生成前文件已恢复。"/);
    assert.match(source, /const actionLabel = version\.status === "ROLLED_BACK"/);
    assert.match(source, /module-codegen-ui-motion-side-tabs/);
    assert.match(source, /module-codegen-ui-motion-rollback-panel/);
    assert.match(source, /module-codegen-ui-live-preview-frame/);
    assert.match(source, /module-codegen-ui-annotation-canvas/);
    assert.match(source, /motionPreviewSource/);
    assert.match(source, /data-motion-preview-detail/);
    assert.match(source, /motionAnnotations: state\.motionAnnotations/);
    assert.match(source, /MOTION_PREVIEW_CHANNEL/);
    assert.match(source, /\/api\/codegen\/versions/);
    assert.match(source, /rollbackMotionVersion/);
    assert.match(source, /input\.placeholder = "请输入 API"/);
    assert.match(source, /module-codegen-ui-motion-composer-confirm/);
    assert.match(source, /context\.toast\(message, \{ error \}\)/);
    assert.match(source, /toggleMotionPreviewFocus/);
    assert.match(source, /saveMotionApiKey/);
    assert.match(source, /const bodyText = await response\.text\(\);/);
    assert.doesNotMatch(source, /const text = await response\.text\(\);/);
    assert.doesNotMatch(source, /state\.apiKey/);
    assert.doesNotMatch(source, /buildModelField/);
    assert.doesNotMatch(source, /const generate = button/);
    assert.doesNotMatch(source, /risk\.textContent/);
    assert.match(style, /aspect-ratio:\s*16\s*\/\s*9/);
    assert.match(style, /\.module-codegen-ui-picker\s*\{/);
    assert.match(style, /\.module-codegen-ui-step-row\s*\{/);
    assert.match(style, /\.module-codegen-ui-preview-link\s*\{[^}]*text-decoration:\s*none/s);
    assert.match(style, /\.module-codegen-ui-live-preview\s*\{/);
    assert.match(style, /\.module-codegen-ui-live-preview\.is-detail\s+\.module-codegen-ui-live-preview-frame\s*\{/);
    assert.match(style, /\.module-codegen-ui-annotation-toolbar\s*\{/);
    assert.match(style, /\.module-codegen-ui-thumb:disabled,[^}]*opacity:\s*0\.64/s);
    const shellRule = style.match(/\.module-codegen-ui-shell\s*\{([^}]*)\}/)?.[1] ?? "";
    assert.match(shellRule, /width:\s*min\(/);
    assert.match(shellRule, /calc\(100vw - var\(--sidebar-width\) - var\(--space-6\)\)/);
    assert.match(shellRule, /height:\s*max\(46rem,\s*calc\(100dvh - 3rem\)\)/);
    assert.doesNotMatch(shellRule, /height:\s*clamp/);
    assert.match(shellRule, /border:\s*0/);
    assert.match(shellRule, /border-radius:\s*0/);
    assert.match(shellRule, /background:\s*transparent/);
    assert.match(shellRule, /box-shadow:\s*none/);
    assert.doesNotMatch(shellRule, /aspect-ratio/);
    assert.match(
        style,
        /\.module-codegen-ui-heading h1\s*\{[^}]*font-size:\s*1\.35rem[^}]*line-height:\s*1\.25/s
    );
    assert.match(
        style,
        /\.module-codegen-ui-textarea,[\s\S]*?font-size:\s*0\.92rem/
    );
    assert.match(
        style,
        /\.module-codegen-ui-motion-studio\s*\{[^}]*grid-template-areas:\s*"overview side"\s*"composer side"/s
    );
    assert.match(
        style,
        /\.module-codegen-ui-motion-studio > \.module-codegen-ui-motion-side\s*\{[^}]*grid-area:\s*side/s
    );
    assert.match(
        style,
        /\.module-codegen-ui-motion-studio > \.module-codegen-ui-motion-composer-region\s*\{[^}]*grid-area:\s*composer/s
    );
    assert.match(
        style,
        /\.module-codegen-ui-motion-progress-actions\s*\{[^}]*display:\s*flex[^}]*flex-wrap:\s*wrap/s
    );
    assert.match(
        style,
        /\.module-codegen-ui-layout\.is-module-workspace\s*\{[^}]*grid-template-areas:\s*"left preview side"\s*"left prompt side"/s
    );
    assert.match(
        style,
        /@container module-codegen \(max-width: 60rem\)\s*\{[^}]*grid-template-areas:\s*"left"\s*"preview"\s*"prompt"\s*"side"/s
    );
    assert.match(
        style,
        /\.module-codegen-ui-motion-composer:focus-within\s*\{[^}]*min-height:\s*10rem/s
    );
    assert.match(
        style,
        /\.module-codegen-ui-motion-composer:focus-within \.module-codegen-ui-motion-composer-field\.is-api\s*\{[^}]*min-height:\s*7\.6rem/s
    );
    assert.match(
        style,
        /\.module-codegen-ui-motion-composer-confirm\s*\{[^}]*position:\s*absolute[^}]*right:\s*var\(--space-2\)/s
    );
    assert.match(
        style,
        /\.module-codegen-ui-motion-target-options\s*\{[^}]*position:\s*absolute/s
    );
    assert.match(
        style,
        /\.module-codegen-ui-hook-card:hover,\s*\.module-codegen-ui-hook-card\.is-selected\s*\{[^}]*border-color:\s*var\(--color-accent\)/s
    );
    assert.match(
        style,
        /\.module-codegen-ui-hook-card-list\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/s
    );
    assert.match(
        style,
        /\.module-codegen-ui-motion-side-tabs\s*\{[^}]*grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/s
    );
    assert.match(
        style,
        /\.module-codegen-ui-rollback-version-card\s*\{[^}]*grid-template-columns:\s*auto minmax\(0,\s*1fr\) auto/s
    );
    assert.match(style, /\.module-codegen-ui-motion-swap\.is-disabled\s*\{/);
    assert.match(
        style,
        /\.module-codegen-ui-motion-preview-pane\.is-main \.module-codegen-ui-motion-surface\s*\{[^}]*animation:\s*module-codegen-surface-in\s+var\(--duration-normal\)\s+var\(--ease-out\)/s
    );
    assert.match(
        style,
        /\[data-motion="none"\] \.module-codegen-ui-motion-progress-details/
    );
    assert.match(
        style,
        /\[data-motion="none"\] \.module-codegen-ui-motion-surface\s*\{[^}]*animation:\s*none/s
    );
    assert.match(
        style,
        /\.module-codegen-ui-preview-panel-body\s*\{[^}]*container-type:\s*size/s
    );
    assert.match(
        style,
        /\.module-codegen-ui-target-panel-body\s*\{[^}]*position:\s*absolute/s
    );
    assert.match(
        style,
        /\.module-codegen-ui-api-dialog\s*\{[^}]*background:\s*var\(--color-surface-raised\)/s
    );
    assert.match(style, /@keyframes module-codegen-surface-in/);
    assert.doesNotMatch(style, /\.module-codegen-ui-model-field/);
    assert.doesNotMatch(style, /\.module-codegen-ui-records/);
    assert.doesNotMatch(source, /候选记录与回滚/);
    assert.doesNotMatch(style, /#[0-9a-fA-F]{3,8}\b/);
});

test("session projection keeps steps and version state without file bodies", () => {
    const session = codegenModule.normalizeCodegenSession({
        sessionId: "session-1",
        mode: "module",
        moduleId: "module_demo",
        summary: "候选",
        status: "GENERATED",
        buildStatus: "READY",
        previewStatus: "READY",
        previewUrl: "http://127.0.0.1:18081/",
        steps: [{
            stepId: "s1",
            index: 1,
            title: "契约",
            path: "orderly-modules/module_demo.json",
            status: "GENERATED",
            existedBefore: false,
            bytes: 42,
            afterContent: "must not survive normalization"
        }],
        versions: [{
            versionId: "version-1",
            status: "PENDING_RESTART"
        }]
    });

    assert.equal(session.moduleId, "module_demo");
    assert.equal(session.steps[0].stepId, "s1");
    assert.equal(Object.hasOwn(session.steps[0], "afterContent"), false);
    assert.equal(session.versions[0].status, "PENDING_RESTART");
});

test("session catalog selects the latest matching mode and target", () => {
    const sessions = codegenModule.normalizeCodegenSessions([
        {
            sessionId: "older-target",
            mode: "module",
            moduleId: "module_demo",
            updatedAt: "2026-11-26T10:00:00Z"
        },
        {
            sessionId: "latest-target",
            mode: "module",
            moduleId: "module_demo",
            updatedAt: "2026-11-26T12:00:00Z"
        },
        {
            sessionId: "latest-motion",
            mode: "motion",
            updatedAt: "2026-11-26T13:00:00Z"
        }
    ]);

    assert.equal(sessions[0].sessionId, "latest-motion");
    assert.equal(
        codegenModule.selectCodegenSession(sessions, {
            mode: "module",
            moduleId: "module_demo"
        }).sessionId,
        "latest-target"
    );
    assert.equal(
        codegenModule.selectCodegenSession(sessions, {
            mode: "module",
            moduleId: "module_missing",
            allowFallback: false
        }),
        null
    );
    assert.equal(
        codegenModule.selectCodegenSession(sessions, {
            mode: "module",
            moduleId: "module_missing",
            allowFallback: true
        }).sessionId,
        "latest-target"
    );
});

test("motion sessions distinguish framework and module targets", () => {
    const sessions = codegenModule.normalizeCodegenSessions([
        {
            sessionId: "motion-module",
            mode: "motion",
            moduleId: "module_todo",
            updatedAt: "2026-11-27T10:00:00Z"
        },
        {
            sessionId: "motion-framework-old",
            mode: "motion",
            moduleId: "",
            updatedAt: "2026-11-27T09:00:00Z"
        },
        {
            sessionId: "motion-framework-new",
            mode: "motion",
            moduleId: "",
            updatedAt: "2026-11-27T11:00:00Z"
        }
    ]);

    assert.equal(
        codegenModule.selectCodegenSession(sessions, {
            mode: "motion",
            moduleId: "",
            allowFallback: false
        }).sessionId,
        "motion-framework-new"
    );
    assert.equal(
        codegenModule.selectCodegenSession(sessions, {
            mode: "motion",
            moduleId: "module_todo",
            allowFallback: false
        }).sessionId,
        "motion-module"
    );
});

test("motion hooks deduplicate, preserve selection and fall back honestly", () => {
    const scopes = codegenModule.normalizeMotionScopes([
        { scope: "sidebar", state: "expanded", phase: "settled" },
        { scope: "sidebar", state: "expanded", phase: "settled" },
        { scope: "feedback", state: "success", phase: "active" },
        { scope: "", state: "idle", phase: "" }
    ]);

    assert.deepEqual(scopes, [
        { scope: "sidebar", state: "expanded", phase: "settled" },
        { scope: "feedback", state: "success", phase: "active" }
    ]);
    assert.deepEqual(
        codegenModule.resolveMotionHook(
            scopes,
            codegenModule.motionHookKey(scopes[1])
        ),
        scopes[1]
    );
    assert.deepEqual(codegenModule.resolveMotionHook(scopes, "missing"), scopes[0]);
    assert.equal(codegenModule.resolveMotionHook([]), null);
    assert.deepEqual(codegenModule.availableMotionScopes({
        motionTarget: "module_todo",
        candidateHooks: [],
        currentHooks: scopes
    }), []);
    assert.deepEqual(codegenModule.availableMotionScopes({
        motionTarget: "framework",
        candidateHooks: scopes.slice(0, 1),
        currentHooks: scopes
    }), scopes);
});

test("motion composer prioritizes API entry before prompt and progress", () => {
    assert.equal(codegenModule.motionComposerMode({
        configured: false,
        generating: false
    }), "api");
    assert.equal(codegenModule.motionComposerMode({
        configured: true,
        generating: false
    }), "prompt");
    assert.equal(codegenModule.motionComposerMode({
        configured: true,
        generating: true
    }), "progress");
});

test("motion preview prefers a ready candidate and otherwise uses the running loopback UI", () => {
    const session = {
        sessionId: "motion-session",
        previewStatus: "READY",
        previewUrl: "http://127.0.0.1:18084/"
    };
    const candidate = codegenModule.motionPreviewSource({
        session,
        motionTarget: "module_todo",
        moduleIds: ["module_todo"],
        appOrigin: "http://127.0.0.1:8080"
    });
    const candidateUrl = new URL(candidate.url);
    assert.equal(candidate.kind, "candidate");
    assert.equal(candidateUrl.origin, "http://127.0.0.1:18084");
    assert.equal(candidateUrl.searchParams.get("motionEditor"), "1");
    assert.equal(candidateUrl.searchParams.get("motionPreviewModule"), "module_todo");
    assert.equal(candidateUrl.searchParams.get("motionPreviewSession"), "motion-session");

    const current = codegenModule.motionPreviewSource({
        session: {
            sessionId: "rolled-back-session",
            previewStatus: "STOPPED",
            previewUrl: ""
        },
        motionTarget: "module_todo",
        moduleIds: ["module_todo"],
        appOrigin: "http://127.0.0.1:8080"
    });
    const currentUrl = new URL(current.url);
    assert.equal(current.kind, "current");
    assert.equal(currentUrl.origin, "http://127.0.0.1:8080");
    assert.equal(currentUrl.searchParams.get("motionPreviewModule"), "module_todo");
    assert.equal(currentUrl.searchParams.get("motionPreviewSession"), "rolled-back-session");
});

test("motion preview rejects missing modules and centers a bounded detail zoom", () => {
    assert.equal(codegenModule.motionPreviewSource({
        session: null,
        motionTarget: "module_missing",
        moduleIds: ["module_todo"],
        appOrigin: "http://127.0.0.1:8080"
    }).kind, "unavailable");

    assert.deepEqual(
        codegenModule.motionPreviewTransform({
            x: 0.4,
            y: 0.45,
            width: 0.2,
            height: 0.1
        }, 800, 400),
        {
            scale: 3.2,
            translateX: -880,
            translateY: -440
        }
    );
    assert.deepEqual(codegenModule.motionPreviewTransform(null, 800, 400), {
        scale: 1,
        translateX: 0,
        translateY: 0
    });
    const compact = codegenModule.motionPreviewTransform({
        x: 0.0085,
        y: 0.0152,
        width: 0.9721,
        height: 0.5152
    }, 1404, 787, 448, 224);
    assert.ok(compact.scale > 0.2 && compact.scale < 0.4);
    assert.ok(compact.translateX > 0 && compact.translateX < 100);
    assert.ok(compact.translateY > 0 && compact.translateY < 100);
});

test("motion version history filters the active target and keeps rollback source", () => {
    const targetKey = codegenModule.codegenVersionTargetKey({
        motionTarget: "framework",
        themeId: "paper"
    });
    const versions = codegenModule.normalizeCodegenVersions([
        {
            versionId: "module-version",
            targetKey: "module:module_todo",
            status: "ACTIVE",
            sessionId: "module-session",
            createdAt: "2026-11-27T10:00:00Z"
        },
        {
            versionId: "older-theme-version",
            targetKey: "theme:paper",
            status: "DEPRECATED",
            sessionId: "older-session",
            createdAt: "2026-11-27T09:00:00Z"
        },
        {
            versionId: "current-theme-version",
            targetKey: "theme:paper",
            status: "PENDING_RESTART",
            sessionId: "current-session",
            createdAt: "2026-11-27T11:00:00Z"
        }
    ], { targetKey });

    assert.equal(targetKey, "theme:paper");
    assert.deepEqual(versions.map((version) => version.versionId), [
        "current-theme-version",
        "older-theme-version"
    ]);
    assert.equal(versions[0].sessionId, "current-session");
});

test("module preview uses the display shape with a 16:9 fallback", () => {
    const { modulePreviewAspectRatio } = codegenModule;
    assert.equal(modulePreviewAspectRatio({ width: 1920, height: 1200 }), 16 / 10);
    assert.equal(modulePreviewAspectRatio({ width: 3440, height: 1440 }), 3440 / 1440);
    assert.equal(modulePreviewAspectRatio({ width: 1200, height: 1920 }), 10 / 16);
    for (const screen of [undefined, {}, { width: 0, height: 1200 }, { width: 1920, height: 0 },
        { width: Infinity, height: 1200 }, { width: 1920, height: -1200 }]) {
        assert.equal(modulePreviewAspectRatio(screen), 16 / 9);
    }
});

test("module mirror retains a desktop viewport and fits either dimension", () => {
    const { modulePreviewDesktopFit } = codegenModule;
    const widescreen = { width: 1920, height: 1080 };
    assert.deepEqual(modulePreviewDesktopFit(widescreen, 640, 400),
        { width: 1920, height: 1080, scale: 640 / 1920 });
    assert.deepEqual(modulePreviewDesktopFit(widescreen, 640, 300),
        { width: 1920, height: 1080, scale: 300 / 1080 });
    assert.deepEqual(modulePreviewDesktopFit({ width: 1600, height: 1000 }, 640, 400),
        { width: 1920, height: 1200, scale: 640 / 1920 });
    assert.deepEqual(modulePreviewDesktopFit({ width: 3440, height: 1440 }, 0, 0),
        { width: 1920, height: 804, scale: 0 });
    assert.deepEqual(modulePreviewDesktopFit(null, 480, 270),
        { width: 1920, height: 1080, scale: 0.25 });
});

test("mirror keyboard requests must come from the attached iframe and origin", () => {
    const source = {};
    const url = new URL("http://127.0.0.1:13579/");
    const entry = { frame: { contentWindow: source }, url, sessionId: "preview", moduleId: "module_fs" };
    const data = { channel: "orderly-module-mirror", type: "close-enlarged", sessionId: "preview", moduleId: "module_fs" };
    const event = { source, origin: url.origin, data };
    const matches = codegenModule.matchesModuleMirrorMessage;
    assert.equal(matches(entry, event), true);
    assert.equal(matches(entry, { ...event, source: {} }), false);
    assert.equal(matches(entry, { ...event, origin: "http://127.0.0.1:24680" }), false);
    assert.equal(matches(entry, { ...event, data: { ...data, sessionId: "expired" } }), false);
    assert.equal(matches(null, event), false);
});

test("preview action starts first and opens through a direct user link", () => {
    assert.deepEqual(codegenModule.codegenPreviewAction(null), {
        kind: "unavailable",
        label: "生成后可预览",
        url: ""
    });
    assert.deepEqual(codegenModule.codegenPreviewAction({
        sessionId: "session-1",
        buildStatus: "BUILDING",
        previewStatus: "STOPPED"
    }), {
        kind: "unavailable",
        label: "等待构建完成",
        url: ""
    });
    assert.deepEqual(codegenModule.codegenPreviewAction({
        sessionId: "session-1",
        buildStatus: "READY",
        previewStatus: "STOPPED"
    }), {
        kind: "start",
        label: "启动镜像预览",
        url: ""
    });
    assert.deepEqual(codegenModule.codegenPreviewAction({
        sessionId: "session-1",
        buildStatus: "READY",
        previewStatus: "READY",
        previewUrl: "http://127.0.0.1:18081/"
    }), {
        kind: "open",
        label: "打开镜像预览",
        url: "http://127.0.0.1:18081/"
    });
});

test("framework mount context exposes read-only module, theme and motion catalogs", async () => {
    const app = await readFile(appUrl, "utf8");

    assert.match(app, /moduleCatalog:\s*state\.modules\.map/);
    assert.match(app, /themeCatalog:\s*state\.themes\.map/);
    assert.match(app, /listMotionScopes:\s*\(\)\s*=>/);
    assert.match(app, /querySelectorAll\("\[data-motion-scope\]"\)/);
    assert.match(app, /openSettings:\s*\(section = ""\)\s*=>\s*openSettings\(section\)/);
    assert.match(app, /function startMotionPreviewBridge/);
    assert.match(app, /function motionPreviewRequest/);
    assert.match(app, /motionPreviewMode\(\) \? motionTracedElement : element/);
    assert.match(app, /data-orderly-motion-node/);
    assert.match(app, /function openSettings\(section = ""\)/);
    assert.match(app, /state\.settingsSection = section/);
});


test("module progress flight starts behind the composer and lands at the exact card position", () => {
    const { moduleProgressFlight } = codegenModule;
    const field = { left: 470, top: 720, right: 1010, width: 540, height: 80 };
    const card = { left: 1150, top: 215, width: 320, height: 42 };
    const flight = moduleProgressFlight(field, card);
    assert.equal(flight.scale, .9);
    assert.equal(flight.duration, 500);
    assert.equal(flight.easing, "cubic-bezier(.52,.08,.28,1)");
    assert.match(flight.path, /^path\("M 714 732 C /);
    assert.match(flight.path, /, 1150 215"\)$/);
    assert.equal(moduleProgressFlight({ ...field, width: 230 }, card), null);
    assert.equal(moduleProgressFlight(field, { ...card, top: 840 }), null);
});

test("repair controls use saved limits and restore the paused session without replaying POST", async () => {
    const code = await readFile(moduleUrl, "utf8");
    assert.doesNotMatch(code, /state\.contractRepair|自动修复：关/);
    assert.match(code, /\/api\/codegen\/repair-settings/);
    assert.match(code, /每个错误最多自动修复次数/);
    assert.match(code, /整单最多自动修复次数/);
    assert.match(code, /action: "retry-codegen-repair"/);
    const store = new Map();
    const fakeSessionStorage = {
        getItem: (key) => store.get(key) ?? null,
        setItem: (key, value) => store.set(key, value),
        removeItem: (key) => store.delete(key)
    };
    const context = {
        GENERATION_RESUME_KEY: "resume", sessionStorage: fakeSessionStorage,
        moduleRepairStatus: codegenModule.moduleRepairStatus
    };
    const start = code.indexOf("function resumeGeneration()");
    const end = code.indexOf("export function moduleRepairStatus", start);
    const task = { mode: "module", startedAt: 1, taskId: "t", sessionId: "candidate" };
    const paused = { mode: "module", buildStatus: "FAILED", repairState: "PAUSED" };
    const restore = runInNewContext(code.slice(start, end) + "\n({ saveGenerationResume, resumeGeneration })", context);
    restore.saveGenerationResume({ ...task, finishedAt: 2, session: paused });
    assert.equal(restore.resumeGeneration().sessionId, "candidate");
    assert.equal(restore.resumeGeneration().finishedAt, undefined);
    assert.equal(codegenModule.moduleRepairStatus(paused), "PAUSED");
    assert.equal(codegenModule.moduleRepairStatus({ ...paused, repairState: "EXPIRED" }), "EXPIRED");
    assert.equal(codegenModule.moduleRepairStatus({ ...paused, buildStatus: "READY" }), "NONE");
    restore.saveGenerationResume({ ...task, finishedAt: 3, session: { ...paused, buildStatus: "READY" } });
    assert.equal(restore.resumeGeneration(), null);
    const poll = code.slice(code.indexOf("function pollGeneration"), code.indexOf("async function startGeneration"));
    assert.doesNotMatch(poll, /retry-codegen-repair/);
});

test("preview annotation attachment fits exactly at 8000 and preserves the original above it", () => {
    const merge = codegenModule.mergePreviewAnnotationDraft;
    const notes = [{ region: { x: 0.5, y: 0.5, width: 0, height: 0 }, comment: "调整按钮" }];
    const annotationSize = merge("", notes).draft.length + 2;
    const fits = "字".repeat(8000 - annotationSize);
    assert.equal(merge(fits, notes).draft.length, 8000);
    assert.equal(merge(fits, notes).excess, 0);
    assert.deepEqual(merge(fits + "字", notes), { draft: fits + "字", excess: 1 });
});

test("generation prompt Enter submits except modifiers or IME composition", async () => {
    const accepts = codegenModule.isModuleSubmitKey;
    assert.equal(accepts({ key: "Enter" }), true);
    for (const event of [{ shiftKey: true }, { ctrlKey: true }, { altKey: true }, { metaKey: true },
        { isComposing: true }, { keyCode: 229 }, { key: "Escape" }]) {
        assert.equal(accepts({ key: "Enter", ...event }), false);
    }
    const code = await readFile(moduleUrl, "utf8");
    assert.match(code, /compositionstart/);
    assert.match(code, /!event\.repeat && !generateButton\.disabled\) generateButton\.click/);
});

test("preflight rejects empty standalone chatter but accepts short or numbered actions", () => {
    for (const value of ["", " １。 ", "1", "嗯！", "测试", "优化一下", "OK"]) {
        assert.equal(codegenModule.isConcreteModuleRequest(value), false, value);
    }
    for (const value of ["加搜索", "删除第 1 条", "新增测试面板"]) {
        assert.equal(codegenModule.isConcreteModuleRequest(value), true, value);
    }
});

test("annotation editor anchors to the selection and flips inward at the right-bottom edge", () => {
    const outer = { left: 10, top: 20, width: 400, height: 300 };
    const inner = { left: 30, top: 40, width: 360, height: 260 };
    assert.deepEqual(codegenModule.previewNotePosition(outer, inner,
        { x: .25, y: .25, height: .1 }, 180, 80), { left: 120, top: 121 });
    assert.deepEqual(codegenModule.previewNotePosition(outer, inner,
        { x: 1, y: 1, height: 0 }, 180, 80), { left: 210, top: 190 });
});

test("cancel confirmation expires and cannot follow a task into a different build", () => {
    const task = { taskId: "proposal" };
    assert.equal(codegenModule.moduleCancelDecision(task, "proposal", 5), "confirm");
    task.cancelConfirm = { key: "proposal", expires: 4005 };
    assert.equal(codegenModule.moduleCancelDecision(task, "proposal", 8), "cancel");
    assert.equal(codegenModule.moduleCancelDecision(task, "proposal", 4005), "confirm");
    Object.assign(task, { sessionId: "candidate", session: { buildId: "build-2", buildStatus: "BUILDING" } });
    assert.equal(codegenModule.moduleCancelDecision(task, "proposal", 8), "ignore");
    assert.equal(codegenModule.moduleCancelDecision(task, "candidate:build-1", 8), "ignore");
    assert.equal(codegenModule.moduleCancelDecision(task, "candidate:build-2", 8), "confirm");
    task.finishedAt = 9;
    assert.equal(codegenModule.moduleCancelDecision(task, "candidate:build-2", 10), "ignore");
});

test("clarification overlays the preview panel without replacing its iframe or entering the composer", async () => {
    const source = await readFile(moduleUrl, "utf8");
    const css = await readFile(styleUrl, "utf8");
    const preview = source.slice(source.indexOf("function buildModulePreviewPanel"), source.indexOf("function buildModulePromptPanel"));
    const composer = source.slice(source.indexOf("function buildModulePromptPanel"), source.indexOf("function buildModuleWorkspace"));
    assert.match(preview, /panel\.append\(clarification\)/);
    assert.doesNotMatch(composer, /append\((?:clarification|question)\)/);
    assert.match(composer, /aria-describedby", "module-codegen-clarification-question"/);
    assert.match(source, /if \(!clarification\) oldClarification\?\.remove\(\)/);
    assert.match(css, /\.module-codegen-ui-preview-panel > \.module-codegen-ui-clarification \{\s*position: absolute;[\s\S]*?inset-block-end:/);
});

test("preview note is separate from draft and explicit removals replace the previous snapshot", () => {
    const prepare = codegenModule.preparePreviewAnnotationRequest;
    const input = "原样保留输入框";
    const notes = [{ id: "one", comment: "标题移到框内", region: { x: .3, y: .4, width: .2, height: .2 } }];
    const result = prepare(input, notes, { kind: "candidate" });
    assert.equal(input, "原样保留输入框");
    assert.match(result.draft, /^原样保留输入框\n\n界面批注：/);
    assert.match(result.draft, /30%, 40% 至 50%, 60%/);
    assert.match(prepare("", notes, { kind: "candidate" }, true).draft, /替换上一版的界面批注/);
    assert.match(prepare("", [], {}, true).draft, /界面批注已全部移除/);
    assert.deepEqual(prepare(input, []), { draft: input, excess: 0 });
    assert.equal(prepare("字".repeat(8000), notes, {}).excess > 0, true);
});

test("reselect keeps comment and id; resizing maps the same region without offset", async () => {
    const project = codegenModule.previewAnnotationRegion;
    const small = project({ left: 120, top: 240, width: 400, height: 200 },
        { x: 220, y: 290 }, { x: 420, y: 390 });
    const large = project({ left: 25, top: 50, width: 1200, height: 600 },
        { x: 325, y: 200 }, { x: 925, y: 500 });
    assert.deepEqual(small, large);
    const second = { id: "two", comment: "保留", region: { x: .05, y: .05, width: 0, height: 0 } };
    const first = { id: "one", comment: "改位置不改文字", region: second.region };
    const notes = [first, second];
    assert.deepEqual(codegenModule.updatePreviewNoteRegion(notes, first.id, large),
        [{ ...first, region: large }, second]);
    assert.equal(codegenModule.updatePreviewNoteRegion(notes, first.id, second.region), notes);
    const source = await readFile(moduleUrl, "utf8");
    const css = await readFile(styleUrl, "utf8");
    assert.match(source, /layer\.hidden = !source;[\s\S]*toolbar\.hidden = !source \|\| !enlarged/);
    assert.match(source, /placePreviewRegion\(selection, note\.region\);\s*selection\.hidden = false/);
    assert.match(source, /description\.addEventListener\("dblclick", beginEditing\)/);
    assert.doesNotMatch(source, /state\.modulePrompt = merged\.draft/);
    assert.match(css, /note-shelf:is\(:hover, :focus-within\)/);
});
