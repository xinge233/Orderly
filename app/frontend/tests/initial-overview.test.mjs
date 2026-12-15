import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createNavigationSequencer } from "../src/navigation.js";
import { reconcileAppliedTheme } from "../src/settings.js";

const source = await readFile(new URL("../src/app.js", import.meta.url), "utf8");
function section(start, end) {
    const from = source.indexOf(start);
    const to = source.indexOf(end, from);
    assert.ok(from >= 0 && to > from);
    return source.slice(from, to);
}

// 执行实际的设置、导航和首次总览逻辑；替身只控制主题资源返回顺序和记录绘制结果。
function fixture() {
    const main = { dataset: { motionState: "loading" }, innerHTML: "准备中", removeAttribute() {} };
    const document = { documentElement: { dataset: {} }, querySelector: key => key === "#main-content" ? main : null };
    const requests = [], draws = [];
    const themeManager = {
        apply: () => new Promise((resolve) => requests.push((id) => {
            if (id) document.documentElement.dataset.theme = id;
            resolve(id ? { id, schemaVersion: 1 } : null);
        }))
    };
    const noop = () => {};
    const bindings = {
        document, createNavigationSequencer, reconcileAppliedTheme, themeManager,
        state: { activeView: "overview", themes: [] }, CHRONICLE_THEME: "living-chronicle",
        aiDialog: null, syncSettingControls: noop, syncAiIconPreviews: noop, renderNavigation: noop,
        closeMobileNav: noop, applyThemeAiIcons: noop, updateSettingsStatus: noop, showThemeSwitchAlert: noop,
        moduleForView: noop, buildViewSource: noop, loadOverviewCounts: noop,
        chronicleViewTransition: { cancel: noop, run: (_, update) => update() },
        loadHistory() { draws.push("history"); },
        renderOverview() { draws.push(document.documentElement.dataset.theme || "fallback"); },
        renderLoadError(error) { throw error; }
    };
    const logic = section("const navigationSequencer =", "const NAV_DRAG_HOLD_MS")
        + section("function applySettings(", "function applyThemeAiIcons(")
        + section("async function navigate(", "function focusViewHeading(")
        + section("let overviewOpeningEntrancePending", "function renderOverview(");
    const build = new Function(...Object.keys(bindings), logic + [
        'const settings = { motion: "gentle", theme: "" };',
        'const settingsStore = { getSnapshot: () => settings, update: (patch) => applySettings(Object.assign(settings, patch)) };',
        'return { navigate, select: (theme) => settingsStore.update({ theme }) };'
    ].join("\n"));
    return { ...build(...Object.values(bindings)), main, draws, requests };
}

test("首次总览保留准备页，主题就绪后只绘制一次指定首页", async () => {
    for (const id of ["living-chronicle", "paper"]) {
        const ui = fixture();
        ui.select(id);
        const done = ui.navigate("overview");
        assert.equal(ui.main.innerHTML, "准备中");
        assert.deepEqual(ui.draws, []);
        ui.requests[0](id);
        await done;
        assert.deepEqual(ui.draws, [id]);
    }
});

test("主题加载中可立即切换页面，迟到的首页不覆盖主动导航", async () => {
    const ui = fixture();
    ui.select("living-chronicle");
    const home = ui.navigate("overview");
    await ui.navigate("history");
    assert.deepEqual(ui.draws, ["history"]);
    ui.requests[0]("living-chronicle");
    await home;
    assert.deepEqual(ui.draws, ["history"]);
});

test("同一主题的过期响应不能放行首页或误触发回退", async () => {
    const ui = fixture();
    ui.select("living-chronicle");
    const done = ui.navigate("overview");
    ui.select("living-chronicle");
    ui.requests[0](null);
    await new Promise(setImmediate);
    assert.equal(ui.requests.length, 2);
    assert.deepEqual(ui.draws, []);
    ui.requests[1]("living-chronicle");
    await done;
    assert.deepEqual(ui.draws, ["living-chronicle"]);
});

test("首次主题失败，等回退选择完成后再显示安全外观", async () => {
    const ui = fixture();
    ui.select("living-chronicle");
    const done = ui.navigate("overview");
    ui.requests[0](null);
    await new Promise(setImmediate);
    assert.deepEqual(ui.draws, []);
    ui.requests[1](null);
    await done;
    assert.deepEqual(ui.draws, ["fallback"]);
});
