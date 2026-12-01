import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const dialog = await readFile(new URL("../src/ai-dialog.js", import.meta.url), "utf8");
const app = await readFile(new URL("../src/app.js", import.meta.url), "utf8");
const styles = await readFile(new URL("../styles/app.css", import.meta.url), "utf8");

test("chat quick links render as text buttons and use only host-returned links", () => {
    assert.match(dialog, /Array\.isArray\(turn\.quickLinks\)/);
    assert.match(dialog, /elementText\("button", "text-button", link\.label\)/);
    assert.match(dialog, /openQuickLink\(link\)/);
    assert.doesNotMatch(dialog, /innerHTML\s*=\s*link\.label/);
});

test("quick link navigation accepts known internal targets and ignores unknown ids", () => {
    assert.match(app, /function openAiQuickLink\(link\)/);
    assert.match(app, /id === "overview" \|\| id === "history"/);
    assert.match(app, /id === "settings:ai"/);
    assert.match(app, /id === "settings:ai-memory"/);
    assert.match(app, /id\.startsWith\("module:"\)/);
    assert.match(app, /data-ai-memory-section/);
    assert.match(styles, /\.ai-chat-links/);
});
