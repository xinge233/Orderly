import test from "node:test";
import assert from "node:assert/strict";
import { featherFlightPlan, featherFlightFrame, featherCadence } from "../src/chronicle-feather-flight.js";

const roll = r => () => r;
const seq = (...a) => () => a.shift() ?? 0.5;

test("ordinary takeoffs keep a 25 percent front cutoff and never add a second front bird", () => {
    const near = featherFlightPlan([], false, roll(0.249));
    assert.equal(near.depth, "near");
    assert.equal(featherFlightPlan([], false, roll(0.25)).depth, "far");
    assert.equal(featherFlightPlan([near], false, roll(0)).depth, "far");
});

test("third takeoff is probabilistic and a fourth cannot enter", () => {
    const far = featherFlightPlan([], false, roll(0.7));
    assert(featherFlightPlan([far, far], false, roll(0.159)));
    assert.equal(featherFlightPlan([far, far], false, roll(0.16)), null);
    assert.equal(featherFlightPlan([far, far, far], false, roll(0)), null);
});

test("other decoration admits only one small featherbeast to the rear", () => {
    const far = featherFlightPlan([], true, roll(0.99));
    assert.equal(far.depth, "far");
    assert.equal(far.size, 0);
    assert.equal(featherFlightPlan([far], true, roll(0)), null);
});

test("routes vary continuously even under the same archetype and travel up and left", () => {
    const paths = Array.from({ length: 30 }, (_, i) =>
        featherFlightPlan([], false, seq(0.1, 0.2, 0.44, 0.5, 0.5, 0.35+i/100, 0.4)));
    assert.equal(new Set(paths.map(p=>p.vertical[0])).size,30);
    for (const p of [...paths, ...[0, 0.2, 0.65, 0.9, 0.999].map(r=>featherFlightPlan([],false,roll(r)))]) {
        const a = Array.from({ length: 91 }, (_, i) => featherFlightFrame(p, i*p.duration/90));
        assert(a[0].x>1 && a.at(-1).x<0);
        assert(a.every((f,i)=>!i || f.x<a[i-1].x && f.y<=a[i-1].y));
        if(p.depth==="near") assert(a.every(f=>f.y<=0.36));
    }
});

test("standard intervals, isolated quick followups and slower decoration all have separate bounds", () => {
    assert.deepEqual(featherCadence(false, false, false, roll(0)),{delay:1350,burst:false});
    assert.deepEqual(featherCadence(false, true, false, roll(0)),{delay:425,burst:true});
    assert.deepEqual(featherCadence(false, true, true, roll(0)),{delay:1350,burst:false});
    assert(featherCadence(false, true, false, roll(0.998)).delay>2045);
    assert.deepEqual(featherCadence(true, true, false, roll(0)),{delay:1850,burst:false});
});

test("the nine original hard-cut holds are unchanged", () => {
    const plan = featherFlightPlan([],false,roll(0.9));
    const ends = [150, 300, 467, 550, 617, 767, 1000, 1083, 1250];
    for (const [i, end] of ends.entries()) {
        assert.equal(featherFlightFrame(plan, end - 0.01).pose, i);
        assert.equal(featherFlightFrame(plan, end).pose, (i + 1) % ends.length);
    }
});

test("a full transit is slower without changing the nine frame holds", () => {
    assert.equal(featherFlightPlan([],false,roll(0)).duration, 2550);
    assert(featherFlightPlan([],false,roll(0.999)).duration > 2895);
    assert.deepEqual(featherCadence(false,true,false,seq(0.024,0.5)),{delay:512.5,burst:true});
    assert.deepEqual(featherCadence(false,true,false,seq(0.025,0.5)),{delay:1700,burst:false});
});

test("the second and third birds use independent admission thresholds", () => {
    const first = featherFlightPlan([],false,roll(0.5));
    assert(featherFlightPlan([first],false,roll(0.639)));
    assert.equal(featherFlightPlan([first],false,roll(0.64)),null);
});

test("randomized glides and rises stay close to a uniform horizontal speed", () => {
    let seed = 3156;
    const random = () => (seed = (Math.imul(seed,1664525)+1013904223)>>>0) / 4294967296;
    for (let i = 0; i < 256; i++) {
        const p = featherFlightPlan([],false,random);
        const x = Array.from({length:81},(_,j)=>featherFlightFrame(p,p.duration*j/80).x);
        const speeds = x.slice(1).map((v,j)=>x[j]-v);
        assert(Math.max(...speeds)/Math.min(...speeds)<1.14);
    }
});
