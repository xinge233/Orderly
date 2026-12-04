import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../../../", import.meta.url);
const read = (path) => readFile(new URL(path, root), "utf8");

test("paper theme keeps reading and accent text above WCAG AA contrast", async () => {
    const css = await read("themes/paper/tokens.css");
    const luma = (role) => {
        const [, value] = css.match(new RegExp("--color-" + role + ": #([0-9a-f]{6});", "i"));
        const rgb = value.match(/../g).map((channel) => Number.parseInt(channel, 16) / 255)
            .map((channel) => channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4);
        return rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722;
    };
    for (const [ink, stock] of [["text", "surface"], ["text-soft", "canvas"], ["text-faint", "surface-muted"],
        ["accent-contrast", "accent"], ["secondary", "secondary-soft"]]) {
        const [a, b] = [luma(ink), luma(stock)].sort((x, y) => y - x);
        assert.ok((a + .05) / (b + .05) >= 4.5, ink + " on " + stock);
    }
});

test("paper refinements reach the framework and all six in-tree module views", async () => {
    const app = await read("app/frontend/styles/app.css");
    assert.match(app, /overview-intro::after[\s\S]*?repeating-linear-gradient/);
    assert.match(app, /ai-composer-input\s*\{ caret-color: var\(--color-accent\)/);
    const modules = {
        module_calendar: /calendar-concept \.calendar-clock\s*\{ font-variant-numeric/,
        module_fs: /fs-ui-preview__editor\s*\{\s*background-color: var\(--color-surface-muted\)/,
        module_materials: /materials-ui-graph-canvas\s*\{\s*background-color: var\(--color-surface\);\s*background-image:/,
        module_system_codegen: /module-codegen-ui-module-timeline\s*\{ border-inline-start:/,
        module_system_control: /module-control-ui-row\s*\{\s*transition: background-color var\(--duration-fast\)/,
        module_codegen_e2e_smoke: /codegen-e2e-smoke\s*\{\s*display: grid/
    };
    for (const [id, pattern] of Object.entries(modules)) {
        const css = await read("Module/" + id + "/src/main/resources/orderly-ui/module.css");
        assert.match(css, pattern, id);
    }
});

test("history review styling preserves keyboard focus and semantic statuses", async () => {
    const css = await read("app/frontend/styles/app.css");
    assert.match(css, /\.history-page \.history-event__summary:focus-visible\s*\{\s*outline: 2px solid var\(--color-focus\)/);
    assert.match(css, /\.history-page \.history-run:is\(\[data-status="SUCCESS"\], \[data-status="COMPLETED"\]\)\s*\{\s*border-inline-start: 3px solid var\(--color-safe\)/);
    assert.match(css, /\.history-page \.history-view-rail\s*\{ inline-size: 100%;/);
});
