import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const moduleUrl = new URL(
    "../../main/resources/orderly-ui/module.js",
    import.meta.url
);

test("正文检索区分未授权、不完整及确实无匹配", async () => {
    const { fullTextNotice } = await import(moduleUrl);
    assert.match(fullTextNotice({ authorized: false, notice: "未授权" }), /未授权/);
    const valid = { authorized: true, checked: 3, matched: 0, skipped: 0, notice: "未做 OCR" };
    assert.match(fullTextNotice({ ...valid, complete: false }), /不完整/);
    assert.doesNotMatch(fullTextNotice({ ...valid, complete: true }), /不完整/);
    assert.match(fullTextNotice({ status: "TRUNCATED" }), /不完整/);
});

test("原件导出仅从有效资料进入，显式选择目标并经宿主预览确认", async () => {
    const source = await readFile(moduleUrl, "utf8");
    assert.match(source, /context\.originals\.preview\("materials\.exportOriginal"/);
    assert.match(source, /context\.originals\.confirm\(ticket\.token\)/);
    assert.match(source, /form\.addEventListener\("input", reset\)/);
    assert.doesNotMatch(source, /executeAction\("materials\.exportOriginal"/);
});

test("精准查询跨页沿用条件、过滤空白、拒绝过期响应和不完整结果", async () => {
    const { createMaterialSearchPager } = await import(moduleUrl);
    const calls = [];
    let stale;
    const pager = createMaterialSearchPager(async (name, args) => {
        calls.push([name, args]);
        if (args.title === "旧请求") return new Promise((resolve) => { stale = resolve; });
        if (args.title === "截断") return { status: "TRUNCATED" };
        if (args.title === "失效") throw new Error("从第一页重新查询");
        return { items: [{ id: args.cursor ? "b" : "a" }], total: 2, count: 1,
            offset: args.cursor ? 1 : 0, hasMore: !args.cursor, nextCursor: args.cursor ? "" : "c1" };
    });
    const oldPage = pager.load("first", { title: "旧请求" });
    const first = await pager.load("first", { title: "  评审 ", keyword: " ", tag: "复盘" });
    stale({});
    assert.equal(await oldPage, null);
    assert.equal(first.canPrevious, false);
    assert.equal((await pager.load("next")).items[0].id, "b");
    assert.deepEqual(calls.at(-1), ["materials.search", { title: "评审", tag: "复盘", cursor: "c1" }]);
    assert.equal(await pager.load("next"), null);
    assert.equal((await pager.load("prev")).items[0].id, "a");
    assert.deepEqual(calls.at(-1), ["materials.search", { title: "评审", tag: "复盘" }]);
    await assert.rejects(pager.load("first", { title: "截断" }), /结果不完整/);
    await assert.rejects(pager.load("first", { title: "失效" }), /第一页/);
    pager.reset();
    assert.equal(await pager.load("next"), null);
});

test("module_materials filters metadata locally and formats file sizes", async () => {
    const {
        formatBytes,
        materialDropTitle,
        materialFormatGroup,
        materialHasFileDrag,
        materialSummarySupported,
        materialUploadIssue,
        materialMatches
    } = await import(moduleUrl);
    const item = {
        title: "系统设计资料",
        fileName: "architecture.pdf",
        category: "课程",
        format: "PDF",
        description: "架构设计讲义",
        tags: ["系统", "设计"]
    };

    assert.equal(materialMatches(item, { keyword: "架构" }), true);
    assert.equal(materialMatches(item, { keyword: "设计", category: "课程" }), true);
    assert.equal(materialMatches(item, { format: "pdf" }), true);
    assert.equal(materialMatches(item, { keyword: "设计", format: "DOCX" }), false);
    assert.equal(formatBytes(0), "0 B");
    assert.equal(formatBytes(1536), "1.5 KB");
    assert.equal(formatBytes("bad"), "大小未知");
    assert.equal(materialSummarySupported("pdf"), true);
    assert.equal(materialSummarySupported("PNG"), true);
    assert.equal(materialSummarySupported("mp4"), false);
    assert.equal(materialFormatGroup("xlsx"), "sheet");
    assert.equal(materialFormatGroup("pptx"), "slide");
    assert.equal(materialFormatGroup("webm"), "video");
});

test("module_materials accepts file drags and rejects unsupported or oversized files", async () => {
    const {
        materialDialogBlocksDrop,
        materialDropTitle,
        materialHasFileDrag,
        materialUploadIssue
    } = await import(moduleUrl);

    assert.equal(materialHasFileDrag({ types: ["Files"] }), true);
    assert.equal(materialHasFileDrag({ types: ["text/plain"] }), false);
    assert.equal(materialHasFileDrag(null), false);
    assert.equal(materialUploadIssue({ name: "讲义.pdf", size: 1024 }), "");
    assert.equal(materialUploadIssue({ name: "脚本.exe", size: 1024 }), "该文件格式暂不支持。");
    assert.equal(
        materialUploadIssue({ name: "大文件.mp4", size: 64 * 1024 * 1024 + 1 }),
        "文件不能超过 64 MB。"
    );
    assert.equal(materialDropTitle("系统设计.pdf"), "系统设计");
    assert.equal(materialDropTitle("无扩展名"), "无扩展名");
    assert.equal(materialDialogBlocksDrop({ querySelector: () => ({}) }), true);
    assert.equal(materialDialogBlocksDrop({ querySelector: () => null }), false);
    assert.equal(materialDialogBlocksDrop(null), false);
});

test("module_materials skips cached, failed, trashed and unsupported auto summaries", async () => {
    const {
        MATERIAL_SUMMARY_CACHE,
        materialAutoSummaryCandidates
    } = await import(moduleUrl);
    MATERIAL_SUMMARY_CACHE.clear();
    MATERIAL_SUMMARY_CACHE.set("ready", { status: "ready", text: "已有摘要" });
    MATERIAL_SUMMARY_CACHE.set("failed", { status: "error", message: "失败" });
    MATERIAL_SUMMARY_CACHE.set("loading", { status: "loading" });
    const items = [
        { id: "ready", format: "PDF", status: "ACTIVE" },
        { id: "failed", format: "DOCX", status: "ACTIVE" },
        { id: "loading", format: "XLSX", status: "ACTIVE" },
        { id: "video", format: "MP4", status: "ACTIVE" },
        { id: "trashed", format: "TXT", status: "TRASHED" },
        { id: "new", format: "TXT", status: "ACTIVE" },
        { id: "new", format: "TXT", status: "ACTIVE" }
    ];

    assert.deepEqual(
        materialAutoSummaryCandidates(items, MATERIAL_SUMMARY_CACHE)
            .map((item) => item.id),
        ["new"]
    );
    assert.equal(MATERIAL_SUMMARY_CACHE.get("ready").text, "已有摘要");
    MATERIAL_SUMMARY_CACHE.clear();
});

test("module_materials fills two summary slots and prioritizes the latest selection", async () => {
    const { runMaterialAutoSummaryQueue } = await import(moduleUrl);
    const started = [];
    const complete = new Map();
    let selectedId = "second";
    let running = true;
    const finished = runMaterialAutoSummaryQueue(
        ["first", "second", "third", "fourth"].map((id) => ({ id })),
        {
            selectedId: () => selectedId,
            canRun: () => running,
            generate: ({ id }) => {
                started.push(id);
                return new Promise((resolve) => complete.set(id, resolve));
            }
        }
    );

    assert.deepEqual(started, ["second", "first"]);
    selectedId = "fourth";
    complete.get("first")();
    await Promise.resolve();
    assert.deepEqual(started, ["second", "first", "fourth"]);

    running = false;
    complete.get("second")();
    complete.get("fourth")();
    await finished;
    assert.deepEqual(started, ["second", "first", "fourth"]);
});

test("module_materials drains in-flight summaries after a rate limit", async () => {
    const { runMaterialAutoSummaryQueue } = await import(moduleUrl);
    const started = [];
    let completeInFlight;
    const inFlight = new Promise((resolve) => { completeInFlight = resolve; });
    const finished = runMaterialAutoSummaryQueue(
        ["limited", "in-flight", "waiting"].map((id) => ({ id })),
        {
            selectedId: () => "",
            canRun: () => true,
            generate: ({ id }) => {
                started.push(id);
                return id === "limited" ? false : inFlight;
            }
        }
    );

    await Promise.resolve();
    completeInFlight();
    await finished;
    assert.deepEqual(started, ["limited", "in-flight"]);
});

test("module_materials refreshes only on terminal module events", async () => {
    const { materialDataEvent } = await import(moduleUrl);
    const moduleId = "module_materials";

    assert.equal(materialDataEvent({
        type: "STEP",
        moduleId,
        status: "COMPLETED"
    }, moduleId), true);
    assert.equal(materialDataEvent({
        type: "ROLLBACK_STEP",
        moduleId,
        status: "FAILED"
    }, moduleId), true);
    assert.equal(materialDataEvent({
        type: "STEP",
        moduleId,
        status: "RUNNING"
    }, moduleId), false);
    assert.equal(materialDataEvent({
        type: "STEP",
        moduleId: "module_todo",
        status: "COMPLETED"
    }, moduleId), false);
});

test("module_materials builds stable local graph edges without duplicates", async () => {
    const {
        materialGraphHopLevels,
        materialLocalRelations,
        materialRelationKey
    } = await import(moduleUrl);
    const items = [
        { id: "b", title: "资料 B", category: "课程", tags: ["架构"] },
        { id: "a", title: "资料 A", category: "课程", tags: ["架构", "设计"] },
        { id: "c", title: "资料 C", category: "课程", tags: ["设计"] }
    ];
    const edges = materialLocalRelations(items, 10);

    assert.equal(materialRelationKey("a", "b", "related"), materialRelationKey("b", "a", "related"));
    assert.notEqual(materialRelationKey("a", "b", "supports"), materialRelationKey("b", "a", "supports"));
    assert.ok(edges.some((edge) => edge.relationType === "related"));
    assert.ok(edges.some((edge) => edge.relationType === "same_topic" && edge.label === "标签：架构"));
    assert.equal(
        new Set(edges.map((edge) =>
            materialRelationKey(edge.sourceItemId, edge.targetItemId, edge.relationType)
        )).size,
        edges.length
    );

    const network = [
        ["b", "a"], ["a", "c"], ["b", "c"], ["b", "d"], ["e", "d"], ["x", "y"]
    ].map(([sourceItemId, targetItemId]) => ({ sourceItemId, targetItemId }));
    assert.deepEqual(materialGraphHopLevels("a", network),
        new Map([["a", 0], ["b", 1], ["c", 1], ["d", 2], ["e", 3]]));
    assert.deepEqual(materialGraphHopLevels("isolated", network), new Map([["isolated", 0]]));
});

test("module_materials exposes guarded import, open, batch trash and cleanup paths", async () => {
    const source = await readFile(moduleUrl, "utf8");

    assert.match(source, /context\.executeActionWithFile\(/);
    assert.match(source, /"materials\.trash"/);
    assert.match(source, /"materials\.restore"/);
    assert.match(source, /"materials\.open"/);
    assert.match(source, /"materials\.openWith"/);
    assert.match(source, /materials-ui-row-open/);
    assert.match(source, /materials-ui-row-more/);
    assert.match(source, /materials-ui-batch-bar/);
    assert.match(source, /toggleBatchMode/);
    assert.match(source, /trashSelectedItems/);
    assert.match(source, /selectedIds/);
    assert.match(source, /renderDetailSummary/);
    assert.match(source, /new MutationObserver/);
    assert.match(source, /unsubscribeEvents\?\.\(\)/);
    assert.match(source, /confirmDialog\.ask/);
    assert.match(source, /file\.size > MAX_UPLOAD_BYTES/);
    assert.match(source, /autoSummarizeAll/);
    assert.match(source, /summaries: MATERIAL_SUMMARY_CACHE/);
    assert.match(source, /context\.summarizeModuleData\(/);
    assert.match(source, /context\.analyzeModuleRelations\(/);
    assert.match(source, /materials\.relation\.create/);
    assert.match(source, /materials\.relation\.update/);
    assert.match(source, /materials\.relation\.archive/);
    assert.match(source, /materials-ui-graph-svg/);
    assert.match(source, /materialLocalRelations/);
    assert.match(source, /confirmed: true/);
    assert.match(source, /const categoryKey = graphCategoryKey\(\)/);
    assert.match(source, /state\.aiRelationRuns\.set\(categoryKey/);
    assert.match(source, /itemIds: nodes\.map/);
    assert.match(source, /state\.view === "trash" \? state\.trashItems : state\.activeItems/);
    assert.match(source, /forceRegenerate: manual && current\?\.status === "ready"/);
    assert.match(source, /context\.saveSettings\(/);
    assert.match(source, /new AbortController\(\)/);
    assert.match(source, /uploadController\?\.abort\(\)/);
    assert.match(source, /materials-ui-upload-alert/);
    assert.match(source, /dataset\.orderlyFileDropZone/);
    assert.match(source, /uploadController\.signal/);
    assert.match(source, /context\.stageModuleUpload\(/);
    assert.match(source, /context\.cleanupModuleUpload\(/);
    assert.match(source, /materialDialogBlocksDrop\(root\)/);
    assert.match(source, /context\.executeAction\(\s*"materials\.import"/);
    assert.doesNotMatch(source, /openAiWithText/);
});

test("materials list recognizes double-clicks without rebuilding the selected row", async () => {
    const source = await readFile(moduleUrl, "utf8");
    const row = source.slice(source.indexOf("function materialRow("), source.indexOf("async function openMaterial("));
    const click = row.slice(row.indexOf('row.addEventListener("click"'), row.indexOf('row.addEventListener("dblclick"'));
    assert.match(click, /renderDetail\(item\)/);
    assert.doesNotMatch(click, /renderView\(|replaceChildren\(/);
    assert.match(row, /dblclick[\s\S]*?state\.view !== "active" \|\| state\.selectionMode[\s\S]*?closest\("\.materials-ui-row-actions"\)[\s\S]*?void openMaterial\(item\)/);
    assert.match(row, /event\.detail <= 1\) void openMaterial\(item\)/);
});

async function uploadFixture(overrides = {}, refreshData = async () => {}) {
    const source = await readFile(moduleUrl, "utf8");
    const { materialUploadIssue, materialDropTitle } = await import(moduleUrl);
    const uploads = source.slice(source.indexOf("async function startImmediateUploads("),
        source.indexOf("async function localTextDialog("));
    const timers = new Map();
    const messages = [];
    const context = {
        async stageModuleUpload() {}, async executeAction() {}, async cleanupModuleUpload() {},
        toast: (...args) => messages.push(args), ...overrides
    };
    const api = runInNewContext(`
        let uploadInProgress = false, uploadCancelRequested = false, uploadController, uploadAlertTimer = null;
        ${uploads}
        const uploadAlert = createUploadAlert();
        ({ ...uploadAlert, start: startImmediateUploads, cancelUpload: cancelActiveUpload })
    `, {
        context, AbortController, materialUploadIssue, materialDropTitle,
        materialFileExtension: () => "txt", createUploadId: () => "test", normalizeFileType: (file) => file,
        workspace: { isConnected: true }, refreshData,
        window: {
            setTimeout(fn, ms) { timers.set(fn, ms); return fn; },
            clearTimeout(fn) { timers.delete(fn); }
        },
        make: () => ({
            dataset: {}, textContent: "", append() {}, addEventListener() {},
            setAttribute(key, value) { this[key] = value; }
        })
    });
    return { ...api, timers, messages };
}

const uploadFile = (name) => ({ name, size: 100, type: "text/plain" });

test("资料上传只礼貌播报批次进度，逐个文件的更新不触发警报", async () => {
    const f = await uploadFixture({
        async stageModuleUpload(_, file) {
            assert.equal(f.alert["aria-busy"], "true");
            assert.equal(f.detail.textContent, file.name);
            assert.equal(f.status.textContent, "正在上传资料，准备上传 2 个文件");
            assert.equal(f.failure.textContent, "");
        }
    });
    await f.start([uploadFile("a.txt"), uploadFile("b.txt")]);
    assert.equal(f.alert.role, undefined);
    assert.equal(f.alert["aria-live"], undefined);
    assert.equal(f.status.role, "status");
    assert.equal(f.status["aria-live"], "polite");
    assert.equal(f.failure.role, "alert");
    assert.equal(f.alert["aria-busy"], "false");
    assert.equal(f.alert.dataset.state, "success");
    assert.equal(f.status.textContent, "资料上传完成，已导入 2 个文件");
    assert.equal(f.failure.textContent, "");
    assert.equal(f.cancel.hidden, true);
    assert.deepEqual([...f.timers.values()], [2200]);
});

test("主动取消与意外中断分开反馈，保留失败和清理说明，下一批重置警报", async () => {
    let attempt = 0;
    const canceled = [];
    const f = await uploadFixture({
        async stageModuleUpload(_, file, { signal }) {
            attempt++;
            if (attempt === 2) throw new Error("上传不可用");
            if (attempt === 1 || attempt === 3) {
                f.cancelUpload();
                canceled.push(signal.aborted);
            }
            if (attempt <= 4) throw Object.assign(new Error("中途断开"), { name: "AbortError" });
        },
        async cleanupModuleUpload() { throw new Error("稍后清理"); }
    });
    const a = uploadFile("a.txt"), b = uploadFile("b.txt");
    await f.start([a]);
    assert.equal(f.alert.dataset.state, "cancelled");
    assert.match(f.status.textContent, /已取消上传请求.*暂存清理/);
    assert.equal(f.failure.textContent, "");
    await f.start([a, b]);
    assert.equal(f.alert.dataset.state, "error");
    assert.equal(f.status.textContent, "");
    assert.match(f.failure.textContent, /资料上传失败.*a.txt：上传不可用.*已取消剩余上传.*暂存/);
    assert.deepEqual(canceled, [true, true]);
    await f.start([b, a]);
    assert.match(f.failure.textContent, /资料上传失败.*b.txt：中途断开.*1 个未继续上传/);
    assert.deepEqual([...f.timers.values()], [6500]);
    await f.start([a]);
    assert.equal(f.failure.textContent, "");
    assert.match(f.status.textContent, /上传完成/);
    assert.equal(f.timers.size, 1);
});

test("预检拒绝和导入失败不会误报全部成功，单批失败原因只出现一次", async () => {
    const f = await uploadFixture({
        async executeAction(name, args) {
            assert.equal(name, "materials.import");
            if (args.fileName === "b.txt") throw new Error("资料已存在");
        }
    });
    const invalid = uploadFile("test.zip");
    await f.start([invalid]);
    assert.equal(f.messages[0][1], "error");
    await f.start([invalid, uploadFile("a.txt"), uploadFile("b.txt")]);
    assert.equal(f.messages.length, 1);
    assert.equal(f.alert.dataset.state, "error");
    assert.match(f.failure.textContent, /部分资料未上传.*已导入 1 个文件.*1 个失败：b.txt：资料已存在.*已跳过 1 个文件.*test.zip/);
    assert.equal(f.detail.textContent.split("资料已存在").length, 2);
});

test("上一批列表刷新迟到时，不隐藏或覆盖下一批上传进度", async () => {
    function deferred() {
        let resolve;
        const promise = new Promise((done) => { resolve = done; });
        return { promise, resolve };
    }
    const refresh = deferred();
    const staged = deferred();
    const firstResult = deferred();
    const f = await uploadFixture({
        async stageModuleUpload(_, file) {
            if (file.name === "b.txt") await staged.promise;
        }
    }, () => { firstResult.resolve(); return refresh.promise; });
    const first = f.start([uploadFile("a.txt")]);
    await firstResult.promise;
    const second = f.start([uploadFile("b.txt")]);
    refresh.resolve();
    await first;
    assert.equal(f.detail.textContent, "b.txt");
    assert.equal(f.alert.dataset.state, "uploading");
    assert.equal(f.cancel.hidden, false);
    assert.equal(f.timers.size, 0);
    staged.resolve();
    await second;
    assert.equal(f.alert.dataset.state, "success");
});
