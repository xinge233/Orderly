import test from "node:test";
import assert from "node:assert/strict";
import { chronicleFlockTiming, chronicleFlockGap } from "../src/chronicle-flock.js";

test("the extra flock builds, holds briefly and leaves in the same staggered order", () => {
    const birds = chronicleFlockTiming();
    assert.equal(birds.length, 24);
    for (let i = 1; i < birds.length; i++) {
        assert.ok(birds[i].delay > birds[i - 1].delay);
        assert.ok(birds[i].delay + birds[i].duration > birds[i - 1].delay + birds[i - 1].duration);
    }
    assert.ok(birds[0].duration * .91 - (birds.at(-1).delay + birds.at(-1).duration * .10) >= 300, "the full formation holds before departures");
    assert.ok(birds.at(-1).delay + birds.at(-1).duration >= 4500);
    assert.ok(birds.at(-1).delay + birds.at(-1).duration <= 5000);
    assert.equal(chronicleFlockGap(() => 0), 25000);
    assert.equal(chronicleFlockGap(() => .5), 32500);
    assert.equal(chronicleFlockGap(() => 1), 40000);
});
