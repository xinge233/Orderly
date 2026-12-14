import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const app = await readFile(new URL("../src/app.js", import.meta.url), "utf8");

function feedbackFixture() {
    const classes = new Set();
    const node = {
        dataset: {},
        classList: {
            add: (name) => classes.add(name), remove: (name) => classes.delete(name),
            toggle: (name, on) => on ? classes.add(name) : classes.delete(name)
        },
        replaceChildren(icon, label) {
            this.icon = icon;
            this.lastElementChild = label;
            this.updates++;
        },
        updates: 0
    };
    const timeouts = new Map();
    const api = runInNewContext(
        'let moduleBuildRefreshError = "";\n'
        + app.slice(app.indexOf("function hideToast("), app.indexOf("function errorMessage("))
        + "\n({ toast, reportBuildRefresh })", {
            icon: (name) => name,
            document: { querySelector: () => node },
            element: (tag, cls, text) => ({ textContent: text, setAttribute() {} }),
            window: {
                clearTimeout: (fn) => timeouts.delete(fn),
                setTimeout(fn, time) { timeouts.set(fn, time); return fn; }
            }
        }
    );
    return { node, classes, timeouts, ...api };
}

test("legacy module errors and host errors remain distinct from ordinary and successful notices", async () => {
    const f = feedbackFixture();
    for (const options of ["error", { error: true }]) {
        f.toast("操作失败", options);
        assert.equal(f.node.dataset.motionState, "error");
        assert.ok(f.classes.has("is-error"));
        assert.equal(f.node.icon.innerHTML, "alert");
    }
    f.toast("已保存", "success");
    assert.equal(f.node.dataset.motionState, "success");
    assert.equal(f.node.icon.innerHTML, "check-plain");
    assert.ok(!f.classes.has("is-error"));
    f.toast("正在刷新目录。");
    assert.equal(f.node.dataset.motionState, "info");
    assert.equal(f.node.icon.innerHTML, "info");
    assert.equal(f.timeouts.size, 1);
    const [original] = f.timeouts.keys();
    f.toast("正在刷新目录。");
    assert.equal(f.node.updates, 4);
    assert.ok(f.timeouts.has(original));
    const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
    assert.match(html, /id="toast" role="status" aria-live="polite"/);
});

test("background build polling announces each failure once and does not dismiss a newer message", () => {
    const f = feedbackFixture();
    f.reportBuildRefresh("暂时离线");
    const [hide] = f.timeouts.keys();
    hide();
    f.reportBuildRefresh("暂时离线");
    assert.equal(f.node.updates, 1);
    f.reportBuildRefresh("连接超时");
    assert.equal(f.node.updates, 2);
    f.toast("其他错误", { error: true });
    f.reportBuildRefresh("");
    assert.ok(f.classes.has("is-visible"));
    assert.equal(f.node.lastElementChild.textContent, "其他错误");
    f.reportBuildRefresh("暂时离线");
    assert.equal(f.node.updates, 4);
    f.reportBuildRefresh("");
    assert.ok(!f.classes.has("is-visible"));
    assert.equal(f.timeouts.size, 0);
});

test("music adjusts in place and announces only the settled value without a global success toast", async () => {
    const source = await readFile(new URL("../src/music-player.js", import.meta.url), "utf8");
    const change = source.slice(source.indexOf("function adjustVolume("), source.indexOf("function trackOperation("));
    const titleBox = { dataset: {} };
    const volumeStatus = { textContent: "" };
    const timers = new Set();
    const host = { preferences: { volume: 40 } };
    const saves = [];
    let allowed = true;
    const adjust = runInNewContext(
        "let volumeDraft, volumeHintTimer, volumeTimer, volumeVersion = 0;\n" + change + "\nadjustVolume", {
            snapshot: host, titleBox, volumeStatus, VOLUME_STEP: 5, VOLUME_SAVE_DELAY_MS: 180,
            syncVolume() {},
            setTimeout(fn) { timers.add(fn); return fn; },
            clearTimeout(fn) { timers.delete(fn); },
            async preferences({ volume }) {
                saves.push(volume);
                if (!allowed) return false;
                host.preferences.volume = volume;
                return true;
            }
        }
    );
    adjust(1);
    adjust(1);
    assert.equal(titleBox.dataset.volume, "音量 50%");
    assert.equal(volumeStatus.textContent, "");
    assert.equal(timers.size, 1);
    const [save] = timers;
    timers.delete(save);
    await save();
    assert.deepEqual(saves, [50]);
    assert.equal(volumeStatus.textContent, "音量 50%");
    const [hide] = timers;
    timers.delete(hide);
    hide();
    assert.equal(titleBox.dataset.volume, undefined);
    adjust(1);
    const [again] = timers;
    timers.delete(again);
    await again();
    allowed = false;
    adjust(1);
    const [failed] = timers;
    await failed();
    assert.equal(titleBox.dataset.volume, undefined);
    assert.equal(volumeStatus.textContent, "");
    assert.equal(host.preferences.volume, 55);
    assert.match(source, /volumeStatus\.setAttribute\("role", "status"\)/);
    assert.match(source, /!popover\.matches\(":hover, :focus-within"\)/);
});

function activityFixture(motion, desktop = true) {
    const timers = new Map();
    const nodes = new Set();
    const rect = () => ({ left: 0, right: 72, top: 12, height: 48, width: 72 });
    const put = (node) => nodes.add(node);
    const select = (cls) => [...nodes].find((node) => node.cls === cls);
    const button = {
        isConnected: true, dataset: { moduleId: "demo" }, append: put, getBoundingClientRect: rect,
        removeAttribute() { delete this.dataset.aiActivity; },
        querySelector: (selector) => selector === ".nav-copy strong" ? { textContent: "演示" }
            : desktop && selector === ".nav-ai-result" ? null : select(selector.slice(1))
    };
    const layer = { append: put, replaceChildren: () => nodes.clear() };
    const sidebar = { getBoundingClientRect: rect, classList: { contains: () => false } };
    const apply = runInNewContext(
        "const aiModuleActivities = new Map(); let aiModuleResultLayerBound = false;\n"
        + app.slice(app.indexOf("function clearAiModuleActivityTimers("), app.indexOf("async function navigate("))
        + "\napplyAiModuleActivity", {
            AI_MODULE_RESULT_HOLD_MS: 2800, AI_MODULE_RESULT_EXIT_MS: 180,
            AI_ANONYMOUS_STEP: Symbol("anonymous"), DESKTOP_SIDEBAR_QUERY: "desktop", icon: (name) => name,
            getComputedStyle: () => ({ getPropertyValue: () => "" }),
            document: {
                documentElement: { dataset: { motion } },
                querySelector: (s) => ({ "#nav-ai-result-layer": layer, "#sidebar": sidebar })[s],
                querySelectorAll(s) {
                    if (s.startsWith(".nav-item")) return [button];
                    if (!desktop && s === "#nav-ai-result-layer .nav-ai-result") return [];
                    return [...nodes].filter((node) => node.cls === "nav-ai-result");
                }
            },
            window: {
                setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
                clearTimeout: (fn) => timers.delete(fn),
                matchMedia: () => ({ matches: desktop }), addEventListener() {}
            },
            element: (_, cls, textContent) => ({
                cls, textContent, dataset: {}, style: {}, classList: new Set(),
                append(...children) { this.children = children; },
                addEventListener(type, fn) { this[type] = fn; },
                setAttribute(key, value) { this[key] = value; }, remove() { nodes.delete(this); }
            })
        }
    );
    return {
        emit: (phase, stepId = "a") => apply({ moduleId: "demo", phase, stepId }),
        tick(ms) {
            const [fn, duration] = timers.entries().next().value;
            assert.equal(duration, ms);
            timers.delete(fn);
            fn();
        },
        timers, nodes, get result() { return select("nav-ai-result"); },
        get progress() { return select("nav-ai-progress"); }
    };
}

test("导航结果原位淡出，失败不翻成成功，桌面和窄屏都不重复播报", () => {
    for (const desktop of [true, false]) {
        const f = activityFixture("gentle", desktop);
        f.emit("running");
        const progress = f.progress;
        f.emit("running", "b");
        f.emit("success");
        assert.equal(f.progress, progress);
        assert.equal(f.result, undefined);
        f.emit("failure", "b");
        const result = f.result;
        f.tick(2800);
        assert.equal(f.result, result);
        assert.ok(result.classList.has("is-leaving"));
        assert.equal(result.dataset.phase, "failure");
        assert.match(result.children[1].textContent, /失败/);
        result.transitionend({ target: result, propertyName: "left" });
        assert.equal(f.result, result);
        result.transitionend({ target: result, propertyName: "opacity" });
        assert.equal(f.nodes.size, 0);
        assert.equal(f.timers.size, 0);
    }
});

test("新调用打断旧退场；克制档可超时清理，关闭动效不多等退场时间", () => {
    const f = activityFixture("minimal");
    f.emit("success");
    f.tick(2800);
    const old = f.result;
    f.emit("running");
    old.transitioncancel({ target: old, propertyName: "opacity" });
    assert.ok(f.progress);
    f.emit("success");
    f.tick(2800);
    old.transitionend({ target: old, propertyName: "opacity" });
    assert.ok(f.result);
    f.tick(180);
    assert.equal(f.nodes.size, 0);
    const still = activityFixture("none");
    still.emit("failure");
    assert.ok(still.result);
    still.tick(2800);
    assert.equal(still.timers.size, 0);
    assert.equal(still.nodes.size, 0);
});

test("众生行记的成功轻摆等入场完成，从中性姿态接上", async () => {
    const css = await readFile(new URL("../../../themes/living-chronicle/motion.css", import.meta.url), "utf8");
    assert.match(css, /living-chronicle-nav-ai-result-sway var\(--duration-ai-activity\) var\(--ease-out\) var\(--duration-slow\) infinite/);
    assert.match(css, /@keyframes living-chronicle-nav-ai-result-sway\s*\{\s*0%,\s*100%\s*\{\s*translate: 0 0;\s*rotate: 0deg;/);
});

function switchFixture(key) {
    const section = key === "aiChatEnabled" ? "ai" : "system";
    const state = { settingsSection: section, [key]: false };
    const notices = [], statuses = [];
    const document = { body: {}, querySelector: (selector) => {
        if (selector === "#settings-dialog") return { open: true };
        if (selector === '#settings-panel input[data-setting-key="' + key + '"]' && state.settingsSection === section) {
            return document.control;
        }
        return null;
    } };
    const makeControl = () => ({
        dataset: { settingKey: key }, checked: true,
        set disabled(value) {
            this.locked = value;
            if (value && document.activeElement === this) document.activeElement = document.body;
        },
        setAttribute(name, value) { this[name] = value; },
        removeAttribute(name) { delete this[name]; },
        getAttribute(name) { return this[name]; },
        focus() { document.activeElement = this; }
    });
    const input = makeControl();
    document.control = document.activeElement = input;
    const result = {};
    result.promise = new Promise((resolve, reject) => {
        result.resolve = resolve;
        result.reject = reject;
    });
    const persist = runInNewContext(
        app.slice(app.indexOf("function beginSettingsSwitch("), app.indexOf("async function persistAiPlanFeature("))
        + app.match(/async function persistPlanningFeature\([^]*?\n\}/)[0]
        + "\n" + (section === "system" ? "persistPlanningFeature" : "persistAiChatFeature"), {
            state, document, aiDialog: null,
            api: { setPlanningEnabled: () => result.promise, setAiChatEnabled: () => result.promise },
            normalizePlanningFeature: (payload) => payload.planningEnabled,
            applyPlanningFeatureState: (enabled) => { state.planningEnabled = enabled; },
            errorMessage: (error) => error.message,
            setSettingsStatus: (text, options) => statuses.push({ text, error: options?.error }),
            toast: (text, options) => notices.push({ text, error: options?.error })
        }
    );
    const pending = persist(true, input);
    return { state, document, input, makeControl, result, pending, notices, statuses };
}

test("普通开关只在设置内反馈；禁用期间 Tab 离开不会被抢回焦点", async () => {
    for (const key of ["planningEnabled", "aiChatEnabled"]) {
        const f = switchFixture(key);
        const other = {};
        assert.equal(f.input.locked, true);
        f.document.activeElement = other;
        f.result.resolve({ [key]: true });
        await f.pending;
        assert.equal(f.input.locked, false);
        assert.equal(f.state[key], true);
        assert.equal(f.document.activeElement, other);
        assert.equal(f.notices.length, 0);
        assert.match(f.statuses.at(-1).text, /开启/);
        const failure = switchFixture(key);
        failure.result.reject(new Error("暂不可用"));
        await failure.pending;
        assert.equal(failure.document.activeElement, failure.input);
        assert.equal(failure.input.checked, false);
        assert.equal(failure.statuses.at(-1).error, true);
        assert.match(failure.statuses.at(-1).text, /暂不可用/);
        assert.equal(failure.notices.length, 0);
    }
});

test("设置切页重建后恢复当前开关；旧页错误不覆盖新页状态", async () => {
    for (const key of ["planningEnabled", "aiChatEnabled"]) {
        const f = switchFixture(key);
        const current = f.makeControl();
        f.document.control = current;
        current.checked = false;
        current.disabled = true;
        f.result.resolve({ [key]: true });
        await f.pending;
        assert.equal(current.checked, true);
        assert.equal(current.locked, false);
        assert.notEqual(f.document.activeElement, f.input);
        const away = switchFixture(key);
        const count = away.statuses.length;
        away.state.settingsSection = "music";
        away.result.reject(new Error("无法保存"));
        await away.pending;
        assert.equal(away.statuses.length, count);
        assert.equal(away.notices.length, 1);
        assert.equal(away.notices[0].error, true);
    }
});
