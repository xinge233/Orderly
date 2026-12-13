import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const assetRoot = new URL("../../../themes/living-chronicle/", import.meta.url);

test("Bodoni Moda ships offline and is limited to Latin display typography", async () => {
    const read = (path, encoding) => readFile(new URL(path, assetRoot), encoding);
    const config = JSON.parse(await read("theme.json", "utf8"));
    assert(config.styles.includes("display-type.css"));
    assert(config.assets.includes("assets/fonts/bodoni-moda-latin.woff2"));
    const font = await read("assets/fonts/bodoni-moda-latin.woff2");
    assert.equal(font.subarray(0, 4).toString(), "wOF2");
    assert.match(await read("assets/fonts/Bodoni-Moda-OFL.txt", "utf8"), /SIL OPEN FONT LICENSE/);
    const css = await read("display-type.css", "utf8");
    assert.match(css, /unicode-range: U\+002D, U\+0030-003A, U\+0041-005A, U\+0061-007A/);
    assert.doesNotMatch(css, /U\+4E00|url\(["']?https?:|--font-ui:/);
    assert.match(css, /living-chronicle.*#main-content.*h1, h2/);
});

test("signage, literal paths and operational digits get distinct fonts", async () => {
    const css = await readFile(new URL("display-type.css", assetRoot), "utf8");
    assert.match(css, /\.eyebrow, \.fs-ui-eyebrow\)[\s\S]*?Chronicle Bodoni Moda/);
    assert.match(css, /\.typography-path, \.workspace-path, \.fs-ui-breadcrumb\)[\s\S]*?var\(--font-mono\)/);
    assert.match(css, /\.typography-number,[\s\S]*?var\(--font-ui\);\s*font-variant-numeric: tabular-nums/);
    const app = await readFile(new URL("../src/app.js", import.meta.url), "utf8");
    assert.match(app, /element\("code", "typography-path", path\)/);
    assert.match(app, /workspaceStatus\.classList\.toggle\("typography-path", state\.health\?\.status === "UP"\)/);
    assert.match(app, /workspacePathNode\.classList\.toggle\("typography-path", online\)/);
    assert.match(app, /element\("span", "typography-number", String\(value\)\)/);
});
