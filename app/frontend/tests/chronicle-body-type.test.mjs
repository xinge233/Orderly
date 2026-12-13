import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const theme = new URL("../../../themes/living-chronicle/", import.meta.url);
const read = (p, encoding) => readFile(new URL(p, theme), encoding);

test("archive prose and interactive UI have separate offline font stacks", async () => {
    const config = JSON.parse(await read("theme.json", "utf8"));
    assert(config.styles.includes("body-type.css"));
    assert(config.assets.includes("assets/fonts/orderly-archive-serif-cn.woff2"));
    const font = await read("assets/fonts/orderly-archive-serif-cn.woff2");
    assert.equal(font.subarray(0, 4).toString(), "wOF2");
    assert(font.length < 8 * 1024 * 1024);
    assert.match(await read("assets/fonts/Source-Han-Serif-OFL.txt", "utf8"), /SIL OPEN FONT LICENSE/i);
    const tokens = await read("tokens.css", "utf8");
    assert.match(tokens, /--font-ui: "Microsoft YaHei UI"/);
    assert.match(tokens, /--font-display: "Songti SC"/);
    const body = await read("body-type.css", "utf8");
    assert.match(body, /\.fs-ui-heading \.fs-ui-muted/);
    assert.match(body, /\.materials-ui-description/);
    assert.doesNotMatch(body, /https?:|\bbutton\b|\.fs-ui-volume-card__meta/);
});
