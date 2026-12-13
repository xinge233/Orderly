import test from "node:test";
import assert from "node:assert/strict";
import { chronicleFallFrame } from "../src/chronicle-falling-birds.js";

test("falling silhouettes are stamped downward and only the latest three stay pale", () => {
    const at = ms => chronicleFallFrame(ms)[0];
    assert.deepEqual([at(-1).count, at(0).count, at(127).count, at(128).count], [0, 1, 1, 2]);
    assert.deepEqual([at(384).count, at(384).blueCount], [4, 1]);
    assert.deepEqual([at(768).count, at(768).blueCount], [7, 4]);
    const positions = frame => Array.from({ length: frame.count }, (_, i) => frame.top + frame.step * i);
    assert.deepEqual(positions(at(384)), positions(at(768)).slice(0, 4), "older stamps keep their exact positions");
    assert(positions(at(768)).every((y, i, ys) => i === 0 || y > ys[i - 1]));
});

test("the four fixed silhouettes appear and leave on separate cues", () => {
    const visible = t => chronicleFallFrame(t).filter(p => p.count).map(p => p.id);
    assert.deepEqual(visible(0), ["13"]);
    assert.deepEqual(visible(230), ["13", "06"]);
    assert.deepEqual(visible(450), ["13", "06", "10"]);
    assert.deepEqual(visible(680), ["13", "06", "10", "14"]);
    assert.deepEqual(chronicleFallFrame(1792).map(p => p.count), [13, 13, 11, 9]);
    assert.deepEqual(visible(3455), ["13", "06", "10", "14"]);
    assert.deepEqual(visible(3456), ["06", "10", "14"]);
    assert.deepEqual(visible(3686), ["10", "14"]);
    assert.deepEqual(visible(3906), ["14"]);
    assert.deepEqual(visible(4135), ["14"]);
    assert.deepEqual(visible(4136), []);
});

test("a completed stack hard-cuts the oldest layer first without recoloring survivors", () => {
    for (const [i, delay] of [0, 230, 450, 680].entries()) {
        const at = age => chronicleFallFrame(delay + age)[i];
        for (let shown = 1; shown <= 14; shown += 1) {
            const age = (shown - 1) * 128;
            assert.equal(at(age - 1).count, shown - 1);
            assert.equal(at(age).count, shown);
        }
        assert.deepEqual([at(1791).count, at(1791).erased], [14, 0]);
        for (let removed = 1; removed <= 14; removed += 1) {
            const age = 1792 + (removed - 1) * 128;
            const frame = at(age);
            assert.equal(at(age - 1).erased, removed - 1);
            assert.equal(frame.erased, removed);
            assert.equal(frame.count, 14 - removed);
            assert.equal(frame.blueCount, 11, "original cobalt boundary is fixed through exit");
        }
    }
});
