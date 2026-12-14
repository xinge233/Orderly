import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { chronicleStarChart } from "../src/chronicle-star-chart.js";
import { funkierryBlueprint, funkierrySeal } from "../src/chronicle-funkierry-plate.js";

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

test("one scan clock moves both reveal masks without changing the original disc animation", () => {
    const chart = readFileSync(new URL("../src/chronicle-star-chart.js", import.meta.url), "utf8");
    assert.match(css, /\.chronicle-reference\s*\{[^}]*pointer-events:\s*none/);
    assert.match(css, /\.home-scan\s*\{\s*animation: chronicle-funkierry-scanline 2\.12s linear 1 both/);
    assert.match(css, /clip-path: inset\(max\(0%, calc\(var\(--chronicle-scan-y\) - 11\.8%\)/);
    assert.match(css, /transform: translateY\(var\(--chronicle-scan-y\)\)/);
    assert.match(css, /top: var\(--chronicle-scan-y\)/);
    assert.match(css, /88%, 100% \{ --chronicle-scan-y: 98\.5%; \}/);
    assert.match(css, /\[data-motion="gentle"\]/);
    assert.match(chart, /<mask id="chronicle-blueprint-mask" maskUnits="userSpaceOnUse"[^>]+><rect class="chronicle-blueprint-strip"[^>]+height="118"/);
    assert.match(chart, /<g class="chronicle-blueprint-paper" mask="url\(#chronicle-blueprint-mask\)"><g clip-path="url\(#chronicle-blueprint-circle\)"/);
    const grid = id => chart.match(new RegExp('id="' + id + '" width="(\\d+)" height="(\\d+)"[^>]*><circle cx="([\\d.]+)" cy="([\\d.]+)" r="([\\d.]+)"([^>]*)'))?.slice(1);
    const originalGrid = grid("chronicle-friks-halftone");
    const draftGrid = grid("chronicle-blueprint-grid");
    assert.ok(originalGrid && draftGrid);
    assert.deepEqual(draftGrid.slice(0, 5), originalGrid.slice(0, 5));
    assert.match(draftGrid[5], /fill="none" stroke="var\(--chronicle-blueprint-ink\)"/);
    const [normal, paper] = chronicleStarChart.split('<g class="chronicle-blueprint-paper"');
    const face = fragment => [...fragment.slice(fragment.indexOf('<path d="M712.3 393.2'), fragment.indexOf('</text></g></g>', fragment.indexOf('<path d="M712.3 393.2'))).matchAll(/ (?:d|cx|cy|r|x|y|width|height)="([^"]+)"/g)].map(match => match[0]);
    assert.ok(face(normal).length > 24);
    assert.deepEqual(face(paper), face(normal));
    assert.ok(paper.includes(funkierrySeal), "original construction seal is preserved");
    assert.ok(normal.includes(funkierrySeal.replaceAll("var(--chronicle-blueprint-ink)", "#F4F6F4")));
    assert.doesNotMatch(chronicleStarChart, /cx="500" cy="482" r="62"/);
    assert.doesNotMatch(css, /gradient\(/);
    assert.match(css, /animation-timing-function: cubic-bezier\(\.6,0,\.3,1\)/);
    assert.match(css, /chronicle-funkierry-scan-clock 2\.12s linear 1 both/);
    assert.match(funkierryBlueprint, /chronicle-construction-lines[\s\S]*chronicle-construction-labels/);
    assert.match(css, /--label-hit: 26\.808/);
    assert.match(css, /--label-hit: 35\.576/);
    assert.match(css, /--label-hit: 55\.041/);
    // At centre, integrate the normalized disc segment over the quarter-diameter strip.
    const halfWidth = 118 / (2 * 236);
    const coverage = 2 * (Math.asin(halfWidth) + halfWidth * Math.sqrt(1 - halfWidth ** 2)) / Math.PI;
    assert.ok(coverage <= 1 / Math.PI && coverage > 0.31);
    assert.match(app, /x="417" y="389" width="166" height="166"/);
    assert.match(app, /querySelector\("\[data-scan\]"\).addEventListener\("pointerenter"/);
    assert.match(app, /classList\.contains\("home-scan"\)\) return/);
    assert.match(app, /event\.target === stage && event\.animationName === "chronicle-funkierry-scanline"/);
    assert.match(app, /addEventListener\("animationend", finishScan\)/);
    assert.match(app, /addEventListener\("animationcancel", finishScan\)/);
    assert.doesNotMatch(app, /home-scan-tail/);
});


test("disc interference is clipped below the seal and yields to scans and motion preferences", () => {
    const start = chronicleStarChart.indexOf('<g class="chronicle-signal-field"');
    const halftone = chronicleStarChart.indexOf('fill="url(#chronicle-friks-halftone)"');
    const seal = chronicleStarChart.indexOf('class="chronicle-blueprint-ink"');
    const paper = chronicleStarChart.indexOf('class="chronicle-blueprint-paper"');
    assert.ok(halftone >= 0 && halftone < start && start < seal && seal < paper);
    const field = chronicleStarChart.slice(start, seal);
    assert.match(field, /clip-path="url\(#chronicle-blueprint-circle\)" pointer-events="none" visibility="hidden"/);
    assert.equal(field.match(/<g class="chronicle-signal[ "]/g)?.length, 3);
    assert.match(app, /bindChronicleSignal\(workspace, stage\)/);
    assert.match(css, /\[data-motion="gentle"\] \.chronicle-dial\[data-idle\]:not\(\[data-signal-quiet\]\)\s*\{[^}]*--chronicle-signal-clock: chronicle-signal/);
    assert.match(css, /\.chronicle-dial\[data-idle\]\.home-scan\s*\{[^}]*--chronicle-signal-visibility: hidden/);
    assert.match(css, /animation: var\(--chronicle-signal-clock, none\)/);
});

test("parallax moves the shared art instead of its input or hover target", () => {
    assert.match(app, /class="chronicle-dial-art"[\s\S]*\$\{chronicleStarChart\}[\s\S]*\$\{funkierryBlueprint\}[\s\S]*<\/div>\s*<\/div>\s*<svg class="chronicle-reference-hit"/);
    assert.match(app, /workspace\.addEventListener\("pointermove"/);
    assert.match(app, /\(pointer\.x \/ window\.innerWidth - 0\.5\)\.toFixed\(3\)/);
    assert.match(app, /\(pointer\.y \/ window\.innerHeight - 0\.5\)\.toFixed\(3\)/);
    assert.match(css, /\.chronicle-dial-art\s*\{[^}]*\* -14px[^}]*\* -10px[^}]*translate 120ms var\(--chronicle-parallax-ease\)/);
    assert.match(css, /--chronicle-parallax-ease: cubic-bezier\(\.12, \.66, \.3, 1\)/);
    // Bare selectors are required inside cloned SVG use trees.
    assert.match(css, /^\s*\.chronicle-depth-card\s*\{/m);
    assert.match(css, /^\s*\.chronicle-depth-bird\s*\{/m);
    assert.match(css, /\.chronicle-depth-card\s*\{[^}]*min\(100px, 14vmin\)[^}]*min\(68px, 9vmin\)[^}]*translate 160ms var\(--chronicle-parallax-ease\)/);
    assert.match(css, /\.chronicle-depth-bird\s*\{[^}]*min\(144px, 18vmin\)[^}]*min\(94px, 12vmin\)[^}]*translate 180ms var\(--chronicle-parallax-ease\)/);
    assert.match(css, /\.chronicle-depth-halo\)\s*\{[^}]*\* -34px[^}]*\* -24px[^}]*translate 145ms var\(--chronicle-parallax-ease\)/);
    assert.match(css, /\.chronicle-archive, \.chronicle-scale\)\s*\{[^}]*\* -24px/);
});

test("artwork and motion stay active across viewport sizes", () => {
    const motion = readFileSync(new URL("../../../themes/living-chronicle/motion.css", import.meta.url), "utf8");
    const artwork = motion.slice(motion.indexOf("/* The same artwork"), motion.indexOf("@keyframes chronicle-friks-spin"));
    assert.match(artwork, /\.chronicle-dial__original\s*\{[^}]*display:\s*block/);
    assert.match(artwork, /:has\(> \.chronicle-dial-art > \.chronicle-dial__original\) :is\(\.chronicle-dial__half[^}]*display:\s*none/);
    assert.match(artwork, /\.chronicle-original-still \{ display: none; \}/);
    assert.match(artwork, /animation:chronicle-friks-split-a/);
    assert.doesNotMatch(artwork, /@media|:focus/);
    assert.match(css, /@media \(hover: hover\) and \(pointer: fine\)/);
    assert.doesNotMatch(css, /min-(?:width|height)|:focus/);
    const events = app.slice(app.indexOf("// Orderly triggers one upstream-style sweep"), app.indexOf("aiDialog?.setWorkspace({", app.indexOf("// Orderly triggers one upstream-style sweep")));
    assert.match(events, /matchMedia\("\(hover: hover\) and \(pointer: fine\)"\)/);
    assert.doesNotMatch(events, /min-(?:width|height)|hasFocus|visibilitychange|addEventListener\("(?:blur|focus|resize)"/);
    const dialog = readFileSync(new URL("../src/ai-dialog.js", import.meta.url), "utf8");
    const syncDial = dialog.slice(dialog.indexOf("function syncWorkspaceDial()"), dialog.indexOf("function cancelWorkspaceFlight()"));
    assert.match(syncDial, /const idle = !workspaceComposing && !dialog.busy && !nodes.composerInput.value.length/);
    assert.doesNotMatch(syncDial, /document.hidden|hasFocus/);
    assert.doesNotMatch(dialog, /"visibilitychange", syncWorkspaceDial/);
});

test("the chronicle composer distinguishes credential entry from task entry and keeps its row fixed", () => {
    const dialog = readFileSync(new URL("../src/ai-dialog.js", import.meta.url), "utf8");
    const workspace = readFileSync(new URL("../../../themes/living-chronicle/workspace.css", import.meta.url), "utf8");
    assert.match(dialog, /nodes\.inlineKey\.hidden = configured;\s+nodes\.composerInput\.hidden = !configured/);
    const reticle = readFileSync(new URL("../src/chronicle-reticle.js", import.meta.url), "utf8");
    assert.match(reticle, /hasAttribute\("data-composer-near"\) \? 80 : 56/);
    assert.match(reticle, /target = lockedComposer \|\| event\.target\.closest/);
    assert.match(reticle, /!lockedComposer && event\.target\.closest\(nativeSelector\)/);
    assert.match(reticle, /"pointerleave", leave/);
    assert.match(workspace, /\.chronicle-composer-slot \{[^}]*548px/);
    assert.match(workspace, /grid-template-areas: "mark input send";[^}]*min-height: 48px/);
    assert.match(workspace, /chronicle-composer-slot:is\(\[data-composer-near\], :focus-within\)/);
    assert.match(workspace, /:not\(:placeholder-shown\)/);
    assert.match(workspace, /--chronicle-entry-width: 100%/);
    assert.match(app, /<h1 id="overview-title" class="sr-only">归序工作台/);
    assert.match(workspace, /#ai-composer-input \{[^}]*field-sizing: content/);
});

test("FriksD bird drift reaches SVG use instances without replacing parallax", () => {
    const motion = readFileSync(new URL("../../../themes/living-chronicle/motion.css", import.meta.url), "utf8");
    assert.match(motion, /\[data-motion="gentle"\] \.chronicle-dial\[data-idle\] \{\s*--chronicle-bird-drift: chronicle-friks-drift;/);
    const groups = [...motion.matchAll(/^    \.chronicle-friks-d([1-4])\{animation:var\(--chronicle-bird-drift, none\) ([^}]+)\}/gm)];
    assert.deepEqual(groups.map((match) => match[2]), [
        "8s ease-in-out infinite alternate", "11s ease-in-out -3s infinite alternate-reverse",
        "7s ease-in-out -5s infinite alternate", "10s ease-in-out -2s infinite alternate"
    ]);
    assert.match(motion, /@keyframes chronicle-friks-drift\{from\{transform:translate\(-5px,4px\)\}to\{transform:translate\(7px,-6px\)\}\}/);
    assert.equal((chronicleStarChart.match(/chronicle-depth-bird/g) ?? []).length, 8);
});

function composerGeometry() {
    const source = readFileSync(new URL("../src/ai-dialog.js", import.meta.url), "utf8");
    const state = { lift: 0, writes: 0, scroll: 0, open: true };
    const slot = {
        isConnected: true,
        style: {
            getPropertyValue: () => state.lift + "px",
            setProperty(key, px) {
                assert.equal(key, "--chronicle-composer-lift");
                state.lift = Number.parseFloat(px);
                state.writes++;
            },
            removeProperty() { state.lift = 0; state.writes++; }
        },
        getBoundingClientRect: () => ({ top: state.base - state.lift - state.scroll })
    };
    const stage = { getBoundingClientRect: () => ({ top: state.top - state.scroll, height: state.size }) };
    const composerForm = { getBoundingClientRect: () => ({
        bottom: slot.getBoundingClientRect().top + state.rowEnd,
        height: 48
    }) };
    state.fit = runInNewContext(
        source.slice(source.indexOf("function fitWorkspaceComposer("), source.indexOf("function updateExpandedGeometry("))
        + "\nfitWorkspaceComposer", {
            workspace: { slot, stage }, nodes: { composerForm },
            dialog: { get composerOpen() { return state.open; } },
            window: { get scrollY() { return state.scroll; } },
            document: { documentElement: { get clientHeight() { return state.height; } } }
        }
    );
    return state;
}

test("首屏输入框按实测行底补偿，不移动原星盘或覆盖扫描热区（模拟 CSS 像素）", () => {
    const css = readFileSync(new URL("../../../themes/living-chronicle/workspace.css", import.meta.url), "utf8");
    assert.match(css, /margin: calc\(var\(--chronicle-composer-offset, 8px\) - var\(--chronicle-composer-lift, 0px\)\) auto 0/);
    assert.match(css, /--chronicle-composer-offset: -176px;/);
    assert.match(css, /--chronicle-composer-offset: min\(8px, calc\(36svh - 175px\)\)/);
    assert.match(css, /--chronicle-composer-offset: min\(0px, calc\(43svh - 230px\)\)/);
    assert.match(app, /data-scan x="417" y="389" width="166" height="166"/);
    const g = composerGeometry();
    // 宽、高、星盘顶边、直径、未补偿的槽位顶边、表单下缘相对槽位的高度、预期补偿。
    for (const [width, height, top, size, base, rowEnd, expected] of [
        [1920, 1080, 26, 1028, 888, 111, 0],
        [1280, 720, 26, 668, 528, 111, 0],
        [1024, 576, 86, 368.64, 462.64, 73, 0],
        [960, 540, 86, 345.6, 439.6, 111, 19],
        [853, 480, 86, 307.2, 391, 111, 30],
        [768, 432, 140, 246.24, 342, 111, 29],
        [640, 360, 140, 205.2, 270, 98, 15],
        [320, 480, 134, 248, 358.4, 145, 32]
    ]) {
        Object.assign(g, { height, top, size, base, rowEnd });
        g.fit();
        assert.equal(g.lift, expected, width + " × " + height);
        assert.ok(base - g.lift + rowEnd <= height);
        assert.ok(base - g.lift > top + size * 0.555);
        const writes = g.writes;
        g.scroll = 90;
        g.fit();
        assert.equal(g.writes, writes, "测量不得跟随滚动或反复写入");
        g.scroll = 0;
    }
});

test("聊天多行、附件或提示增高时只用剩余空间，恢复窗口后清零", () => {
    const g = composerGeometry();
    Object.assign(g, { height: 540, top: 86, size: 345.6, base: 439.6, rowEnd: 73 });
    g.fit();
    assert.equal(g.writes, 0);
    g.rowEnd = 173;
    g.fit();
    assert.equal(g.lift, 81);
    g.rowEnd = 340;
    g.fit();
    assert.ok(g.base - g.lift > g.top + g.size * 0.555);
    g.open = false;
    g.fit();
    assert.equal(g.lift, 0);
    Object.assign(g, { open: true, rowEnd: 111, height: 720, top: 26, size: 668, base: 528 });
    g.fit();
    assert.equal(g.lift, 0);
});
