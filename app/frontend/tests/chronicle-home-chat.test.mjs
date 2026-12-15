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
        workspaceView, dialog: state, nodes: { plan, progress: { style }, composer: { style }, composerInput: input },
        dock: { dataset: {} }, dockParent: { insertBefore() {} }, dockNext: null,
        workspaceFlight: null, workspaceComposerResize: null,
        document: { documentElement: { dataset: { motion: "minimal" } } },
        cancelWorkspaceFlight() {}, stopDockMorph() {}, setSnapTargetState() {}, moveComposerIcon() {}, renderAll() {}
    };
    const exec = new Function(...Object.keys(bindings), "let workspace, workspaceAnchorChanged;\n"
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

test("聊天记录限高使用输入区到工作区上缘的净空间，任务面板不应用该限制", () => {
    let ceiling = null;
    let height = 570;
    const widths = [];
    const state = { panelWidth: 460, mode: "chatting" };
    const bindings = {
        workspace: { slot: { parentElement: { getBoundingClientRect: () => ({ top: 70 }) } } },
        dock: { getBoundingClientRect: () => ({ top: height, width: 410, height: 90 }) },
        nodes: { plan: { style: { set width(s) { widths.push(s); }, setProperty(name, value) {
            assert.equal(name, "--chronicle-chat-room");
            ceiling = value;
        } } } },
        dialog: state,
        cssPixels: Number.parseFloat,
        getComputedStyle: () => ({ getPropertyValue: () => "12px" }),
        fitWorkspaceComposer() {},
        syncPanelResizeControl() {}
    };
    const exec = new Function(...Object.keys(bindings),
        part("    function fitWorkspaceChatPanel(", "    // 自由位置在写入前")
        + "return updateExpandedGeometry;");
    const layout = exec(...Object.values(bindings));
    layout();
    assert.equal(ceiling, "480px");
    assert.equal(widths[0], "410px");
    height = 195;
    layout();
    assert.equal(ceiling, "105px");
    state.mode = "planning";
    height = 300;
    layout();
    assert.equal(ceiling, "105px");
});

test("上方定位和列表滚动只作用于众生行记主页聊天，布局先于滚至最新回复", () => {
    const prefix = 'html[data-theme="living-chronicle"] .ai-dock[data-workspace][data-mode="chatting"]';
    assert.ok(css.includes(prefix + " .ai-plan-panel {\n        position: absolute;\n        inset: auto 0 calc(100% + var(--space-3));"));
    assert.ok(css.includes(prefix + " .ai-plan-list {\n        min-height: 0;\n        overflow-y: auto;"));
    assert.match(dialog, /if \(workspace && dialog\.mode === "chatting" && nodes\.planList\.childElementCount\)/);
    const render = part("    function renderChat(", "    function renderPlan(");
    assert.match(render, /updateSurfaces\(\);\s*nodes\.planList\.scrollTop = nodes\.planList\.scrollHeight;/);
});
