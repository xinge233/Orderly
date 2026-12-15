import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { executionFailureMessage, executionSucceeded } from "../src/ai-dialog.js";

const source = await readFile(new URL("../src/ai-dialog.js", import.meta.url), "utf8");
function section(start, end) {
    const a = source.indexOf(start);
    const b = source.indexOf(end, a + start.length);
    assert.ok(a >= 0 && b > a);
    return source.slice(a, b);
}
function fixture(conversationMode = "chat") {
    const taskCalls = [];
    const chatCalls = [];
    const confirmed = [];
    const refreshed = [];
    const notices = [];
    const noticesCleared = [];
    const states = [];
    const memory = new Map();
    const answers = [];
    const dialog = {
        conversationMode, settings: { configured: true }, requestGeneration: 0,
        busy: false, enabled: true, chatEnabled: true, composerOpen: true, panelOpen: false, chatTurns: []
    };
    const nodes = { composerInput: { value: "", focus() {} }, plan: { contains: () => false } };
    const f = { dialog, nodes, taskCalls, chatCalls, confirmed, refreshed, notices, noticesCleared, states, memory, answers };
    const bindings = {
        dialog, nodes, document: { activeElement: {} }, memoryPending: false,
        attachments: { pending: () => false, hasFiles: () => !!f.files, prepareSend: async () => ({ files: [] }) },
        setState(state) { Object.assign(dialog, state); states.push(state); },
        interceptMemory: async () => false, beforeAiTurn: async () => true,
        beginInvocationTracking() {}, resetInvocationTracking() {}, expireChatContext() {},
        clearPlan() { Object.assign(dialog, { plan: null, query: null, question: null, error: "" }); dialog.requestGeneration++; },
        memoryContext(mode) { if (!memory.has(mode)) memory.set(mode, { scope: mode }); return memory.get(mode); },
        memoryContexts: memory,
        onNotice: (...args) => notices.push(args),
        onClearTaskNotice: () => noticesCleared.push(notices.at(-1)?.[1]?.source),
        submitChatMessage: async (...args) => chatCalls.push(args),
        interpretGoal: async (req) => {
            taskCalls.push(req);
            if (!answers.length) throw new Error("测试缺少下一条结构化结果");
            return answers.shift();
        },
        getModules: () => [{ moduleId: "module_fs", actions: [{ id: "fs.mkdir", title: "创建目录", risk: "WRITE" }] }],
        executionSucceeded, executionFailureMessage,
        normalizeExecutionStatus: (value) => String(value ?? "").toLowerCase(),
        normalizeAiQueryResponse: () => ({ valid: true, queries: [{}], status: "OK" }),
        async confirmAiPlan(id) {
            confirmed.push({ id });
            if (f.confirmError) throw new Error(f.confirmError);
            return f.record;
        },
        async confirmAiActions(actions, memoryTurn) {
            confirmed.push({ actions, memoryTurn });
            return f.record;
        },
        notifyExecutionFinished: (record) => refreshed.push(record)
    };
    const build = new Function(...Object.keys(bindings),
        section("    async function submitGoal(", "    function parseCssDuration(")
        + section("    function finishExecution(", "    function setEnabled(")
        + "return { submitGoal, confirmPlan, cancelTask, finishExecution };");
    return Object.assign(f, build(...Object.values(bindings)));
}

test("聊天默认仍聊天、附件只进聊天，显式按任务不切模式并复用澄清会话", async () => {
    const f = fixture();
    f.nodes.composerInput.value = "你好";
    await f.submitGoal();
    assert.equal(f.chatCalls.length, 1);
    f.files = true;
    await f.submitGoal(undefined, { asTask: true });
    assert.equal(f.taskCalls.length, 0);
    assert.match(f.notices[0][0], /附件仅供聊天识别/);
    await f.submitGoal();
    assert.ok(f.chatCalls[1][1]);
    f.files = false;
    f.nodes.composerInput.value = "查找草稿";
    f.answers.push({ kind: "QUESTION", conversationId: "task-chat-1", question: { prompt: "哪一份？", options: ["甲"] } });
    await f.submitGoal(undefined, { asTask: true });
    assert.equal(f.dialog.conversationMode, "chat");
    assert.equal(f.dialog.mode, "question");
    assert.equal(f.taskCalls[0].requireConfirmation, true);
    assert.equal(f.taskCalls[0].conversationId, null);
    assert.equal(f.taskCalls[0].memoryContextId, "chat-task");
    assert.ok(f.dialog.chatTaskAwaitingReply);
    f.nodes.composerInput.value = "甲";
    f.answers.push({ kind: "QUERY", conversationId: "task-chat-1" });
    await f.submitGoal();
    assert.equal(f.taskCalls[1].conversationId, "task-chat-1");
    assert.equal(f.dialog.mode, "query");
    assert.equal(f.dialog.chatTaskAwaitingReply, false);
    assert.equal(f.confirmed.length, 0);
});

for (const mode of ["chat", "task"]) {
    test(mode + " 预览不写入；取消清除可执行预览；成功、失败和网络异常仅原位回执", async () => {
        const f = fixture(mode);
        const plan = { kind: "PLAN", conversationId: "x", plan: { planId: "p1", status: "PREVIEW" } };
        const send = async () => {
            f.nodes.composerInput.value = "建立合成目录";
            f.answers.push(plan);
            await f.submitGoal(undefined, { asTask: true });
            assert.equal(f.dialog.mode, "planning");
            assert.equal(f.dialog.panelOpen, true);
        };
        await send();
        assert.equal(f.confirmed.length, 0);
        f.cancelTask();
        assert.deepEqual(f.noticesCleared, ["ai-task-preview"]);
        assert.equal(f.dialog.plan, null);
        assert.equal(f.dialog.panelOpen, false);
        await f.confirmPlan();
        assert.equal(f.confirmed.length, 0);
        await send();
        f.record = { status: "COMPLETED", steps: [{ status: "COMPLETED" }] };
        f.notices.length = 0;
        await f.confirmPlan();
        assert.deepEqual(f.confirmed, [{ id: "p1" }]);
        assert.equal(f.dialog.panelOpen, false);
        assert.match(f.dialog.executionReceipt.summary, /执行完成.*1\/1/);
        assert.equal(f.notices.length, 0);
        assert.equal(f.noticesCleared.length, 3); // cancel, start confirmation, then finish
        assert.deepEqual(f.refreshed, [f.record]);
        if (mode === "chat") assert.equal(f.dialog.chatTurns[0].receipt, f.dialog.executionReceipt);
        await send();
        f.record = { status: "FAILED_ROLLED_BACK", steps: [{ status: "FAILED", message: "合成路径冲突" }] };
        await f.confirmPlan();
        assert.match(f.dialog.executionReceipt.summary, /合成路径冲突/);
        assert.equal(f.dialog.panelOpen, false);
        await send();
        f.confirmError = "确认连接中断";
        await f.confirmPlan();
        assert.match(f.dialog.executionReceipt.summary, /未能确认执行结果.*历史/);
        await f.confirmPlan();
        assert.equal(f.confirmed.length, 3);
    });
}

test("关闭独立计划时聊天仍能确认写入动作，无直接执行或完成弹出", async () => {
    const f = fixture();
    f.nodes.composerInput.value = "创建目录";
    const actions = [{ moduleId: "module_fs", actionId: "fs.mkdir", arguments: { path: "合成目录" } }];
    f.answers.push({ kind: "ACTIONS", highestRisk: "WRITE", actions, requestId: "t1" });
    await f.submitGoal(undefined, { asTask: true });
    assert.equal(f.dialog.plan.steps[0].title, "创建目录");
    assert.equal(f.confirmed.length, 0);
    f.record = { status: "COMPLETED", steps: [] };
    await f.confirmPlan();
    assert.deepEqual(f.confirmed, [{ actions, memoryTurn: "t1" }]);
    assert.equal(f.dialog.panelOpen, false);
    assert.equal(f.dialog.mode, "chatting");
});

test("只有执行中的交互有浮动进度，执行终态侧栏不从 settled 生成气泡", async () => {
    const popover = section("    function showProgressPopover", "    function hideProgressPopover");
    assert.match(popover, /dialog.mode !== "running"/);
    assert.doesNotMatch(popover, /"completed"/);
    const app = await readFile(new URL("../src/app.js", import.meta.url), "utf8");
    const settled = app.indexOf('if (phase === "settled")');
    assert.ok(settled > 0);
    assert.match(app.slice(settled, settled + 170), /aiModuleActivities\.delete\(moduleId\);[\s\S]*?return;/);
    assert.match(source, /phase: "settled"/);
});

test("模块快捷入口在聊天中预填任务，不提交、不强制切换模式", () => {
    const action = section("        openWithText(", "        destroy(");
    const nodes = { composerInput: { value: "", setSelectionRange() {} } };
    const dialog = { enabled: true, conversationMode: "chat", chatTaskConversationId: "old", busy: false };
    let opened = 0;
    const memoryContexts = new Map([["chat-task", { scope: "old" }], ["chat", {}]]);
    const injected = new Function("dialog", "nodes", "memoryContexts", "clearPlan", "openComposer", "updateChatTaskControls",
        "return {" + action + "};");
    const modal = injected(dialog, nodes, memoryContexts, () => {}, () => { opened++; }, () => {});
    modal.openWithText("检查合成文件");
    assert.equal(dialog.conversationMode, "chat");
    assert.equal(dialog.chatTaskDraft, true);
    assert.equal(dialog.chatTaskConversationId, "");
    assert.equal(memoryContexts.has("chat-task"), false);
    assert.equal(memoryContexts.has("chat"), true);
    assert.equal(nodes.composerInput.value, "检查合成文件");
    assert.equal(opened, 1);
});

test("新对话清空任务和聊天后一定恢复可输入态，不丢失失败前的会话", async () => {
    for (const reject of [false, true]) {
        const dialog = {
            busy: false, requestGeneration: 2, chatConversationId: "old", chatTaskConversationId: "task",
            chatTaskAwaitingReply: true, chatTaskDraft: true, chatTurns: [{}], plan: { planId: "preview" }
        };
        const nodes = { composerInput: { value: "保留原草稿" } };
        const scopes = new Map([["chat", {}], ["chat-task", {}]]);
        const modes = [];
        let clearedPlans = 0;
        const create = new Function("dialog", "nodes", "memoryContexts", "attachments", "resetChat",
            "clearPlan", "switchConversationMode", "updateSurfaces",
            section("    async function startNewChat(", "    function openComposer(") + "return startNewChat;");
        const start = create(dialog, nodes, scopes, { clear() {}, pending: () => false },
            async id => {
                assert.equal(id, "old");
                if (reject) throw new Error("模拟重置失败");
            },
            () => { dialog.requestGeneration++; dialog.plan = null; clearedPlans++; },
            mode => modes.push(mode), () => {});
        await start();
        assert.equal(dialog.busy, false);
        assert.deepEqual(modes, ["chat"]);
        assert.equal(clearedPlans, reject ? 0 : 1);
        assert.equal(dialog.chatConversationId, reject ? "old" : "");
        assert.equal(nodes.composerInput.value, reject ? "保留原草稿" : "");
        assert.equal(scopes.has("chat-task"), reject);
    }
});
