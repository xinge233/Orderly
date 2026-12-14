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
    const adjust = runInNewContext(
        "let volumeDraft, volumeHintTimer, volumeTimer, volumeVersion = 0;\n" + change + "\nadjustVolume", {
            snapshot: host, titleBox, volumeStatus, VOLUME_STEP: 5, VOLUME_SAVE_DELAY_MS: 180,
            syncVolume() {},
            setTimeout(fn) { timers.add(fn); return fn; },
            clearTimeout(fn) { timers.delete(fn); },
            async preferences({ volume }) { saves.push(volume); host.preferences.volume = volume; return true; }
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
    hide();
    assert.equal(titleBox.dataset.volume, undefined);
    assert.match(source, /volumeStatus\.setAttribute\("role", "status"\)/);
    assert.match(source, /!popover\.matches\(":hover, :focus-within"\)/);
});
