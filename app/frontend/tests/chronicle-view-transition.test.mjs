import test from "node:test";
import assert from "node:assert/strict";
import { CHRONICLE_VIEW_DURATION, chronicleViewMask, chronicleViewStroke, createChronicleViewTransition } from "../src/chronicle-view-transition.js";

function cuts(mask) {
    return [...mask.matchAll(/(?:0|1|0\.\d+)\) ([\d.]+)%/g)].map(m => Number(m[1]));
}

test("the diagonal wipe starts each local fade when the edge crosses it", () => {
    assert.equal(CHRONICLE_VIEW_DURATION, 450);
    assert.deepEqual(cuts(chronicleViewMask(0, 1280, 720)), Array(11).fill(0));
    assert.deepEqual(cuts(chronicleViewMask(450, 1280, 720)), Array(11).fill(100));
    const early = cuts(chronicleViewMask(130, 1280, 720));
    const later = cuts(chronicleViewMask(220, 1280, 720));
    assert.equal(early.at(-1), later[0]);
    assert(early[0] > 0 && early[0] < early.at(-1) && early.at(-1) < later.at(-1));
    assert.match(chronicleViewMask(130, 1280, 720), /^linear-gradient\(10[0-9]\.\d+deg/);
});

test("the faint guide is one pixel wide, follows the edge and disappears before the fade tail", () => {
    assert.equal(chronicleViewStroke(0, 1280, 720), "none");
    assert.equal(chronicleViewStroke(360, 1280, 720), "none");
    const mask = cuts(chronicleViewMask(155, 1280, 720));
    const guide = chronicleViewStroke(155, 1280, 720);
    assert(guide.includes(mask.at(-1).toFixed(4) + "% - 0.5px"));
    assert(guide.includes(mask.at(-1).toFixed(4) + "% + 0.5px"));
    assert(guide.includes("rgba(89, 108, 151, 0.340)"));
});

test("the swipe keeps the same 360 ms travel while capping the middle rush", () => {
    const end = (ms) => cuts(chronicleViewMask(ms, 1280, 720)).at(-1);
    assert(end(180) > 65 && end(180) < 71);
    assert.equal(end(360), 100);
    const sampleSpeed = Array.from({ length: 36 }, (_, i) => (end((i + 1) * 10) - end(i * 10)) * 0.36);
    assert(Math.max(...sampleSpeed) < 1.82);
});

test("非灵动档、不适用的主题和不支持快照的环境只换页，不改偏好", async () => {
    for (const [theme, motion, visibilityState, supported] of [
        ["living-chronicle", "minimal", "visible", true],
        ["living-chronicle", "none", "visible", true],
        ["living-chronicle", "gentle", "hidden", true],
        ["other", "gentle", "visible", true],
        ["living-chronicle", "gentle", "visible", false]
    ]) {
        const dataset = { theme, motion };
        const doc = { documentElement: { dataset }, visibilityState, addEventListener() {} };
        if (supported) doc.startViewTransition = () => assert.fail("不应启动斜擦");
        const transition = createChronicleViewTransition(doc, { CSS: { supports: () => true } });
        let updates = 0;
        await transition.run({ offsetWidth: 1280, offsetHeight: 720 }, () => ++updates);
        assert.equal(updates, 1);
        assert.deepEqual(dataset, { theme, motion });
    }
});

test("导航、主题样式以及原有定位参数一并接入斜擦", async () => {
    const { readFile } = await import("node:fs/promises");
    const app = await readFile(new URL("../src/app.js", import.meta.url), "utf8");
    const theme = await readFile(new URL("../../../themes/living-chronicle/motion.css", import.meta.url), "utf8");
    assert.match(app, /if \(view !== previousView && main\.dataset\.motionState !== "loading"\) \{\s*await chronicleViewTransition\.run\(main, update\)/);
    assert.match(app, /mountModule\(selectedModule, isCurrent, recycleEntryId, referenceId\)/);
    assert.match(theme, /::view-transition-new\(orderly-chronicle-main\)\s*\{\s*mask-image: var\(--chronicle-view-mask\)/);
    assert.match(theme, /::view-transition-group\(orderly-chronicle-marker\)\s*\{[^}]*background-image: var\(--chronicle-view-stroke, none\)/);
    assert.match(theme, /:not\(\[data-chronicle-view-presented\]\)/);
});
