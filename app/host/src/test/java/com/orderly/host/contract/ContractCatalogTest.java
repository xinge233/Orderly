package com.orderly.host.contract;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import org.junit.jupiter.api.Test;

import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.charset.StandardCharsets;
import java.util.Enumeration;
import java.util.Map;
import java.util.UUID;
import java.util.function.Consumer;
import java.util.jar.JarEntry;
import java.util.jar.JarFile;
import java.util.jar.JarOutputStream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/** 外部 JAR 发现、严格契约绑定与重复声明失败路径。 */
class ContractCatalogTest {

    private final ObjectMapper objectMapper = new ObjectMapper();

    @Test
    void missingModuleDirectoryIsAnEmptyCatalog() throws Exception {
        Path missing = Path.of("target", "missing-modules-" + UUID.randomUUID()).toAbsolutePath();
        try (ContractCatalog catalog = new ContractCatalog(objectMapper, missing.toString())) {
            assertThat(catalog.modules()).isEmpty();
            assertThatThrownBy(() -> catalog.requireExecutor("module_fs"))
                    .isInstanceOf(IllegalArgumentException.class);
        }
    }

    @Test
    void jarNameMustMatchContractModuleId() throws Exception {
        Path directory = testDirectory("module-id-mismatch");
        Path source = stagedJar("module_calendar.jar");
        Files.copy(source, directory.resolve("a.jar"));

        assertThatThrownBy(() -> new ContractCatalog(objectMapper, directory.toString()))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("JAR 名和契约 moduleId 必须一致");
    }

    @Test
    void duplicateActionsFailAtStartup() throws Exception {
        Path directory = testDirectory("duplicate-action");
        rewriteStagedJar(directory.resolve("module_calendar.jar"), "module_calendar.json", root -> {
            ArrayNode actions = (ArrayNode) root.path("actions");
            actions.add(actions.get(0).deepCopy());
        });

        assertThatThrownBy(() -> new ContractCatalog(objectMapper, directory.toString()))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("重复动作契约");
    }

    @Test
    void duplicateQueriesFailAtStartup() throws Exception {
        Path directory = testDirectory("duplicate-query");
        rewriteStagedJar(directory.resolve("module_calendar.jar"), "module_calendar.json", root -> {
            ArrayNode queries = (ArrayNode) root.path("queries");
            queries.add(queries.get(0).deepCopy());
        });

        assertThatThrownBy(() -> new ContractCatalog(objectMapper, directory.toString()))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("重复查询契约");
    }

    @Test
    void plannerRuleMustReferenceOwnedAction() throws Exception {
        Path directory = testDirectory("planner-rule");
        rewriteStagedJar(directory.resolve("module_calendar.jar"), "module_calendar.json", root ->
                ((ObjectNode) root.path("plannerRules").get(0)).put("actionId", "fs.mkdir"));

        assertThatThrownBy(() -> new ContractCatalog(objectMapper, directory.toString()))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("本模块不存在的动作");
    }

    @Test
    void plannerRuleMayOmitOptionalArgumentsButMustMapRequiredArguments() throws Exception {
        var mapper = new ObjectMapper();
        try (var catalog = new ContractCatalog(mapper, Path.of("target", "missing-modules-" + UUID.randomUUID()).toString())) {
            var contract = mapper.readTree("""
                    {"moduleId":"module_hanoi","title":"Hanoi","description":"Test","order":1,
                     "actions":[{"id":"hanoi.start","title":"Start","description":"Start","risk":"READ_ONLY",
                                 "parameters":[{"name":"disks","type":"integer","required":false,"description":"Disks"}]}],
                     "queries":[],
                     "plannerRules":[{"id":"hanoi.rule.start.plain","actionId":"hanoi.start","pattern":"^start$",
                                      "argumentGroups":{},"pathArguments":[],"wholeGoal":true}]}
                    """);
            assertThat(catalog.parseAndValidateModule(contract).plannerRules().getFirst().argumentGroups()).isEmpty();
            ((ObjectNode) contract.at("/actions/0/parameters/0")).put("required", true);
            assertThatThrownBy(() -> catalog.parseAndValidateModule(contract))
                    .hasMessageContaining("argumentGroups").hasMessageContaining("hanoi.rule.start.plain/disks");
        }
    }

    @Test
    void contractWithoutMatchingExecutorFailsAtStartup() throws Exception {
        Path directory = testDirectory("contract-mismatch");
        rewriteStagedJar(directory.resolve("module_without_executor.jar"), "module_calendar.json", root ->
                root.put("moduleId", "module_without_executor"));

        assertThatThrownBy(() -> new ContractCatalog(objectMapper, directory.toString()))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("契约与执行器不一致");
    }

    @Test
    void declaredModuleIconAssetsAreServedFromTheModuleJar() throws Exception {
        Path directory = testDirectory("module-local-icon");
        rewriteStagedJar(
                directory.resolve("module_calendar.jar"),
                "orderly-ui/module.json",
                root -> root.set(
                        "icons",
                        objectMapper.createObjectNode().put("calendar-local", "icons/calendar-local.svg")
                ),
                Map.of(
                        "orderly-ui/icons/calendar-local.svg",
                        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 24 24\"></svg>"
                                .getBytes(StandardCharsets.UTF_8)
                )
        );

        try (ContractCatalog catalog = new ContractCatalog(objectMapper, directory.toString())) {
            ModuleUiAsset asset = catalog.readUiAsset("module_calendar", "icons/calendar-local.svg")
                    .orElseThrow();
            assertThat(asset.contentType()).isEqualTo("image/svg+xml");
            assertThat(asset.content()).startsWith("<svg".getBytes(StandardCharsets.UTF_8));
            assertThat(catalog.readUiAsset("module_calendar", "icons/undeclared.svg")).isEmpty();
        }
    }

    @Test
    void declaredButMissingModuleIconFailsAtStartup() throws Exception {
        Path directory = testDirectory("missing-module-icon");
        rewriteStagedJar(
                directory.resolve("module_calendar.jar"),
                "orderly-ui/module.json",
                root -> root.set(
                        "icons",
                        objectMapper.createObjectNode().put("calendar-local", "icons/calendar-local.svg")
                )
        );

        assertThatThrownBy(() -> new ContractCatalog(objectMapper, directory.toString()))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("图标资源不存在");
    }

    @Test
    void declaredModuleImageAssetsAreServedWithLocalContentType() throws Exception {
        Path directory = testDirectory("module-local-image");
        rewriteStagedJar(
                directory.resolve("module_calendar.jar"),
                "orderly-ui/module.json",
                root -> root.set(
                        "assets",
                        objectMapper.createObjectNode().put("hero", "assets/hero.png")
                ),
                Map.of(
                        "orderly-ui/assets/hero.png",
                        new byte[]{(byte) 0x89, 0x50, 0x4e, 0x47}
                )
        );

        try (ContractCatalog catalog = new ContractCatalog(objectMapper, directory.toString())) {
            ModuleUiAsset asset = catalog.readUiAsset("module_calendar", "assets/hero.png")
                    .orElseThrow();
            assertThat(asset.contentType()).isEqualTo("image/png");
            assertThat(asset.content()).containsExactly((byte) 0x89, 0x50, 0x4e, 0x47);
            assertThat(catalog.readUiAsset("module_calendar", "assets/undeclared.png")).isEmpty();
        }
    }

    @Test
    void moduleImageAssetsRejectUnsafePathsAndMissingFiles() throws Exception {
        Path unsafe = testDirectory("unsafe-module-image");
        rewriteStagedJar(
                unsafe.resolve("module_calendar.jar"),
                "orderly-ui/module.json",
                root -> root.set(
                        "assets",
                        objectMapper.createObjectNode().put("hero", "../hero.png")
                )
        );
        assertThatThrownBy(() -> new ContractCatalog(objectMapper, unsafe.toString()))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("图片资源路径非法");

        Path missing = testDirectory("missing-module-image");
        rewriteStagedJar(
                missing.resolve("module_calendar.jar"),
                "orderly-ui/module.json",
                root -> root.set(
                        "assets",
                        objectMapper.createObjectNode().put("hero", "assets/hero.png")
                )
        );
        assertThatThrownBy(() -> new ContractCatalog(objectMapper, missing.toString()))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("图片资源不存在");
    }

    private Path stagedJar(String fileName) {
        String configured = System.getProperty("orderly.modules-dir");
        assertThat(configured).as("gate/build.ps1 必须先构建外部模块 JAR").isNotBlank();
        Path jar = Path.of(configured).resolve(fileName).toAbsolutePath().normalize();
        assertThat(jar).as("外部模块 JAR 必须存在").isRegularFile();
        return jar;
    }

    private Path testDirectory(String prefix) throws IOException {
        Path directory = Path.of("target", "contract-catalog-" + prefix + "-" + UUID.randomUUID())
                .toAbsolutePath().normalize();
        Files.createDirectories(directory);
        return directory;
    }

    private void rewriteStagedJar(
            Path destination,
            String contractFileName,
            Consumer<ObjectNode> mutation
    ) throws IOException {
        rewriteStagedJar(destination, contractFileName, mutation, Map.of());
    }

    private void rewriteStagedJar(
            Path destination,
            String jsonEntrySuffix,
            Consumer<ObjectNode> mutation,
            Map<String, byte[]> additionalEntries
    ) throws IOException {
        Path source = stagedJar("module_calendar.jar");
        try (JarFile input = new JarFile(source.toFile(), false);
             JarOutputStream output = new JarOutputStream(Files.newOutputStream(destination))) {
            Enumeration<JarEntry> entries = input.entries();
            while (entries.hasMoreElements()) {
                JarEntry entry = entries.nextElement();
                output.putNextEntry(new JarEntry(entry.getName()));
                if (!entry.isDirectory()) {
                    try (InputStream stream = input.getInputStream(entry)) {
                        byte[] bytes = stream.readAllBytes();
                        if (entry.getName().equals(jsonEntrySuffix)
                                || entry.getName().endsWith("/" + jsonEntrySuffix)) {
                            ObjectNode root = (ObjectNode) objectMapper.readTree(bytes);
                            mutation.accept(root);
                            bytes = objectMapper.writeValueAsBytes(root);
                        }
                        output.write(bytes);
                    }
                }
                output.closeEntry();
            }
            for (Map.Entry<String, byte[]> addition : additionalEntries.entrySet()) {
                output.putNextEntry(new JarEntry(addition.getKey()));
                output.write(addition.getValue());
                output.closeEntry();
            }
        }
    }
}
