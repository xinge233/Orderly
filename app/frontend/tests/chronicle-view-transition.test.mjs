import test from "node:test";
import assert from "node:assert/strict";
import { CHRONICLE_VIEW_DURATION, chronicleViewMask, chronicleViewStroke } from "../src/chronicle-view-transition.js";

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
