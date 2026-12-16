// Optional end-to-end acceptance driven by ai/evals/chat_task_browser.py.
import assert from "node:assert/strict";
import { chromium } from "playwright-core";

const [url, rootId, edge, screenshotDirectory] = process.argv.slice(2);
const target = new URL(url);
assert.equal(target.protocol, "http:");
assert.equal(target.hostname, "127.0.0.1");
assert.ok(target.port);
assert.ok(rootId && edge);
const browser = await chromium.launch({
    executablePath: edge,
    headless: true,
    args: ["--disable-background-networking", "--no-default-browser-check"]
});
const checked = [];
try {
    for (const [surface, theme] of [["home", "living-chronicle"], ["dock", "paper"]]) {
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const requests = [];
        const errors = [];
        await context.route("**/*", (route) =>
            new URL(route.request().url()).origin === target.origin ? route.continue() : route.abort());
        await context.addInitScript(({ theme }) => {
            localStorage.setItem("orderly.settings.v1", JSON.stringify({
                theme, motion: "none", aiIcon: "spark", aiPanelWidth: 460, notifications: true,
                moduleOrderIds: []
            }));
        }, { theme });
        const page = await context.newPage();
        page.on("pageerror", error => errors.push(error.stack || error.message));
        page.on("request", request => {
            if (!["POST", "PUT"].includes(request.method())) return;
            const path = new URL(request.url()).pathname;
            if (path.startsWith("/api/ai/") || path.startsWith("/api/executions/")) {
                requests.push({ path, payload: request.headers()["content-type"]?.includes("application/json") ? request.postDataJSON() : null });
            }
        });
        const box = page.locator("#ai-dock");
        const input = page.locator("#ai-composer-input");
        const panel = page.locator("#ai-plan-panel");
        const execute = page.locator("#ai-run-button");
        const review = page.locator("#ai-chat-task-submit");
        const cancel = page.locator("#ai-cancel-task");
        const receipt = page.locator("#ai-execution-receipt");
        const chat = page.locator("#ai-mode-chat");
        const task = page.locator("#ai-mode-task");
        const result = page.locator("#ai-workspace-result");
        const textAt = (selector, part) => page.waitForFunction(
            ([sel, t]) => document.querySelector(sel)?.textContent.includes(t), [selector, part]);
        async function checkFiles(expected) {
            const list = new URL("/api/modules/module_fs/query/fs.list", target);
            list.searchParams.set("rootId", rootId);
            const response = await fetch(list);
            assert.equal(response.status, 200);
            const data = await response.json();
            assert.deepEqual((data.entries ?? data.payload?.entries).map(x => x.name).sort(), [...expected].sort());
        }
        const confirmed = () => requests.filter(r => /\/confirm$/.test(r.path)).length;
        const turns = () => requests.filter(r => r.path === "/api/ai/turns").map(r => r.payload);
        async function afterReceipt(status, copy, anOpenPanelWasClosed = true) {
            await textAt("#ai-execution-receipt", copy);
            assert.equal(await receipt.getAttribute("data-status"), status);
            if (anOpenPanelWasClosed) assert.equal(await panel.getAttribute("aria-hidden"), "true");
            await input.hover();
            await page.waitForTimeout(180);
            assert.equal(await box.getAttribute("data-popover"), "closed");
            assert.equal(await page.locator("#nav-ai-result-layer .nav-ai-result").count(), 0);
            assert.equal(await page.locator("dialog[open]").count(), 0);
            assert.equal(await page.locator("#toast.is-visible[data-feedback-source='ai-task-preview']").count(), 0);
        }
        async function use(text, chatTask = false) {
            await input.fill(text);
            if (chatTask) await review.click();
            else await page.locator("#ai-send-button").click();
        }
        async function confirmWithHistory() {
            const response = page.waitForResponse(r => new URL(r.url()).pathname.endsWith("/confirm"));
            await execute.click();
            const data = await (await response).json();
            assert.ok(data.executionId);
            const persisted = await fetch(new URL("/api/executions/" + encodeURIComponent(data.executionId), target));
            assert.equal(persisted.status, 200);
            assert.equal((await persisted.json()).status, data.status);
            return data;
        }
        try {
            await page.goto(target.href, { waitUntil: "domcontentloaded" });
            await box.waitFor();
            await page.waitForFunction(() => document.querySelector("#ai-dock")?.dataset.aiConfigured === "true");
            if (surface === "home") {
                await page.waitForFunction(() => document.querySelector("#ai-dock")?.hasAttribute("data-workspace"));
                const slot = page.locator(".chronicle-composer-slot");
                await slot.hover();
                await input.focus();
                assert.equal(await page.locator(".chronicle-dial[data-idle]").count(), 1);
                assert.equal(await page.locator("html").getAttribute("data-theme"), "living-chronicle");
            } else {
                assert.equal(await box.getAttribute("data-workspace"), null);
                await page.locator("#ai-launcher").click();
            }
            await chat.click();
            await input.fill("合成聊天 " + surface);
            await input.press("Enter");
            await textAt("#ai-plan-list", "合成普通聊天答复");
            assert.equal(turns().length, 0);
            assert.equal(requests.filter(r => r.path === "/api/ai/chat").length, 1);
            assert.equal(await chat.getAttribute("aria-pressed"), "true");

            if (surface === "home") {
                // Open both a populated chat and the real task request from inside it.
                assert.equal(await page.locator("#ai-composer-toolbar").evaluate(n => getComputedStyle(n).visibility), "hidden");
            }
            await use("合成查草稿 " + surface, true);
            await textAt("#ai-plan-title", "合成选择");
            assert.equal(await chat.getAttribute("aria-pressed"), "true");
            const baseAsk = turns().at(-1);
            assert.equal(baseAsk.requireConfirmation, true);
            assert.equal(baseAsk.conversationId, null);
            assert.equal(await page.locator("#ai-chat-task-submit").isVisible(), false);
            await page.getByRole("button", { name: "合成甲", exact: true }).click();
            await textAt("#ai-plan-title", "合成查询结果");
            assert.ok(turns().at(-1).conversationId);
            assert.equal(turns().at(-1).requireConfirmation, true);
            assert.equal(confirmed(), 0);
            await checkFiles(["占位.txt"]);

            // Both a canceled write and a successful write use the real Java preview.
            await use("合成取消 " + surface, true);
            await textAt("#ai-plan-title", "合成取消 " + surface);
            assert.equal(await execute.isEnabled(), true);
            await page.locator("#toast.is-visible[data-feedback-source='ai-task-preview']").waitFor();
            await checkFiles(["占位.txt"]);
            assert.equal(confirmed(), 0);
            await cancel.click();
            await afterReceipt("cancelled", "未执行任何动作");
            await checkFiles(["占位.txt"]);
            assert.equal(confirmed(), 0);
            await use("合成写入 " + surface, true);
            await textAt("#ai-plan-title", "合成写入 " + surface);
            await checkFiles(["占位.txt"]);
            const completed = await confirmWithHistory();
            assert.equal(completed.status, "COMPLETED");
            await afterReceipt("completed", "已创建目录：合成完成-" + surface);
            await checkFiles(["占位.txt", "合成完成-" + surface]);
            assert.equal(await chat.getAttribute("aria-pressed"), "true");
            assert.equal(await result.isVisible(), true);
            if (screenshotDirectory) {
                await page.screenshot({ path: screenshotDirectory + "/" + surface + "-inline.png" });
            }
            await result.click(); // Only explicit history reopening; no execution popup.
            await textAt("#ai-plan-list", "合成普通聊天答复");
            await textAt("#ai-plan-list", "任务结果");
            // Main task mode, same product entry, with a failing confirmation.
            await page.locator("#ai-plan-close").click();
            if (surface === "home") await input.focus();
            const reset = page.waitForResponse(r => new URL(r.url()).pathname === "/api/ai/chat/reset");
            await page.locator("#ai-chat-new").click();
            assert.equal((await reset).status(), 204);
            await page.waitForFunction(() => !document.querySelector("#ai-composer-input")?.disabled);
            assert.doesNotMatch(await page.locator("#ai-plan-list").textContent(), /合成普通聊天答复/);
            await task.click();
            assert.equal(await task.getAttribute("aria-pressed"), "true");
            await use("合成失败 " + surface);
            await textAt("#ai-plan-title", "合成失败 " + surface);
            await checkFiles(["占位.txt", "合成完成-" + surface]);
            const failed = await confirmWithHistory();
            assert.match(failed.status, /^FAILED/);
            await afterReceipt("failed", "执行失败");
            await checkFiles(["占位.txt", "合成完成-" + surface]);
            assert.equal(confirmed(), 2);

            // Verify the actual result of the reviewed copy, not the preview or the model's suggested title.
            const fromChat = surface === "dock";
            if (fromChat) await chat.click();
            const goal = "请将高数验收样本中的《2026 高数期末 A 卷.pdf》复制导入「高数」，保留原件，先让我确认。";
            const readCopies = async () => {
                const response = await fetch(new URL("/api/modules/module_materials/query/materials.list", target));
                assert.equal(response.status, 200);
                return (await response.json()).items;
            };
            const before = await readCopies();
            const requested = page.waitForResponse(r => new URL(r.url()).pathname === "/api/ai/turns"
                && r.request().method() === "POST");
            await use(goal, fromChat);
            const proposal = await (await requested).json();
            assert.equal(proposal.kind, "PLAN", proposal.message);
            assert.equal(proposal.plan.status, "PREVIEW");
            assert.equal(proposal.plan.steps.length, 1);
            assert.equal(proposal.plan.steps[0].arguments.path, "2026/2026 高数期末 A 卷.pdf");
            await execute.waitFor({ state: "visible" });
            assert.deepEqual(await readCopies(), before);
            assert.equal(confirmed(), 2);
            if (screenshotDirectory) await page.screenshot({ path: screenshotDirectory + "/" + surface + "-copy-plan.png" });
            const copied = await confirmWithHistory();
            assert.equal(copied.status, "COMPLETED");
            assert.equal(copied.steps.length, 1);
            assert.equal(copied.steps[0].actionId, "materials.importFile");
            assert.equal(copied.steps[0].status, "COMPLETED");
            assert.equal(copied.steps[0].output.fileName, "2026 高数期末 A 卷.pdf");
            assert.equal(copied.steps[0].output.category, "高数");
            assert.equal((await readCopies()).length, before.length + 1);
            const expected = "已将《2026 高数期末 A 卷.pdf》复制导入「高数」，原件已保留。";
            await afterReceipt("completed", expected);
            assert.equal(await receipt.innerText(), expected);
            assert.equal(await (fromChat ? chat : task).getAttribute("aria-pressed"), "true");
            assert.equal(confirmed(), 3);
            if (screenshotDirectory) await page.screenshot({ path: screenshotDirectory + "/" + surface + "-copy.png" });
            assert.equal(errors.length, 0, errors.join("\n"));
            checked.push({ surface, queries: 3, copyReceipt: expected, clarification: true, cancelled: true, completed: true,
                failed: failed.status, endStateUnchangedAfterFailure: true, successfulExecutionId: completed.executionId });
            const rollback = await fetch(new URL("/api/executions/" + encodeURIComponent(completed.executionId) + "/rollback", target), {
                method: "POST"
            });
            assert.equal(rollback.status, 200);
            assert.equal((await rollback.json()).status, "ROLLED_BACK");
            await checkFiles(["占位.txt"]);
        } finally {
            await context.close();
        }
    }
    console.log(JSON.stringify(checked));
} finally {
    await browser.close();
}
