import assert from "node:assert/strict";
import test from "node:test";
import { createNavigationSequencer } from "../src/navigation.js";

test("navigation sequencer keeps only the latest request current", () => {
    const sequencer = createNavigationSequencer();
    const first = sequencer.begin();
    const second = sequencer.begin();

    assert.equal(first(), false);
    assert.equal(second(), true);

    const third = sequencer.begin();
    assert.equal(second(), false);
    assert.equal(third(), true);
});