import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

test("module_fs uses host file-root authorization and tokenized reads", async () => {
    const moduleUrl = new URL(
        "../../main/resources/orderly-ui/module.js",
        import.meta.url
    );
    const cssUrl = new URL(
        "../../main/resources/orderly-ui/module.css",
        import.meta.url
    );
    const manifestUrl = new URL(
        "../../main/resources/orderly-ui/module.json",
        import.meta.url
    );
    const [moduleSource, css, manifestText] = await Promise.all([
        readFile(moduleUrl, "utf8"),
        readFile(cssUrl, "utf8"),
        readFile(manifestUrl, "utf8")
    ]);
    const manifest = JSON.parse(manifestText);

    assert.doesNotMatch(moduleSource, /context\.fileRoots\.authorize\(/);
    assert.match(moduleSource, /context\.fileBrowser\.prepareMutation\(/);
    assert.match(moduleSource, /context\.fileBrowser\.commitMutation\(/);
    assert.match(moduleSource, /context\.query\("fs\.roots"\)/);
    assert.match(moduleSource, /context\.query\("fs\.list"/);
    assert.match(moduleSource, /context\.fileRoots\.grantRead\(/);
    assert.match(moduleSource, /context\.fileRoots\.revoke\(/);
    assert.match(moduleSource, /context\.fileVolumes\.list\(/);
    assert.match(moduleSource, /context\.fileVolumes\.openReadOnly\(/);
    assert.match(moduleSource, /context\.fileRoots\.persist\(/);
    assert.match(moduleSource, /async function rememberVolume\(/);
    assert.match(moduleSource, /只读访问 · 本次运行/);
    assert.match(moduleSource, /只读访问 · 已记住/);
    assert.doesNotMatch(moduleSource, /以只读方式打开 \$\{volume\.displayName\}/);
    assert.match(moduleSource, /context\.fileBrowser\.getLocation\(/);
    assert.match(moduleSource, /context\.fileBrowser\.saveLocation\(/);
    assert.match(moduleSource, /context\.fileBrowser\.clearLocation\(/);
    assert.match(moduleSource, /function renderComputerHome\(\)/);
    assert.match(moduleSource, /fs-ui-volume-card/);
    assert.match(moduleSource, /网络映射盘、未就绪光驱和设备路径不会出现在这里/);
    assert.match(moduleSource, /每次只读取当前文件夹的直接子项/);
    assert.match(moduleSource, /context\.aiRiskPolicy\.get\(/);
    assert.match(moduleSource, /context\.aiRiskPolicy\.set\(/);
    assert.match(moduleSource, /AI 文件操作风险上限/);
    assert.match(moduleSource, /make\("button", "fs-ui-ai-risk"\)/);
    assert.match(moduleSource, /function cycleAiRiskLevel\(\)/);
    assert.match(moduleSource, /aiRiskControl\.addEventListener\("click", cycleAiRiskLevel\)/);
    assert.doesNotMatch(moduleSource, /fs-ui-ai-risk__select/);
    // 搜索范围可使用原生选择器，风险档位仍必须走按钮及其确认流程。
    assert.doesNotMatch(moduleSource.replace('const scope = make("select");', ""), /make\("select"/);
    assert.match(moduleSource, /label: "删除"/);
    assert.match(moduleSource, /requestAiRiskConfirmation/);
    assert.match(moduleSource, /以后切换 AI 风险上限时不再提醒/);
    assert.match(moduleSource, /saveAiRiskReminderPreference\(false\)/);
    assert.match(moduleSource, /context\.saveSettings\(/);
    assert.doesNotMatch(moduleSource, /确认将 AI 风险上限设为/);
    assert.match(moduleSource, /只读/);
    assert.match(moduleSource, /写入/);
    assert.match(moduleSource, /宿主返回了无效的 AI 风险上限/);
    assert.match(moduleSource, /context\.query\("fs\.readGrantedText"/);
    assert.match(moduleSource, /context\.openAiWithText\(/);
    assert.doesNotMatch(moduleSource, /context\.fillCommand\(/);
    assert.match(moduleSource, /context\.executeActionWithFile\("fs\.upload"/);
    assert.match(moduleSource, /prepareMutation\(\{ rootId, path: entry\.path, operation: "trash" \}\)/);
    assert.match(moduleSource, /executeConfirmedMutation\("fs\.restore"/);
    assert.doesNotMatch(moduleSource, /localStorage|sessionStorage/);
    assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/i);
    assert.doesNotMatch(css, /rgb\(|hsl\(/i);
    assert.match(css, /\.fs-ui-ai-risk__track::before\s*\{[\s\S]*?transform:\s*translateX\(calc\(var\(--fs-risk-index\) \* 100%\)\);/);
    assert.match(css, /transform var\(--duration-normal\) var\(--ease-spring\)/);
    assert.match(css, /\.fs-ui-risk-dialog\s*\{[\s\S]*?position:\s*fixed;/);
    assert.match(css, /\.fs-ui-risk-dialog\[open\]\s*\{[\s\S]*?display:\s*grid;/);
    assert.match(
        css,
        /@media \(min-width: 1560px\)\s*\{\s*\.fs-ui-layout\s*\{[\s\S]*?grid-template-columns:\s*minmax\(220px,\s*240px\)\s*minmax\(0,\s*1fr\)\s*minmax\(320px,\s*360px\);/s
    );
    assert.match(css, /\.fs-ui-table th:first-child,[\s\S]*?width:\s*48%;/);
    assert.match(css, /\.fs-ui-table th:nth-child\(4\),[\s\S]*?width:\s*26%;/);
    assert.match(css, /\.fs-ui-table tbody tr\s*\{\s*height:\s*44px;\s*\}/);
    assert.match(css, /\.fs-ui-volume-grid\s*\{[\s\S]*?grid-template-columns:\s*repeat\(auto-fit,/);
    assert.match(css, /\.fs-ui-volume-card:hover,[\s\S]*?transform:\s*translateY\(-1px\);/);
    const riskReminderSetting = manifest.settings.find(
        (setting) => setting.key === "aiRiskChangeReminderEnabled"
    );
    assert.equal(riskReminderSetting?.type, "boolean");
    assert.equal(riskReminderSetting?.default, true);
    assert.equal(manifest.view.caption, "文件管理器");
    assert.equal(manifest.card.queryId, "fs.roots");
});

const source = await readFile(new URL("../../main/resources/orderly-ui/module.js", import.meta.url), "utf8");
const { fileSearchArguments, fileSearchSummary } = await import(
    "data:text/javascript;base64," + Buffer.from(source).toString("base64")
);

test("recursive search requires the current root, normalizes filters and never reuses supplied root overrides", () => {
    const args = fileSearchArguments("fixture", "旧稿", {
        rootId: "other", path: "../", scanId: "old", keyword: " 蓝鲸 ", extension: " .TXT ",
        minBytes: "1", maxBytes: "", maxDepth: "0", limit: "4", from: "2026-12-14T08:00:00+08:00"
    }, "new");
    assert.deepEqual(args, {
        rootId: "fixture", path: "旧稿", scanId: "new", keyword: "蓝鲸", extension: ".TXT",
        minBytes: "1", maxDepth: "0", limit: "4", from: "2026-12-14T00:00:00.000Z"
    });
    assert.throws(() => fileSearchArguments("", "", { keyword: "目标" }, "scan"), /授权/);
    assert.throws(() => fileSearchArguments("fixture", "", { keyword: " " }, "scan"), /关键词/);
    assert.match(source, /context\.query\("fs\.search", args\)/);
    assert.match(source, /context\.originals\.preview\("materials\.importFile"/);
    assert.match(source, /context\.originals\.confirm\(pending\.token\)/);
    assert.doesNotMatch(source, /executeAction\("materials\.importFile"/);
    assert.match(source, /form\.addEventListener\("input",[\s\S]*?results\.replaceChildren\(\);[\s\S]*?条件已更新，请重新搜索/);
    assert.match(source, /context\.fileBrowser\.cancelScan\(id\)/);
    assert.match(source, /state\.path = parentPath\(entry\.path\);\s*state\.selectedPath = entry\.path;/);
});

test("recursive search never represents incomplete or invalid results as definitive absence", () => {
    const empty = { count: 0, entries: [], complete: true, scanned: 8, skipped: 0, stopReason: "" };
    assert.match(fileSearchSummary(empty), /未找到匹配文件/);
    for (const stopReason of ["time", "entries", "depth", "results", "bytes", "cancelled", "skipped", ""]) {
        const summary = fileSearchSummary({ ...empty, complete: false, stopReason });
        assert.match(summary, /搜索未完成/);
        assert.doesNotMatch(summary, /未找到/);
    }
    const entries = [{ path: "甲/报价单.txt" }, { path: "乙/报价单.txt" }];
    assert.match(fileSearchSummary({ ...empty, entries, count: 2 }), /找到 2 个文件/);
    assert.throws(() => fileSearchSummary({ ...empty, entries }), /无效/);
    for (const path of ["../secret", "/outside", "C:/outside", "D:\\other"]) {
        assert.throws(() => fileSearchSummary({ ...empty, entries: [{ path }], count: 1 }), /无效/);
    }
});

test("file browser has one search entry and keeps largest files as an authorized query only", async () => {
    const manifest = JSON.parse(await readFile(
        new URL("../../main/resources/orderly-modules/module_fs.json", import.meta.url), "utf8"
    ));
    const largest = manifest.queries.find((query) => query.id === "fs.largestFiles");
    assert.deepEqual(largest.parameters.filter((item) => item.required).map((item) => item.name), ["rootId"]);
    assert.deepEqual(largest.modelResultFields, ["sizes", "scanned", "skipped", "complete", "stopReason"]);
    assert.doesNotMatch(source, /查找最大文件|fs\.largestFiles|搜索子目录|openFileSearch/);

    const search = source.slice(source.indexOf("function createFileSearch("), source.indexOf("let shortcutSave"));
    assert.equal(search.match(/type: "search"/g)?.length, 1);
    assert.match(search, /scope\.setAttribute\("aria-label", "搜索范围"\)/);
    assert.match(search, /scope\.append\(current, tree\)/);
    assert.match(search, /if \(!recursive\(\)\) \{\s*state\.search = search\.value;\s*renderFileTable\(tableHost, summaryLine\);/);
    assert.match(source, /当前目录 · 匹配 \$\{entries\.length\} \/ \$\{state\.entries\.length\} 项/);
    const beforeSubmit = search.slice(0, search.indexOf('form.addEventListener("submit"'));
    assert.doesNotMatch(beforeSubmit, /context\.query|requestSubmit|\.submit\(/);
    assert.match(search, /form\.isConnected && recursive\(\) && selected && selected\.id === state\.activeRootId/);
    assert.match(search, /await context\.query\("fs\.search", args\);\s*if \(scanId !== id \|\| !isCurrent\(\)\) return;/);
    assert.match(search, /function updateScope\(\) \{\s*abandonScan\(\);/);
});
