import test from "node:test";
import assert from "node:assert/strict";
import { inscriptionClearsDisc, inscriptionDuration } from "../src/chronicle-inscriptions.js";

test("inscriptions use the approved 3.2 second duration", () => {
    assert.equal(inscriptionDuration, 3200);
});

test("avoidance follows the swept rectangle against the circle, not the outside dial", () => {
    const disc = { cx: 500, cy: 300, radius: 100 };
    const phrase = { x: 380, y: 140, width: 50, height: 20, drop: 50 };
    assert.equal(inscriptionClearsDisc(phrase, disc), false, "the moving halo would touch the circle");
    assert.equal(inscriptionClearsDisc({ ...phrase, drop: 20 }, disc), true);
    assert.equal(inscriptionClearsDisc({ ...phrase, x: 300 }, disc), true);
    assert.equal(inscriptionClearsDisc({ ...phrase, x: 640 }, disc), true);
});
