import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

import { OrderlyApi } from "../src/api.js";
import { normalizeBuildSettings } from "../src/settings.js";

test("build setting normalization accepts only the host-supported range", () => {
    assert.deepEqual(normalizeBuildSettings({
        maxParallel: 3,
        minimum: 1,
        maximum: 4
    }), {
        maxParallel: 3,
        minimum: 1,
        maximum: 4
    });
    assert.deepEqual(normalizeBuildSettings({
        maxParallel: 9,
        minimum: 1,
        maximum: 4
    }, 2), {
        maxParallel: 2,
        minimum: 1,
        maximum: 4
    });
});

test("API client updates build concurrency with an explicit action header", async () => {
    let captured;
    const api = new OrderlyApi({
        fetchImpl: async (url, options) => {
            captured = { url, options };
            return new Response(JSON.stringify({
                maxParallel: 3,
                minimum: 1,
                maximum: 4
            }), {
                status: 200,
                headers: { "Content-Type": "application/json" }
            });
        }
    });

    const result = await api.setBuildConcurrency(3);

    assert.equal(captured.url, "/api/system/build-settings");
    assert.equal(captured.options.method, "PUT");
    assert.equal(captured.options.headers["X-Orderly-Action"], "update-build-settings");
    assert.deepEqual(JSON.parse(captured.options.body), { maxParallel: 3 });
    assert.equal(result.maxParallel, 3);
});

test("system settings render a host-backed 1-4 build concurrency control", async () => {
    const app = await readFile(new URL("../src/app.js", import.meta.url), "utf8");
    const appCss = await readFile(new URL("../styles/app.css", import.meta.url), "utf8");

    assert.match(app, /模块构建并发/);
    assert.match(app, /api\.setBuildConcurrency\(value\)/);
    assert.match(app, /state\.buildSettings\.minimum/);
    assert.match(app, /state\.buildSettings\.maximum/);
    assert.match(app, /segmented segmented--four/);
    assert.match(appCss, /\.segmented--four\s*\{[\s\S]*?repeat\(4, minmax\(0, 1fr\)\)/);
});

async function concurrencyFixture() {
    const source = await readFile(new URL("../src/app.js", import.meta.url), "utf8");
    const implementation = source.match(/async function persistBuildConcurrency\([^]*?\n\}/)[0];
    const result = {};
    result.promise = new Promise((resolve, reject) => {
        result.resolve = resolve;
        result.reject = reject;
    });
    const state = {
        settingsSection: "system", buildSettings: normalizeBuildSettings({ maxParallel: 2 }),
        buildSettingsLoading: false, buildSettingsSaving: false
    };
    const feedback = [];
    const dialog = { open: true };
    const field = { setAttribute() {}, removeAttribute() {}, querySelector() { return null; } };
    const controls = [1, 2, 3, 4].map((value) => ({
        value: String(value), checked: value === 3, disabled: false,
        closest: () => field,
        focus() { document.activeElement = this; }
    }));
    const document = {
        activeElement: controls[2],
        querySelector: (selector) => selector === "#settings-dialog" ? dialog : null,
        querySelectorAll: () => state.settingsSection === "system" ? controls : []
    };
    const save = runInNewContext("(" + implementation + ")", {
        state, document, normalizeBuildSettings,
        api: { setBuildConcurrency: () => result.promise },
        errorMessage: (error) => error.message,
        setSettingsStatus: (message, options) => feedback.push({ message, error: options?.error })
    });
    const pending = save(3, controls[2]);
    const selected = () => controls.filter((radio) => radio.checked).map((radio) => radio.value);
    return { state, result, feedback, dialog, document, controls, selected, pending };
}

test("saving concurrency keeps the focused control and announces the confirmed value in place", async () => {
    const f = await concurrencyFixture();
    assert.deepEqual(f.controls.map((radio) => radio.disabled), [true, true, false, true]);
    f.result.resolve({ maxParallel: 3 });
    await f.pending;
    assert.deepEqual(f.selected(), ["3"]);
    assert.equal(f.document.activeElement, f.controls[2]);
    assert.ok(f.controls.every((radio) => !radio.disabled));
    assert.equal(f.feedback.length, 2);
    assert.deepEqual(f.feedback.at(-1), { message: "模块构建并发已设置为 3。", error: false });
});

test("rejected or invalid build settings restore the entire radio group and its keyboard focus", async () => {
    for (const reason of ["rejected", "invalid"]) {
        const f = await concurrencyFixture();
        if (reason === "rejected") f.result.reject(new Error("服务暂不可用"));
        else f.result.resolve({ maxParallel: 9 });
        await f.pending;
        assert.deepEqual(f.selected(), ["2"]);
        assert.equal(f.document.activeElement, f.controls[1]);
        assert.equal(f.state.buildSettingsSaving, false);
        assert.ok(f.controls.every((radio) => !radio.disabled));
        assert.equal(f.feedback.at(-1).error, true);
        assert.match(f.feedback.at(-1).message, /服务暂不可用|未收到有效并发数/);
    }
});

test("late build responses do not move focus or replace the status of a closed or different section", async () => {
    for (const leave of ["close", "switch", "tab"]) {
        const f = await concurrencyFixture();
        const other = {};
        f.document.activeElement = other;
        if (leave === "close") f.dialog.open = false;
        if (leave === "switch") f.state.settingsSection = "appearance";
        f.result.resolve({ maxParallel: 4 });
        await f.pending;
        assert.equal(f.document.activeElement, other);
        assert.equal(f.state.buildSettings.maxParallel, 4);
        assert.equal(f.feedback.length, leave === "tab" ? 2 : 1);
        if (leave === "tab") assert.deepEqual(f.selected(), ["4"]);
    }
});
