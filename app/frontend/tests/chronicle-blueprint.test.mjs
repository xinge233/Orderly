import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { funkierryBlueprint } from "../src/chronicle-funkierry-plate.js";

const app = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");
const css = readFileSync(new URL("../../../themes/living-chronicle/funkierry-plate.css", import.meta.url), "utf8");

test("the chronicle mounts exactly one FriksD disc and one transparent construction overlay", () => {
    assert.equal(app.split("${chronicleStarChart}").length - 1, 1);
    assert.equal(app.split("${funkierryBlueprint}").length - 1, 1);
    assert.match(funkierryBlueprint, /^<svg class="pl-construct" viewBox="0 0 1000 1000"/);
    assert.match(funkierryBlueprint, /translate\(-20 30\)/);
    assert.match(funkierryBlueprint, /<path\b.*<text\b/s);
    assert.doesNotMatch(funkierryBlueprint, /hp-disc|pl-sheet|<circle|<image|<use|<pattern|<defs/);
    assert.doesNotMatch(css, /data-assemble|chronicle-friks-split|background:\s*var\(--pl-paper\)/);
});

test("the chronicle hover scans with real upstream keyframes and cannot intercept pointer input", () => {
    assert.match(css, /\.chronicle-reference\s*\{[^}]*pointer-events:\s*none/);
    assert.match(css, /\.home-scan \.chronicle-reference \.plate-scanline\{animation:chronicle-funkierry-scanline 1\.8s/);
    assert.match(css, /@keyframes chronicle-funkierry-scanline\{0%\{top:8%;opacity:0\}.*100%\{top:88%;opacity:0\}/);
    assert.match(app, /x="417" y="389" width="166" height="166"/);
});
