import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { normalizeModuleUi } from "../../../../frontend/src/modules.js";

const samples = new URL("../../../../../contracts/samples/", import.meta.url);

async function readSample(relativePath) {
    return JSON.parse(await readFile(new URL(relativePath, samples), "utf8"));
}

test("valid module UI sample passes runtime normalization", async () => {
    const ui = normalizeModuleUi("module_demo", await readSample("valid/module-ui.json"));

    assert.equal(ui.version, 1);
    assert.equal(ui.view.id, "demo");
    assert.equal(ui.card.queryId, "demo.list");
    assert.equal(ui.script, "module.js");
    assert.equal(ui.style, "module.css");
    assert.deepEqual(ui.assets, {});
});

test("invalid module UI sample rejects unsafe asset paths", async () => {
    const sample = await readSample("invalid/module-ui-unsafe-asset.json");
    assert.throws(() => normalizeModuleUi("module_demo", sample), /资源名非法/);
});

test("module UI sample accepts declared local SVG icons", async () => {
    const ui = normalizeModuleUi("module_demo", await readSample("valid/module-ui-icons.json"));

    assert.deepEqual(ui.icons, {
        materials: "icons/materials.svg"
    });
    assert.equal(ui.view.icon, "materials");
    assert.equal(ui.card.icon, "materials");
});

test("module UI icons reject traversal and unsupported file types", async () => {
    const traversal = await readSample("invalid/module-ui-icon-unsafe-asset.json");
    assert.throws(() => normalizeModuleUi("module_demo", traversal), /图标签名非法/);

    const unsupported = await readSample("invalid/module-ui-icon-unsupported-type.json");
    assert.throws(() => normalizeModuleUi("module_demo", unsupported), /图标签名非法/);
});

test("module UI sample accepts declared local image assets", async () => {
    const ui = normalizeModuleUi("module_demo", await readSample("valid/module-ui-assets.json"));

    assert.deepEqual(ui.assets, {
        hero: "assets/hero.png",
        diagram: "assets/diagram.jpg"
    });
});

test("module UI image assets reject traversal roots and unsupported animation types", async () => {
    const unsafe = await readSample("invalid/module-ui-image-unsafe-asset.json");
    assert.throws(() => normalizeModuleUi("module_demo", unsafe), /图片资源名非法/);

    const unsupported = await readSample("invalid/module-ui-image-unsupported-type.json");
    assert.throws(() => normalizeModuleUi("module_demo", unsupported), /图片资源名非法/);
});

test("declarative settings sample normalizes every supported field type", async () => {
    const ui = normalizeModuleUi("module_demo", await readSample("valid/module-ui-settings.json"));

    assert.deepEqual(
        ui.settings.fields.map(({ key, type }) => [key, type]),
        [
            ["showDetails", "boolean"],
            ["pageSize", "integer"],
            ["sortBy", "select"],
            ["note", "text"]
        ]
    );
    assert.equal(ui.settings.fields[1].default, 20);
    assert.deepEqual(
        ui.settings.fields[2].options.map((option) => option.value),
        ["name", "modified"]
    );
});

test("declarative settings reject duplicate keys", async () => {
    const sample = await readSample("invalid/module-ui-settings-duplicate-key.json");
    assert.throws(() => normalizeModuleUi("module_demo", sample), /设置键重复/);
});
