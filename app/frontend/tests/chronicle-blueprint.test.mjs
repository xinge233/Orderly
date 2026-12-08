import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { funkierryHomePlate } from "../src/chronicle-funkierry-plate.js";

const app = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../../../themes/living-chronicle/funkierry-plate.css", import.meta.url), "utf8");

test("the chronicle mounts only the complete original Funkierry plate", () => {
    assert.equal(app.split("${funkierryHomePlate}").length - 1, 1);
    assert.doesNotMatch(app, /chronicleStarChart|chronicle-reference|funkierryBlueprint|chronicle-dial__half/);
    assert.equal(funkierryHomePlate.match(/class="hp-disc"/g).length, 1);
    assert.equal(funkierryHomePlate.match(/class="pl-sheet/g).length, 14);
    assert.match(funkierryHomePlate, /pl-construct/);
    assert.doesNotMatch(funkierryHomePlate, /<script|<foreignObject|url\((?!#)|\bon[a-z]+\s*=/i);
});

test("the original scan acts on that same plate and retains the host motion gate", () => {
    assert.match(css, /data-motion="gentle"[\s\S]*\.home-scan > \.home-plate \.hplate \.hp-disc\{fill-opacity:\.12\}/);
    assert.match(css, /animation:chronicle-funkierry-native-scan 1\.8s cubic-bezier\(\.6,0,\.3,1\) infinite/);
    assert.match(css, /@keyframes chronicle-funkierry-native-scan\{0%\{top:8%;opacity:0\}.*100%\{top:88%;opacity:0\}/);
    assert.match(css, /\[data-assemble\].*animation:pl-in/);
    assert.match(app, /<h1 id="overview-title" data-scan>/);
    assert.match(app, /remove\("home-scan"\), 260/);
    assert.doesNotMatch(css, /!important|chronicle-blueprint-strip|chronicle-scan-time/);
});
