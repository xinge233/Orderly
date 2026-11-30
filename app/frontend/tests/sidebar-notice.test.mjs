import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
    clampSidebarNoticeRect,
    normalizeSidebarNoticeOptions,
    SIDEBAR_NOTICE_LIMITS
} from "../src/sidebar-notice.js";

test("sidebar notice normalizes module-owned body and actions", () => {
    const body = () => {};
    const onSelect = () => {};
    const notice = normalizeSidebarNoticeOptions("module_demo", "演示模块", {
        key: "refresh-result",
        title: "资料已刷新",
        mode: "transient",
        durationMs: 3200,
        width: 420,
        height: 280,
        renderBody: body,
        actions: [{ id: "open", label: "打开", onSelect, closeOnSelect: true }]
    });

    assert.equal(notice.key, "refresh-result");
    assert.equal(notice.mode, "transient");
    assert.equal(notice.durationMs, 3200);
    assert.equal(notice.renderBody, body);
    assert.equal(notice.actions[0].onSelect, onSelect);
    assert.equal(notice.actions[0].closeOnSelect, true);
});

test("sidebar notice clamps module size and duration to framework safety bounds", () => {
    assert.equal(SIDEBAR_NOTICE_LIMITS.minDurationMs, 300);
    const notice = normalizeSidebarNoticeOptions("module_demo", "演示", {
        mode: "transient",
        durationMs: 1,
        width: 5000,
        height: 1,
        renderBody: () => {}
    });

    assert.equal(notice.width, SIDEBAR_NOTICE_LIMITS.maxWidth);
    assert.equal(notice.height, SIDEBAR_NOTICE_LIMITS.minHeight);
    assert.equal(notice.durationMs, SIDEBAR_NOTICE_LIMITS.minDurationMs);
});

test("sidebar notice rejects duplicate actions and missing body", () => {
    assert.throws(() => normalizeSidebarNoticeOptions("module_demo", "演示", {
        actions: []
    }), /renderBody/);
    assert.throws(() => normalizeSidebarNoticeOptions("module_demo", "演示", {
        renderBody: () => {},
        actions: [
            { id: "same", label: "一", onSelect: () => {} },
            { id: "same", label: "二", onSelect: () => {} }
        ]
    }), /重复/);
});

test("sidebar notice rectangle anchors right of module row and stays in viewport", () => {
    const right = clampSidebarNoticeRect({
        anchor: { left: 0, top: 120, right: 272, bottom: 168 },
        viewportWidth: 1280,
        viewportHeight: 800,
        width: 360,
        height: 260,
        cascade: 1
    });
    assert.equal(right.left, 284);
    assert.equal(right.top, 130);

    const clamped = clampSidebarNoticeRect({
        anchor: { left: 0, top: 760, right: 272, bottom: 808 },
        viewportWidth: 640,
        viewportHeight: 420,
        width: 960,
        height: 900,
        cascade: 2
    });
    assert.equal(clamped.width, 624);
    assert.equal(clamped.height, 404);
    assert.equal(clamped.left, 8);
    assert.equal(clamped.top, 8);
});

test("framework exposes runtime notice capability and top-level layer", async () => {
    const app = await readFile(new URL("../src/app.js", import.meta.url), "utf8");
    const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
    const css = await readFile(new URL("../styles/app.css", import.meta.url), "utf8");
    const controller = await readFile(new URL("../src/sidebar-notice.js", import.meta.url), "utf8");

    assert.match(app, /context\.sidebarNotice|sidebarNotice: Object\.freeze/);
    assert.match(app, /sidebarNoticeController\?\.positionAll\(\)/);
    assert.match(html, /id="module-sidebar-notice-layer"/);
    assert.match(css, /\.module-sidebar-notice-layer/);
    assert.match(app, /onChange: reconcileDesktopSidebarForNoticeChange/);
    assert.match(controller, /onChange\?: \(\) => void/);
    assert.match(controller, /function notifyStateChange\(\)/);
    assert.match(controller, /notifyStateChange\(\);/);
    assert.match(controller, /pointerenter", pause/);
    assert.match(controller, /focusin", focusIn/);
});

test("collapsed desktop sidebar keeps notices inside the 72px rail anchor", async () => {
    const controller = await readFile(new URL("../src/sidebar-notice.js", import.meta.url), "utf8");

    assert.match(controller, /new MutationObserver\(schedulePosition\)/);
    assert.match(controller, /attributeFilter: \["class"\]/);
    assert.match(controller, /!sidebar\.classList\.contains\("is-expanded"\)/);
    assert.match(controller, /getPropertyValue\("--sidebar-width"\)/);
    assert.match(controller, /Math\.min\(anchorRect\.right, fallback\.left \+ railWidth\)/);
    assert.match(controller, /sidebarObserver\.disconnect\(\)/);
});
