import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { buildExecutionReceipt } from "../src/ai-dialog.js";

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
        buildExecutionReceipt,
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

const imported = {
    status: "COMPLETED", title: "从授权目录导入原件",
    message: "已将《2026 高数期末 A 卷.pdf》复制导入「高数」，原件已保留。",
    arguments: { title: "并非文件名", path: "机密目录/原件.pdf" },
    output: { originalIdentity: "仅供回滚", storagePath: "不要曝光" },
    snapshot: { content: "私密正文" }
};

test("单步最终回复只用已完成动作的摘要，不从提案、原始输出或快照猜细节", () => {
    const receipt = buildExecutionReceipt({ status: "COMPLETED", steps: [imported] });
    assert.deepEqual(receipt, { status: "completed", summary: imported.message });
    for (const message of ["", null, { title: "无效" }, '{"content":"私密正文"}', "故障\n另起一行",
        "位于 D:\\private\\file", "位置：/Users/private/file", "文件位于/home/name/secret", "file:///tmp/notes", "\\private\\raw", "\\\\host\\share", "apiKey=xyz", "Bearer abc",
        "a".repeat(401)]) {
        const result = buildExecutionReceipt({ status: "COMPLETED", steps: [{ ...imported, message }] });
        assert.equal(result.summary, "已完成「从授权目录导入原件」。");
    }
});

test("多个动作按实际执行顺序说明，长计划有界；仅部分完成时不声称其余动作成功", () => {
    const scheduled = { status: "COMPLETED", message: "已创建日程：复习" };
    const steps = [imported, scheduled];
    const result = buildExecutionReceipt({ status: "COMPLETED", steps });
    assert.match(result.summary, /2\/2.*A 卷\.pdf.*高数.*保留；已创建日程：复习。$/);
    assert.match(buildExecutionReceipt({ status: "COMPLETED", steps: [...steps, ...steps] }).summary, /其余 1 个动作见历史/);
    const partial = buildExecutionReceipt({ status: "PARTIAL", steps: [imported, { status: "FAILED", message: "同名冲突" }] });
    assert.equal(partial.status, "failed");
    assert.match(partial.summary, /仅部分完成.*1\/2.*A 卷\.pdf.*同名冲突/);
});

test("已回滚、回滚失败、取消或状态矛盾时，不能把保留在执行记录里的旧消息当作成功", () => {
    const failed = { status: "FAILED", message: "目标已被占用" };
    const undone = { ...imported, status: "ROLLED_BACK" };
    const results = [
        ["FAILED_ROLLED_BACK", [undone, failed], /执行失败，已回滚 1 个动作。原因：目标已被占用/],
        ["FAILED_PARTIALLY_ROLLED_BACK", [undone, { status: "ROLLBACK_FAILED", message: "回退冲突" }], /回滚未全部成功.*回退冲突/],
        ["ROLLED_BACK", [undone], /已回滚/],
        ["CANCELLED", [{ ...imported, status: "WAITING" }], /任务已取消/],
        ["COMPLETED", [imported, { status: "RUNNING" }], /未能确认/],
        ["COMPLETED", [imported, failed], /未能确认.*目标已被占用/],
        ["FAILED", [failed], /执行失败.*目标已被占用/]
    ];
    for (const [status, steps, expected] of results) {
        const receipt = buildExecutionReceipt({ status, steps });
        assert.notEqual(receipt.status, "completed");
        assert.match(receipt.summary, expected);
        assert.doesNotMatch(receipt.summary, /原件已保留|复制导入|A 卷|执行完成/);
    }
});

test("直接动作和确认请求异常同样只展示安全的文字，不泄露宿主诊断位置", () => {
    const success = buildExecutionReceipt({ status: "COMPLETED", steps: [imported] }, { label: "AI 动作" });
    assert.equal(success.summary, imported.message);
    const failure = buildExecutionReceipt(null, { error: "拒绝访问 C:\\Users\\name\\私人文件.pdf" });
    assert.match(failure.summary, /未能确认执行结果.*历史/);
    assert.doesNotMatch(failure.summary, /Users|私人/);
});
