import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const dialog = await readFile(new URL("../src/ai-dialog.js", import.meta.url), "utf8");
const css = await readFile(new URL("../../../themes/living-chronicle/workspace.css", import.meta.url), "utf8");

const part = (start, finish) => {
    const a = dialog.indexOf(start);
    const b = dialog.indexOf(finish, a + start.length);
    assert.ok(a >= 0 && b > a);
    return dialog.slice(a, b);
};

test("首页星盘的常态动效只随舞台挂载，不跟输入或请求状态重建", () => {
    const attrs = new Set();
    const style = { removeProperty() {} };
    const plan = { style, contains: () => false };
    const workspaceView = {
        slot: { append() {}, style },
        stage: {
            setAttribute(name) { attrs.add(name); },
            removeAttribute(name) { attrs.delete(name); },
            hasAttribute(name) { return attrs.has(name); }
        }
    };
    const state = { enabled: true, busy: false };
    const input = { value: "", focus() {} };
    const bindings = {
        workspaceView, dialog: state, nodes: { plan, progress: { style }, composer: { style, removeAttribute() {} }, composerInput: input },
        dock: { dataset: {} }, dockParent: { insertBefore() {} }, dockNext: null,
        workspaceFlight: null, workspaceComposerResize: null,
        document: { documentElement: { dataset: { motion: "minimal" } } },
        cancelWorkspaceFlight() {}, stopDockMorph() {}, setSnapTargetState() {}, moveComposerIcon() {}, renderAll() {}
    };
    const exec = new Function(...Object.keys(bindings), "let workspace, workspaceAnchorChanged, workspaceBackdropViewport;\n"
        + part("    function setWorkspace(", "    function leaveWorkspaceTheme(")
        + "return { attach: () => setWorkspace(workspaceView), detach: () => setWorkspace(null) };");
    const ui = exec(...Object.values(bindings));
    ui.attach();
    assert.ok(attrs.has("data-idle"));
    input.value = "草稿";
    state.busy = true;
    ui.attach(); // 同一舞台重新渲染不重置挂载或动画状态。
    assert.ok(attrs.has("data-idle"));
    ui.detach();
    assert.equal(attrs.has("data-idle"), false);
    assert.doesNotMatch(dialog, /(?:toggleAttribute|removeAttribute)\("data-idle".*(?:busy|input)|workspaceComposing|syncWorkspaceDial/);
});

test("首页计划和回复共享表单上沿锚点，并为滚动留出安全空间", () => {
    let formTop = 600;
    const vars = {};
    const widths = [];
    const state = { panelWidth: 460, mode: "chatting" };
    const bindings = {
        workspace: { slot: { parentElement: { getBoundingClientRect: () => ({ top: 70 }) } } },
        dock: { getBoundingClientRect: () => ({ top: formTop - 56, bottom: formTop + 54, width: 410, height: 110 }) },
        nodes: { composerForm: { getBoundingClientRect: () => ({ top: formTop }) },
            progress: { style: { setProperty(name, value) { vars[name] = value; } } },
            plan: { style: { set width(s) { widths.push(s); }, setProperty(name, value) { vars[name] = value; } } } },
        dialog: state,
        cssPixels: Number.parseFloat,
        getComputedStyle: () => ({ getPropertyValue: () => "4px" }),
        fitWorkspaceComposer() {},
        fitWorkspaceBackdrop() {},
        syncPanelResizeControl() {}
    };
    const exec = new Function(...Object.keys(bindings),
        part("    function fitWorkspaceResultPanel(", "    // 自由位置在写入前")
        + "return updateExpandedGeometry;");
    const layout = exec(...Object.values(bindings));
    layout();
    assert.equal(vars["--chronicle-result-room"], "518px");
    assert.equal(vars["--chronicle-result-tail"], "54px");
    assert.equal(vars["--chronicle-progress-room"], "462px");
    assert.equal(widths[0], "410px");
    formTop = 195;
    state.mode = "planning";
    layout();
    assert.equal(vars["--chronicle-result-room"], "113px");
    assert.equal(vars["--chronicle-result-tail"], "54px");
});

test("空聊天不会遮住切换行，独立 AI 球及已有回复的打开方式不变", () => {
    const stub = { busy: false, chatEnabled: true, settings: { configured: true }, chatTurns: [], chatError: "" };
    const captures = [];
    const fn = new Function("dialog", "getWorkspace", "setState", "clearPlan", "expireChatContext", "nodes",
        "let workspace;\n" + part("    function switchConversationMode(", "    async function submitChatMessage(")
        + "return mode => { workspace = getWorkspace(); switchConversationMode(mode); };");
    let workspace = {};
    const switchMode = fn(stub, () => workspace, value => captures.push(value), () => {}, () => {}, {});
    switchMode("chat");
    assert.equal(captures.at(-1).panelOpen, false);
    stub.chatTurns.push({ reply: "响应" });
    switchMode("chat");
    assert.equal(captures.at(-1).panelOpen, true);
    switchMode("task");
    assert.equal(captures.at(-1).panelOpen, false);
    workspace = null;
    stub.chatTurns.length = 0;
    switchMode("chat");
    assert.equal(captures.at(-1).panelOpen, true);
});

test("覆盖和按钮反馈限在主题首页，聊天记录在布局更新后滚到最新回复", () => {
    const prefix = 'html[data-theme="living-chronicle"] .ai-dock[data-workspace]';
    assert.ok(css.includes(prefix + " .ai-plan-panel {\n        position: absolute;"));
    assert.ok(css.includes("inset: auto 0 calc(var(--chronicle-result-tail, 100%) + var(--space-1));"));
    assert.ok(css.includes(prefix + '[data-mode="chatting"] .ai-plan-list {\n        min-height: 0;\n        overflow-y: auto;'));
    assert.ok(css.includes("#ai-mode-task, #ai-mode-chat, #ai-workspace-result\n    ):is(:hover, :focus-visible):not(:disabled)"));
    assert.ok(css.includes(prefix + '[data-panel="open"] :is(\n        .ai-composer__toolbar,'));
    assert.match(dialog, /control\.inert = Boolean\(workspace && planOpen\)/);
    assert.match(dialog, /&& !\(workspace && memoryPending\)/);
    assert.match(dialog, /workspaceResult\.hidden = planOpen \|\| memoryPending[\s\S]*?workspaceResultAvailable/);
    assert.match(dialog, /const workspaceResultAvailable = workspace &&/);
    assert.match(dialog, /if \(workspace && dialog\.mode === "chatting" && nodes\.planList\.childElementCount\)/);
    assert.ok(css.includes("html[data-theme=\"living-chronicle\"] .ai-dock[data-workspace]:not([data-mode=\"chatting\"]) .ai-plan-panel__head {\n        position: sticky;"));
    const render = part("    function renderChat(", "    function renderPlan(");
    assert.match(render, /updateSurfaces\(\);\s*nodes\.planList\.scrollTop = nodes\.planList\.scrollHeight;/);
});

test("原始底图取景在多轮长短任务中不随布局高度变化，改窗口才重算", () => {
    const applied = new Map();
    let currentHeight = 778;
    let formTop = 681;
    let composerLift = 0;
    const document = { documentElement: { clientHeight: 810 } };
    const surface = {
        clientWidth: 1321,
        getBoundingClientRect: () => ({ top: 16, height: currentHeight }),
        style: { setProperty(name, value) { applied.set(name, value); } }
    };
    const workspace = {
        slot: {
            parentElement: surface,
            style: { getPropertyValue: () => String(composerLift) },
            getBoundingClientRect: () => ({ top: formTop - 63 })
        },
        stage: { getBoundingClientRect: () => ({ top: 26, height: 758 }) }
    };
    const nodes = { composerForm: { getBoundingClientRect: () => ({ top: formTop }) } };
    const styles = n => n === surface ? { minHeight: (document.documentElement.clientHeight - 32) + "px", paddingBottom: "0" }
        : { minHeight: "48px" };
    const build = new Function("workspace", "document", "window", "nodes", "getComputedStyle", "cssPixels",
        "let workspaceBackdropViewport = '';\n" + part("    function fitWorkspaceBackdrop(", "    // 计划与回复都贴在") + "return fitWorkspaceBackdrop;");
    const size = build(workspace, document, { scrollY: 0 }, nodes, styles, Number.parseFloat);
    size();
    assert.equal(applied.get("--chronicle-backdrop-size"), "max(100%, " + 778 * 16 / 9 + "px) auto");
    for (let i = 0; i < 8; i += 1) {
        currentHeight += 62;
        formTop -= i;
        composerLift += i;
        size();
        assert.equal(applied.get("--chronicle-backdrop-size"), "max(100%, " + 778 * 16 / 9 + "px) auto");
    }
    document.documentElement.clientHeight = 648;
    surface.clientWidth = 1060;
    formTop = 563;
    composerLift = 0;
    size();
    assert.equal(applied.get("--chronicle-backdrop-size"), "max(100%, " + 616 * 16 / 9 + "px) auto");
});

test("定位计划内的确认控件只滚动结果卡，不调用页面滚动", () => {
    const pane = {
        scrollTop: 0,
        getBoundingClientRect: () => ({ top: 100, bottom: 300 })
    };
    const make = new Function("nodes", part("    function revealWorkspacePlanControl(", "    function cancelWorkspaceFlight(")
        + "return revealWorkspacePlanControl;");
    const bringIntoView = make({ plan: pane });
    bringIntoView({ getBoundingClientRect: () => ({ top: 312, bottom: 352 }) });
    assert.equal(pane.scrollTop, 56);
    bringIntoView({ getBoundingClientRect: () => ({ top: 135, bottom: 165 }) });
    assert.equal(pane.scrollTop, 56);
    bringIntoView({ getBoundingClientRect: () => ({ top: 94, bottom: 130 }) });
    assert.equal(pane.scrollTop, 46);
    assert.match(dialog, /focus\.focus\(\{ preventScroll: true \}\);\s+if \(workspace && nodes\.plan\.contains\(focus\)\) revealWorkspacePlanControl\(focus\)/);
});

test("背景图、透明备用盘面和进度层都不会制造假的页面高度", async () => {
    const motion = await readFile(new URL("../../../themes/living-chronicle/motion.css", import.meta.url), "utf8");
    assert.match(motion, /\.chronicle-dial:has\(\.chronicle-dial__original\)::after\s*\{[^}]*background-image: none;[^}]*width: 0;[^}]*height: 0;/);
    assert.match(motion, /animation: living-chronicle-ring/);
    assert.match(css, /center top \/ var\(--chronicle-backdrop-size, cover\)/);
    assert.match(css, /@supports \(bottom: anchor\(top\)\)[\s\S]+?bottom: calc\(anchor\(top\) \+ var\(--space-1\)\);/);
    assert.match(css, /\.ai-dock\[data-workspace\] \.ai-progress-popover \{\s*position: absolute;/);
});

test("众生行记收起态隐藏整行模式按钮，但保留展开所需的占位", () => {
    const rule = css.match(/html\[data-theme="living-chronicle"\] \.ai-dock\[data-workspace\] :is\(\.ai-composer__toolbar, \.chronicle-composer-meta\) \{([^}]+)\}/);
    assert.ok(rule);
    assert.match(rule[1], /visibility: var\(--chronicle-meta-visibility, hidden\);/);
    assert.doesNotMatch(rule[1], /display:|height:|position:/);
    assert.match(css, /--chronicle-meta-visibility:\s*visible;/);
    assert.match(css, /\[data-panel="open"\][^{}]+\.ai-composer__toolbar[^{}]+\{\s*visibility: hidden;/);
});
