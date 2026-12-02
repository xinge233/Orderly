import assert from "node:assert/strict";
import test from "node:test";

import { ApiError, OrderlyApi } from "../src/api.js";

test("API client sends JSON and returns parsed payload", async () => {
    let captured;
    const api = new OrderlyApi({
        fetchImpl: async (url, options) => {
            captured = { url, options };
            return new Response(JSON.stringify({ planId: "p-1", kind: "PLAN" }), {
                status: 200,
                headers: { "Content-Type": "application/json" }
            });
        }
    });

    const result = await api.draftPlan("创建目录 归档");

    assert.equal(captured.url, "/api/plans");
    assert.equal(captured.options.method, "POST");
    assert.equal(captured.options.cache, "no-store");
    assert.equal(captured.options.headers["Content-Type"], "application/json");
    assert.deepEqual(JSON.parse(captured.options.body), { goal: "创建目录 归档" });
    assert.equal(result.planId, "p-1");
});

test("API client wraps structured server errors", async () => {
    const api = new OrderlyApi({
        fetchImpl: async () => new Response(
            JSON.stringify({ message: "计划尚未确认" }),
            { status: 409, headers: { "Content-Type": "application/json" } }
        )
    });

    await assert.rejects(
        () => api.confirmPlan("p-1", { confirmed: false, confirmation: "" }),
        (error) => {
            assert.ok(error instanceof ApiError);
            assert.equal(error.status, 409);
            assert.equal(error.message, "计划尚未确认");
            return true;
        }
    );
});

test("API client turns transport failures into a local-service message", async () => {
    const api = new OrderlyApi({
        fetchImpl: async () => {
            throw new TypeError("fetch failed");
        }
    });

    await assert.rejects(
        () => api.health(),
        (error) => error instanceof ApiError
            && error.message.includes("无法连接本地服务")
    );
});

test("API client percent-encodes plan ids", async () => {
    let requestedUrl = "";
    const api = new OrderlyApi({
        fetchImpl: async (url) => {
            requestedUrl = url;
            return new Response("{}", { status: 200 });
        }
    });

    await api.rollbackPlan("plan/a?b");
    assert.equal(requestedUrl, "/api/plans/plan%2Fa%3Fb/rollback");
});

test("API client reads dynamic module and theme catalogs", async () => {
    const urls = [];
    const api = new OrderlyApi({
        fetchImpl: async (url) => {
            urls.push(url);
            return new Response("[]", { status: 200 });
        }
    });

    await api.getModules();
    await api.getThemes();
    await api.getTheme("theme/a");

    assert.deepEqual(urls, ["/api/modules", "/api/themes", "/api/themes/theme%2Fa"]);
});

test("API client uses the module governance endpoints and action header", async () => {
    const requests = [];
    const api = new OrderlyApi({
        fetchImpl: async (url, options) => {
            requests.push({ url, options });
            return new Response("{}", { status: 200 });
        }
    });

    await api.getSystemModules();
    await api.getModulePreferences();
    await api.setModuleEnabled("module/todo", false);
    await api.saveSidebarModuleOrder(["module_todo", "module_system_control"]);
    await api.saveManagementModuleOrder(["module_todo"]);
    await api.saveModuleSettings("module/todo", { compact: true });
    await api.resetModuleSettings("module/todo");
    await api.refreshSystemModules();
    await api.openModuleFolder();
    await api.getModuleInterfaceState();
    await api.setInterfaceAiCallable("module/todo", "query", "todo.list", false);

    assert.deepEqual(requests.map(({ url }) => url), [
        "/api/system-modules",
        "/api/system/module-preferences",
        "/api/modules/module%2Ftodo/activation",
        "/api/system/module-preferences/sidebar-order",
        "/api/system/module-preferences/management-order",
        "/api/modules/module%2Ftodo/settings",
        "/api/modules/module%2Ftodo/settings/reset",
        "/api/system/modules/refresh",
        "/api/system/module-folder/open",
        "/api/system/module-interfaces",
        "/api/modules/module%2Ftodo/interfaces/query/todo.list/ai-callable"
    ]);
    assert.deepEqual(
        requests.slice(2, 7).map(({ options }) => [
            options.method,
            options.body ? JSON.parse(options.body) : null
        ]),
        [
            ["PATCH", { enabled: false }],
            ["PUT", { moduleIds: ["module_todo", "module_system_control"] }],
            ["PUT", { moduleIds: ["module_todo"] }],
            ["PUT", { compact: true }],
            ["POST", null]
        ]
    );
    assert.deepEqual(
        requests.slice(-1).map(({ options }) => [
            options.method,
            JSON.parse(options.body)
        ]),
        [["PATCH", { aiCallable: false }]]
    );
    assert.equal(requests[7].options.method, "POST");
    assert.equal(
        requests[8].options.headers["X-Orderly-Action"],
        "open-module-folder"
    );
});

test("API client reads and confirms the module AI risk level", async () => {
    const requests = [];
    const api = new OrderlyApi({
        fetchImpl: async (url, options = {}) => {
            requests.push({ url, options });
            return new Response("{}", { status: 200 });
        }
    });

    await api.getModuleAiRiskLevel("module/fs");
    await api.setModuleAiRiskLevel("module/fs", "WRITE");

    assert.deepEqual(requests.map(({ url }) => url), [
        "/api/modules/module%2Ffs/ai-risk-level",
        "/api/modules/module%2Ffs/ai-risk-level"
    ]);
    assert.equal(requests[1].options.method, "PATCH");
    assert.equal(
        requests[1].options.headers["X-Orderly-Action"],
        "set-action-ai-risk-level"
    );
    assert.deepEqual(JSON.parse(requests[1].options.body), {
        confirmed: true,
        actionAiRiskLevel: "WRITE"
    });
});

test("API client reads and prioritizes background module builds", async () => {
    const requests = [];
    const api = new OrderlyApi({
        fetchImpl: async (url, options = {}) => {
            requests.push({ url, options });
            return new Response("{}", { status: 200 });
        }
    });

    await api.getModuleBuilds();
    await api.prioritizeModuleBuild("module_todo");

    assert.deepEqual(requests.map(({ url }) => url), [
        "/api/system/module-builds",
        "/api/system/module-builds/prioritize"
    ]);
    assert.equal(requests[1].options.method, "POST");
    assert.deepEqual(JSON.parse(requests[1].options.body), {
        sourceName: "module_todo"
    });
});

test("API client reads the distribution catalog and installs only by module id", async () => {
    const requests = [];
    const api = new OrderlyApi({
        fetchImpl: async (url, options = {}) => {
            requests.push({ url, options });
            return new Response("{}", { status: 200 });
        }
    });

    await api.getModuleCatalog();
    await api.installModule("module_todo/unsafe");
    await api.getModuleInstallStatus("job/unsafe?1");

    assert.deepEqual(requests.map(({ url }) => url), [
        "/api/system/module-catalog",
        "/api/system/module-catalog/install",
        "/api/system/module-catalog/install/job%2Funsafe%3F1"
    ]);
    assert.equal(requests[1].options.method, "POST");
    assert.equal(
        requests[1].options.headers["X-Orderly-Action"],
        "install-module"
    );
    assert.deepEqual(JSON.parse(requests[1].options.body), {
        moduleId: "module_todo/unsafe"
    });
});

test("API client uses module removal endpoints with explicit action headers", async () => {
    const requests = [];
    const api = new OrderlyApi({
        fetchImpl: async (url, options = {}) => {
            requests.push({ url, options });
            return new Response("{}", { status: 200 });
        }
    });

    await api.getModuleRemovals();
    await api.removeModule("module_todo");
    await api.undoModuleRemoval("module_todo");

    assert.deepEqual(requests.map(({ url }) => url), [
        "/api/system/module-removals",
        "/api/system/module-removals",
        "/api/system/module-removals/undo"
    ]);
    assert.equal(requests[1].options.method, "POST");
    assert.equal(
        requests[1].options.headers["X-Orderly-Action"],
        "remove-module"
    );
    assert.deepEqual(JSON.parse(requests[1].options.body), {
        moduleId: "module_todo"
    });
    assert.equal(
        requests[2].options.headers["X-Orderly-Action"],
        "undo-module-removal"
    );
});

test("API client requests host shutdown with a non-simple action header", async () => {
    let captured;
    const api = new OrderlyApi({
        fetchImpl: async (url, options) => {
            captured = { url, options };
            return new Response(JSON.stringify({
                status: "STOPPING",
                message: "正在停止本地宿主与相关进程"
            }), {
                status: 202,
                headers: { "Content-Type": "application/json" }
            });
        }
    });

    const response = await api.shutdownHost();

    assert.equal(captured.url, "/api/system/shutdown");
    assert.equal(captured.options.method, "POST");
    assert.equal(captured.options.headers["X-Orderly-Action"], "shutdown");
    assert.equal(captured.options.body, undefined);
    assert.equal(response.status, "STOPPING");
});

test("API client addresses module UI and generic queries", async () => {
    const urls = [];
    const api = new OrderlyApi({
        fetchImpl: async (url) => {
            urls.push(url);
            return new Response("{}", { status: 200 });
        }
    });

    await api.getModuleUi("module demo");
    await api.queryModule("module demo", "demo.list", { path: "归档" });
    assert.deepEqual(urls, [
        "/api/modules/module%20demo/ui/module.json",
        "/api/modules/module%20demo/query/demo.list?path=%E5%BD%92%E6%A1%A3"
    ]);
    assert.equal(
        api.moduleAssetUrl("module demo", "module.js"),
        "/api/modules/module%20demo/ui/module.js"
    );
    assert.equal(
        api.moduleAssetUrl("module_fs", "icons/materials.svg"),
        "/api/modules/module_fs/ui/icons/materials.svg"
    );
});

test("API client addresses module data and control actions", async () => {
    const requests = [];
    const api = new OrderlyApi({
        fetchImpl: async (url, options = {}) => {
            requests.push({ url, options });
            return new Response("{}", { status: 200 });
        }
    });

    assert.equal(
        api.moduleDataUrl("module_calendar", "spaces/one/media.png"),
        "/api/modules/module_calendar/data/spaces/one/media.png"
    );
    await api.executeModuleAction(
        "module_calendar",
        "calendar.todo.complete",
        { id: "todo-1" },
        true
    );
    await api.summarizeModuleData(
        "module_materials",
        "files/material-1/file.md",
        { forceRegenerate: true }
    );
    await api.analyzeModuleRelations("module_materials", {
        category: "课程",
        confirmed: true,
        itemIds: ["material-1", "material-2"]
    });

    assert.equal(
        requests[0].url,
        "/api/modules/module_calendar/actions/calendar.todo.complete"
    );
    assert.equal(requests[0].options.method, "POST");
    assert.deepEqual(JSON.parse(requests[0].options.body), {
        confirmed: true,
        arguments: { id: "todo-1" }
    });
    assert.equal(
        requests[1].url,
        "/api/modules/module_materials/summary"
    );
    assert.equal(requests[1].options.method, "POST");
    assert.equal(
        requests[1].options.headers["X-Orderly-Action"],
        "summarize-module-data"
    );
    assert.deepEqual(JSON.parse(requests[1].options.body), {
        storagePath: "files/material-1/file.md",
        forceRegenerate: true
    });
    assert.equal(
        requests[2].url,
        "/api/modules/module_materials/relations/analyze"
    );
    assert.equal(
        requests[2].options.headers["X-Orderly-Action"],
        "analyze-module-relations"
    );
    assert.equal(JSON.parse(requests[2].options.body).confirmed, true);
});

test("API client stages cancellable module uploads and cleans them up", async () => {
    const requests = [];
    const api = new OrderlyApi({
        fetchImpl: async (url, options = {}) => {
            requests.push({ url, options });
            return new Response(JSON.stringify(
                url.endsWith("/uploads")
                    ? { uploadPath: "uploads/material.md", sizeBytes: 9 }
                    : { status: "CLEANED", uploadPath: "uploads/material.md" }
            ), { status: 200, headers: { "Content-Type": "application/json" } });
        }
    });
    const controller = new AbortController();
    const file = new File(["# material"], "material.md", { type: "text/markdown" });

    await api.stageModuleUpload(
        "module_materials",
        {
            uploadPath: "uploads/material.md",
            contentType: "text/markdown",
            confirmed: true
        },
        file,
        { signal: controller.signal }
    );
    await api.cleanupModuleUpload("module_materials", "uploads/material.md");

    assert.equal(requests[0].url, "/api/modules/module_materials/uploads");
    assert.equal(requests[0].options.method, "POST");
    assert.equal(requests[0].options.signal, controller.signal);
    assert.equal(
        requests[0].options.headers["X-Orderly-Action"],
        "stage-module-upload"
    );
    assert.equal(requests[0].options.body instanceof FormData, true);
    assert.equal(requests[0].options.body.get("file").name, "material.md");
    assert.deepEqual(JSON.parse(await requests[0].options.body.get("request").text()), {
        uploadPath: "uploads/material.md",
        contentType: "text/markdown",
        confirmed: true
    });
    assert.equal(
        requests[1].url,
        "/api/modules/module_materials/uploads/cleanup"
    );
    assert.equal(
        requests[1].options.headers["X-Orderly-Action"],
        "cleanup-module-upload"
    );
    assert.deepEqual(JSON.parse(requests[1].options.body), {
        uploadPath: "uploads/material.md"
    });
});

test("API client uses independent AI settings, turns and plan confirmation endpoints", async () => {
    const requests = [];
    const api = new OrderlyApi({
        fetchImpl: async (url, options = {}) => {
            requests.push({ url, options });
            return new Response("{}", { status: 200 });
        }
    });

    await api.getAiSettings();
    await api.saveAiSettings({
        mode: "DEEPSEEK",
        apiKey: "temporary-key",
        baseUrl: null,
        model: null,
        allowDeleteDirect: false
    });
    await api.testAiSettings();
    await api.interpretAiTurn({
        goal: "创建归档目录",
        conversationId: null
    });
    await api.confirmAiPlan("ai/plan?1");
    await api.clearAiSettings();

    assert.deepEqual(requests.map(({ url }) => url), [
        "/api/ai/settings",
        "/api/ai/settings",
        "/api/ai/settings/test",
        "/api/ai/turns",
        "/api/ai/plans/ai%2Fplan%3F1/confirm",
        "/api/ai/settings"
    ]);
    assert.deepEqual(
        requests.map(({ options }) => options.method),
        ["GET", "PUT", "POST", "POST", "POST", "DELETE"]
    );
    assert.deepEqual(JSON.parse(requests[3].options.body), {
        goal: "创建归档目录",
        conversationId: null
    });
    assert.deepEqual(JSON.parse(requests[1].options.body), {
        mode: "DEEPSEEK",
        apiKey: "temporary-key",
        baseUrl: null,
        model: null,
        allowDeleteDirect: false
    });
});
