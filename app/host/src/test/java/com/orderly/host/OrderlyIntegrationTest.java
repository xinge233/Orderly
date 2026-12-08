package com.orderly.host;

import com.orderly.host.api.ApiException;
import com.orderly.host.contract.ContractCatalog;
import com.orderly.host.execution.ExecutionRunResult;
import com.orderly.host.execution.ExecutionService;
import com.orderly.host.execution.ExecutionRecord;
import com.orderly.host.execution.ExecutionRecordStore;
import com.orderly.host.execution.ExecutionRecordStep;
import com.orderly.host.event.ExecutionJournal;
import com.orderly.host.modulecontrol.ModuleControlService;
import com.orderly.host.plan.PlanService;
import com.orderly.host.plan.PlanStatus;
import com.orderly.host.plan.PlanView;
import com.orderly.host.reminder.ReminderScheduler;
import com.orderly.host.runtime.FileBrowserShortcutsService;
import com.orderly.host.runtime.WorkspaceRuntime;
import com.orderly.host.system.SystemFeatureService;
import com.orderly.kernel.ModuleReminder;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.test.autoconfigure.web.servlet.AutoConfigureMockMvc;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.http.MediaType;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.ResultActions;
import org.springframework.mock.web.MockMultipartFile;

import java.util.List;
import java.util.Map;
import java.time.Duration;
import java.time.Instant;
import java.util.UUID;
import java.nio.file.Files;
import java.nio.file.Path;

import static org.hamcrest.Matchers.containsString;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.junit.jupiter.api.Assumptions.assumeTrue;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.multipart;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/** 首版端到端核心链路测试。 */
@SpringBootTest
@AutoConfigureMockMvc
class OrderlyIntegrationTest {

    private static final String TEST_DATA = "target/test-data-" + UUID.randomUUID();

    @DynamicPropertySource
    static void dataDirectory(DynamicPropertyRegistry registry) {
        registry.add("orderly.data-dir", () -> TEST_DATA);
        registry.add("orderly.themes-dir", () -> System.getProperty("orderly.themes-dir"));
    }

    @Autowired
    private ContractCatalog catalog;

    @Autowired
    private PlanService plans;

    @Autowired
    private ExecutionService execution;

    @Autowired
    private WorkspaceRuntime runtime;

    @Autowired
    private MockMvc mockMvc;

    @Autowired
    private ExecutionJournal journal;

    @Autowired
    private ExecutionRecordStore executionRecords;

    @Autowired
    private SystemFeatureService features;

    @Autowired
    private ModuleControlService moduleControl;

    @Autowired
    private ObjectMapper objectMapper;

    @Autowired
    private ReminderScheduler reminders;

    @BeforeEach
    void enablePlanning() {
        features.setPlanningEnabled(true);
    }

    @Test
    void reminderEndpointsExposeOwnerBoundPendingRemindersAndRejectNegativeSequence()
            throws Exception {
        try {
            runtime.bindModule("module_calendar").replaceReminders(List.of(
                    new ModuleReminder(
                            "event:integration-reminder",
                            "日程 · 集成提醒",
                            Instant.now().plus(Duration.ofDays(1))
                    )
            ));

            mockMvc.perform(get("/api/system/reminders/pending"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.totalCount").value(1))
                    .andExpect(jsonPath("$.items[0].moduleId").value("module_calendar"))
                    .andExpect(jsonPath("$.items[0].reminderId").value("event:integration-reminder"));

            mockMvc.perform(get("/api/system/reminders/notifications")
                            .queryParam("after", "0"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.items").isArray());

            mockMvc.perform(get("/api/system/reminders/notifications")
                            .queryParam("after", "-1"))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.code").value("INVALID_REMINDER_SEQUENCE"));
        } finally {
            reminders.cancelModule("module_calendar");
        }
    }

    @Test
    void fileRootAuthorizationRequiresConfirmationAndNeverExposesAbsolutePath() throws Exception {
        Path root = Path.of("target", "file-root-" + UUID.randomUUID()).toAbsolutePath().normalize();
        Files.createDirectories(root);
        String body = objectMapper.writeValueAsString(Map.of(
                "confirmed", true,
                "path", root.toString(),
                "label", "集成测试根",
                "allowWrite", true,
                "allowDelete", true
        ));

        MvcResult authorization = mockMvc.perform(post("/api/file-roots")
                        .header("X-Orderly-Action", "authorize-file-root")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.root.id").isString())
                .andExpect(jsonPath("$.root.label").value("集成测试根"))
                .andExpect(jsonPath("$.root.path").doesNotExist())
                .andReturn();

        String rootId = objectMapper.readTree(authorization.getResponse().getContentAsString())
                .path("root")
                .path("id")
                .asText();
        Files.writeString(root.resolve("note.txt"), "摘要测试");
        String grantBody = objectMapper.writeValueAsString(Map.of(
                "confirmed", true,
                "rootId", rootId,
                "path", "note.txt",
                "purpose", "summary"
        ));
        mockMvc.perform(post("/api/file-read-grants")
                        .header("X-Orderly-Action", "grant-file-read")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(grantBody))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.token").isString())
                .andExpect(jsonPath("$.expiresAt").isNumber())
                .andExpect(jsonPath("$.path").doesNotExist());
        assertThat(journal.snapshot())
                .allSatisfy(event -> assertThat(event.message() == null ? "" : event.message())
                        .doesNotContain(root.toString()));

        mockMvc.perform(get("/api/file-roots"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.roots[0].path").doesNotExist());

        mockMvc.perform(post("/api/file-roots/{rootId}/revoke", rootId)
                        .header("X-Orderly-Action", "revoke-file-root"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.root.id").value(rootId))
                .andExpect(jsonPath("$.root.path").doesNotExist());

        mockMvc.perform(post("/api/file-roots")
                        .header("X-Orderly-Action", "authorize-file-root")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(body.replace("\"confirmed\":true", "\"confirmed\":false")))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("INVALID_FILE_ROOT_REQUEST"));
    }

    @Test
    void manualCreationConsumesConfirmationAndNumbersDefaultNamesWithoutGrantingWriteAccess(@TempDir Path root) throws Exception {
        Path parent = Files.createDirectory(root.resolve("current"));
        Files.writeString(parent.resolve("新建文件.txt"), "已有");
        String rootId = runtime.authorizeSessionFileRoot(root.toString(), "人工创建测试").id();
        try {
            mockMvc.perform(post("/api/file-browser-mutations")
                            .header("X-Orderly-Action", "file-browser-mutation")
                            .contentType(MediaType.APPLICATION_JSON)
                            .content(objectMapper.writeValueAsString(Map.of("moduleId", "module_calendar",
                                    "rootId", rootId, "path", "current", "operation", "text"))))
                    .andExpect(status().isNotFound());
            String token = prepareFileBrowserAction(rootId, "current", "text");
            mockMvc.perform(post("/api/file-browser-mutations/{token}", token)
                            .header("X-Orderly-Action", "file-browser-mutation")
                            .contentType(MediaType.APPLICATION_JSON)
                            .content("{\"confirmed\":false}"))
                    .andExpect(status().isBadRequest());
            assertThat(parent.resolve("新建文件 (2).txt")).doesNotExist();

            MvcResult created = commitFileBrowserAction(token, "")
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.origin").value("FILE_BROWSER"))
                    .andExpect(jsonPath("$.status").value("COMPLETED"))
                    .andExpect(jsonPath("$.steps[0].output.path").value("current/新建文件 (2).txt"))
                    .andReturn();
            assertThat(parent.resolve("新建文件.txt")).hasContent("已有");
            assertThat(parent.resolve("新建文件 (2).txt")).isEmptyFile();
            commitFileBrowserAction(token, "").andExpect(status().isBadRequest());
            assertThat(parent.resolve("新建文件 (3).txt")).doesNotExist();

            Files.writeString(parent.resolve("新建文件 (2).txt"), "创建后内容已变化");
            String executionId = objectMapper.readTree(created.getResponse().getContentAsString())
                    .path("executionId").asText();
            mockMvc.perform(post("/api/executions/{executionId}/rollback", executionId))
                    .andExpect(status().isBadRequest());
            mockMvc.perform(post("/api/executions/{executionId}/rollback", executionId)
                            .header("X-Orderly-Action", "confirm-file-browser-rollback"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.steps[0].status").value("ROLLBACK_FAILED"));
            assertThat(parent.resolve("新建文件 (2).txt")).hasContent("创建后内容已变化");

            String folder = prepareFileBrowserAction(rootId, "current", "mkdir");
            commitFileBrowserAction(folder, "../escaped").andExpect(status().isBadRequest());
            assertThat(root.resolve("escaped")).doesNotExist();
            commitFileBrowserAction(prepareFileBrowserAction(rootId, "current", "mkdir"), "新目录")
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.status").value("COMPLETED"));
            assertThat(parent.resolve("新目录")).isDirectory();

            mockMvc.perform(post("/api/modules/module_fs/actions/fs.mkdir")
                            .contentType(MediaType.APPLICATION_JSON)
                            .content(objectMapper.writeValueAsString(Map.of("confirmed", true,
                                    "arguments", Map.of("rootId", rootId, "path", "current/未经授权")))))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.status").value("FAILED_ROLLED_BACK"));
            assertThat(parent.resolve("未经授权")).doesNotExist();
        } finally {
            runtime.revokeFileRoot(rootId);
        }
    }

    @Test
    void manualTrashRejectsChangedSelectionAndRestoresFromReadOnlyRoot(@TempDir Path root) throws Exception {
        Path selected = Files.writeString(root.resolve("selected.txt"), "原件");
        String rootId = runtime.authorizeSessionFileRoot(root.toString(), "人工回收测试").id();
        try {
            String outdated = prepareFileBrowserAction(rootId, "selected.txt", "trash");
            Files.writeString(selected, "目标已修改");
            commitFileBrowserAction(outdated, "").andExpect(status().isBadRequest());
            assertThat(selected).hasContent("目标已修改");

            String token = prepareFileBrowserAction(rootId, "selected.txt", "trash");
            MvcResult trashed = commitFileBrowserAction(token, "")
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.status").value("COMPLETED"))
                    .andReturn();
            assertThat(selected).doesNotExist();
            String trashId = objectMapper.readTree(trashed.getResponse().getContentAsString())
                    .path("steps").get(0).path("output").path("trashEntry").path("id").asText();
            mockMvc.perform(post("/api/modules/module_fs/actions/fs.restore")
                            .header("X-Orderly-Action", "confirm-file-browser-action")
                            .contentType(MediaType.APPLICATION_JSON)
                            .content(objectMapper.writeValueAsString(Map.of("confirmed", true,
                                    "arguments", Map.of("trashId", trashId)))))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.status").value("COMPLETED"));
            assertThat(selected).hasContent("目标已修改");

            MvcResult recycledAgain = commitFileBrowserAction(prepareFileBrowserAction(rootId, "selected.txt", "trash"), "")
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.status").value("COMPLETED"))
                    .andReturn();
            var replacedRecord = objectMapper.readTree(recycledAgain.getResponse().getContentAsString());
            Path trashRoot = root.getRoot().equals(runtime.dataRoot().getRoot())
                    ? runtime.dataRoot().resolve("trash") : root.getRoot().resolve(".orderly-trash");
            Path stored = trashRoot.resolve(replacedRecord.path("executionId").asText()).resolve("a1").resolve("selected.txt");
            Files.writeString(stored, "回收件已被替换");
            String replacedId = replacedRecord.path("steps").get(0).path("output").path("trashEntry").path("id").asText();
            mockMvc.perform(post("/api/modules/module_fs/actions/fs.restore")
                            .header("X-Orderly-Action", "confirm-file-browser-action")
                            .contentType(MediaType.APPLICATION_JSON)
                            .content(objectMapper.writeValueAsString(Map.of("confirmed", true,
                                    "arguments", Map.of("trashId", replacedId)))))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.status").value("FAILED_ROLLED_BACK"));
            assertThat(selected).doesNotExist();
            assertThat(stored).hasContent("回收件已被替换");
        } finally {
            runtime.revokeFileRoot(rootId);
        }
    }

    @Test
    void manualCopyKeepsOriginalRejectsOverwriteAndOnlyRollsBackUntouchedCopies() throws Exception {
        Path root = Files.createTempDirectory(runtime.dataRoot().getParent(), "manual-copy-");
        Path original = Files.createDirectories(root.resolve("source/nested")).resolve("notes.txt");
        Files.writeString(original, "original");
        Path destination = Files.createDirectories(root.resolve("target"));
        String rootId = runtime.authorizeSessionFileRoot(root.toString(), "人工复制测试").id();
        try {
            MvcResult created = copyFileBrowserEntry(rootId, "target/copy")
                    .andExpect(jsonPath("$.origin").value("FILE_BROWSER"))
                    .andExpect(jsonPath("$.status").value("COMPLETED")).andReturn();
            String executionId = objectMapper.readTree(created.getResponse().getContentAsString())
                    .path("executionId").asText();
            Path copied = destination.resolve("copy/nested/notes.txt");
            assertThat(original).hasContent("original");
            assertThat(copied).hasContent("original");

            copyFileBrowserEntry(rootId, "target/copy")
                    .andExpect(jsonPath("$.steps[0].status").value("FAILED"));
            assertThat(copied).hasContent("original");

            MvcResult another = copyFileBrowserEntry(rootId, "target/edited")
                    .andExpect(jsonPath("$.status").value("COMPLETED")).andReturn();
            String editedExecution = objectMapper.readTree(another.getResponse().getContentAsString())
                    .path("executionId").asText();
            Path edited = Files.writeString(destination.resolve("edited/nested/notes.txt"), "modified");
            mockMvc.perform(post("/api/executions/{executionId}/rollback", editedExecution)
                            .header("X-Orderly-Action", "confirm-file-browser-rollback"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.steps[0].status").value("ROLLBACK_FAILED"));
            assertThat(edited).hasContent("modified");

            mockMvc.perform(post("/api/executions/{executionId}/rollback", executionId))
                    .andExpect(status().isBadRequest());
            mockMvc.perform(post("/api/executions/{executionId}/rollback", executionId)
                            .header("X-Orderly-Action", "confirm-file-browser-rollback"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.steps[0].status").value("ROLLED_BACK"));
            assertThat(destination.resolve("copy")).doesNotExist();
            assertThat(original).hasContent("original");
        } finally {
            runtime.revokeFileRoot(rootId);
        }
    }

    private ResultActions copyFileBrowserEntry(String rootId, String target)
            throws Exception {
        return mockMvc.perform(post("/api/modules/module_fs/actions/fs.copy")
                        .header("X-Orderly-Action", "confirm-file-browser-action")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsString(Map.of("confirmed", true, "arguments",
                                Map.of("sourceRootId", rootId, "source", "source",
                                        "targetRootId", rootId, "target", target)))))
                .andExpect(status().isOk());
    }

    private String prepareFileBrowserAction(String rootId, String path, String operation) throws Exception {
        MvcResult result = mockMvc.perform(post("/api/file-browser-mutations")
                        .header("X-Orderly-Action", "file-browser-mutation")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsString(
                                Map.of("moduleId", "module_fs", "rootId", rootId, "path", path, "operation", operation))))
                .andExpect(status().isOk())
                .andReturn();
        return objectMapper.readTree(result.getResponse().getContentAsString()).path("token").asText();
    }

    private org.springframework.test.web.servlet.ResultActions commitFileBrowserAction(String token, String name)
            throws Exception {
        return mockMvc.perform(post("/api/file-browser-mutations/{token}", token)
                .header("X-Orderly-Action", "file-browser-mutation")
                .contentType(MediaType.APPLICATION_JSON)
                .content(objectMapper.writeValueAsString(Map.of("confirmed", true, "name", name))));
    }

    @Test
    void localVolumeAuthorizationRequiresConfirmationAndIsReadOnly() throws Exception {
        MvcResult listed = mockMvc.perform(get("/api/file-volumes"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.count").isNumber())
                .andReturn();
        var volumes = objectMapper.readTree(listed.getResponse().getContentAsString()).path("volumes");
        assumeTrue(volumes.isArray() && !volumes.isEmpty());
        String volumeId = volumes.get(0).path("id").asText();
        String authorizationBody = objectMapper.writeValueAsString(Map.of("confirmed", true));

        mockMvc.perform(post("/api/file-volumes/{volumeId}/authorize", volumeId)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(authorizationBody))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("INVALID_FILE_VOLUME_REQUEST"));

        MvcResult authorized = mockMvc.perform(post("/api/file-volumes/{volumeId}/authorize", volumeId)
                        .header("X-Orderly-Action", "authorize-file-volume")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(authorizationBody))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.root.id").isString())
                .andExpect(jsonPath("$.root.read").value(true))
                .andExpect(jsonPath("$.root.write").value(false))
                .andExpect(jsonPath("$.root.delete").value(false))
                .andExpect(jsonPath("$.root.path").doesNotExist())
                .andReturn();
        String rootId = objectMapper.readTree(authorized.getResponse().getContentAsString())
                .path("root")
                .path("id")
                .asText();
        mockMvc.perform(put("/api/file-browser-location")
                        .header("X-Orderly-Action", "save-file-browser-location")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsString(Map.of(
                                "volumeId", volumeId,
                                "path", "Windows"
                        ))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.path").value("Windows"));
        mockMvc.perform(post("/api/file-roots/{rootId}/revoke", rootId)
                        .header("X-Orderly-Action", "revoke-file-root"))
                .andExpect(status().isOk());
        mockMvc.perform(get("/api/file-browser-location"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.volumeId").value(""))
                .andExpect(jsonPath("$.path").value(""));
    }

    @Test
    void savesFileBrowserShortcutsWithoutAnActiveGrant() throws Exception {
        String endpoint = "/api/file-browser-shortcuts";
        String action = "save-file-browser-shortcuts";
        String unavailableRoot = UUID.randomUUID().toString();
        var folder = objectMapper.createObjectNode()
                .put("rootId", unavailableRoot)
                .put("path", "parent\\child")
                .put("name", "child")
                .put("directory", true)
                .put("side", "left");
        var file = folder.deepCopy()
                .put("path", "report.txt")
                .put("name", "report.txt")
                .put("directory", false)
                .put("side", "right");
        var request = objectMapper.createObjectNode();
        request.putArray("shortcuts").add(folder).add(file);

        mockMvc.perform(get(endpoint))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.shortcuts").isEmpty());
        mockMvc.perform(put(endpoint)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(request.toString()))
                .andExpect(status().isBadRequest());
        mockMvc.perform(put(endpoint).header("X-Orderly-Action", action)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(request.toString()))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.shortcuts[0].path").value("parent/child"))
                .andExpect(jsonPath("$.shortcuts[0].side").value("left"))
                .andExpect(jsonPath("$.shortcuts[1].directory").value(false))
                .andExpect(jsonPath("$.shortcuts[1].side").value("right"));

        for (String unsafe : List.of("/root", "\\\\server\\share", "C:folder", "C:\\folder",
                "../outside", "parent\\..\\outside", "parent/./child")) {
            folder.put("path", unsafe);
            mockMvc.perform(put(endpoint).header("X-Orderly-Action", action)
                            .contentType(MediaType.APPLICATION_JSON)
                            .content(request.toString()))
                    .andExpect(status().isBadRequest());
        }

        folder.put("path", "parent/child").put("side", "center");
        mockMvc.perform(put(endpoint).header("X-Orderly-Action", action)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(request.toString()))
                .andExpect(status().isBadRequest());
        folder.put("side", "left").put("directory", "true");
        mockMvc.perform(put(endpoint).header("X-Orderly-Action", action)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(request.toString()))
                .andExpect(status().isBadRequest());

        String tooMany = objectMapper.writeValueAsString(
                Map.of("shortcuts", java.util.Collections.nCopies(81, file)));
        mockMvc.perform(put(endpoint).header("X-Orderly-Action", action)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(tooMany))
                .andExpect(status().isBadRequest());

        mockMvc.perform(get(endpoint))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.shortcuts.length()").value(2))
                .andExpect(jsonPath("$.shortcuts[0].rootId").value(unavailableRoot))
                .andExpect(jsonPath("$.shortcuts[0].path").value("parent/child"));

        var reloaded = new FileBrowserShortcutsService(TEST_DATA, objectMapper);
        assertThat(reloaded.current().shortcuts())
                .containsExactly(
                        new FileBrowserShortcutsService.Shortcut(
                                unavailableRoot, "parent/child", "child", true, "left"),
                        new FileBrowserShortcutsService.Shortcut(
                                unavailableRoot, "report.txt", "report.txt", false, "right")
                );

        Path stateFile = Path.of(TEST_DATA, "file-browser-shortcuts.json");
        Files.writeString(stateFile, "malformed json");
        mockMvc.perform(get(endpoint)).andExpect(status().isInternalServerError());
        Files.writeString(stateFile, "{\"shortcuts\":[{}]}");
        mockMvc.perform(get(endpoint)).andExpect(status().isInternalServerError());
        mockMvc.perform(get("/api/health")).andExpect(status().isOk());

        mockMvc.perform(put(endpoint).header("X-Orderly-Action", action)
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"shortcuts\":[]}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.shortcuts").isEmpty());
        assertThat(reloaded.current().shortcuts()).isEmpty();
    }

    @Test
    void exposesHealthAndContractCatalog() throws Exception {
        assertThat(catalog.businessModules())
                .extracting(module -> module.moduleId())
                .doesNotHaveDuplicates();
        assertThat(catalog.systemModules())
                .extracting(module -> module.moduleId())
                .containsExactly("module_system_control", "module_system_codegen");

        mockMvc.perform(get("/api/health"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("UP"))
                .andExpect(jsonPath("$.planner").value("LOCAL_RULES"));
        mockMvc.perform(get("/api/health/live"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("UP"))
                .andExpect(jsonPath("$.javaVersion").value(21));
        mockMvc.perform(get("/api/modules"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$").isArray());
        mockMvc.perform(get("/api/system-modules"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.length()").value(2))
                .andExpect(jsonPath("$[0].moduleId").value("module_system_control"))
                .andExpect(jsonPath("$[0].system.role").value("MODULE_CONTROL"))
                .andExpect(jsonPath("$[1].moduleId").value("module_system_codegen"))
                .andExpect(jsonPath("$[1].system.role").value("SYSTEM_SERVICE"))
                .andExpect(jsonPath("$[1].system.capabilities").isEmpty())
                .andExpect(jsonPath("$[0].enabled").value(true));
        mockMvc.perform(get("/api/themes"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.items[0].id").value("living-chronicle"))
                .andExpect(jsonPath("$.items[0].schemaVersion").value(1))
                .andExpect(jsonPath("$.items[0].default").value(true))
                .andExpect(jsonPath("$.items[0].label").value("众生行记"))
                .andExpect(jsonPath("$.items[0].note").value("以研习蓝为底稿，保留现有动效"))
                .andExpect(jsonPath("$.items[0].order").value(0))
                .andExpect(jsonPath("$.issues").isArray())
                .andExpect(jsonPath("$.builtInFallbackActive").value(false));
        mockMvc.perform(get("/api/themes/paper"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.id").value("paper"))
                .andExpect(jsonPath("$.schemaVersion").value(1))
                .andExpect(jsonPath("$.styles[0]").value("tokens.css"))
                .andExpect(jsonPath("$.styles[1]").value("motion.css"))
                .andExpect(jsonPath("$.assets.length()").value(4))
                .andExpect(jsonPath("$.aiIconAssets.spark").value("assets/ai/icons/spark.png"))
                .andExpect(jsonPath("$.aiIconAssets.route").value("assets/ai/icons/route.png"))
                .andExpect(jsonPath("$.aiIconAssets.shield").value("assets/ai/icons/shield.png"))
                .andExpect(jsonPath("$.aiIconAssets.modules").value("assets/ai/icons/modules.png"))
                .andExpect(jsonPath("$.rootPath").doesNotExist());
        mockMvc.perform(get("/api/themes/paper/assets/assets/ai/icons/spark.png"))
                .andExpect(status().isOk())
                .andExpect(content().contentTypeCompatibleWith(MediaType.IMAGE_PNG))
                .andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers
                        .header().string("Cache-Control", "no-cache"));
        mockMvc.perform(get("/api/themes/paper/assets/tokens.css"))
                .andExpect(status().isOk())
                .andExpect(content().contentTypeCompatibleWith(MediaType.parseMediaType("text/css")))
                .andExpect(content().string(containsString("@layer orderly.theme")))
                .andExpect(org.springframework.test.web.servlet.result.MockMvcResultMatchers
                        .header().string("Cache-Control", "no-cache"));
        mockMvc.perform(get("/api/themes/paper/assets/assets/paper-grain.svg"))
                .andExpect(status().isNotFound());
        mockMvc.perform(get("/api/themes/paper/assets/theme.json"))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.code").value("THEME_ASSET_NOT_FOUND"));
        mockMvc.perform(get("/api/themes/paper/assets/theme.js"))
                .andExpect(status().isNotFound());
        mockMvc.perform(get("/api/themes/paper/assets/%2e%2e/theme.json"))
                .andExpect(status().isNotFound());
        mockMvc.perform(get("/api/themes/not-present"))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.code").value("THEME_NOT_FOUND"));
        mockMvc.perform(post("/api/plans")
                        .contentType("application/json")
                        .content("{\"goal\":\"创建目录 演示归档\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.kind").value("PLAN"))
                .andExpect(jsonPath("$.steps[0].actionId").value("fs.mkdir"));
    }

    @Test
    void exposesOnlyContractDeclaredModuleQueriesAndUiAssets() throws Exception {
        mockMvc.perform(get("/api/modules/module_fs/query/fs.summary"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.count").value(2))
                .andExpect(jsonPath("$.entries.length()").value(2));
        mockMvc.perform(get("/api/modules/module_calendar/query/calendar.todo.list"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.count").value(1));
        mockMvc.perform(get("/api/modules/module_calendar/query/calendar.list"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.items[0].title").value("项目评审"));

        mockMvc.perform(get("/api/modules/module_fs/query/fs.list")
                        .param("path", "收件箱"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.path").value("收件箱"))
                .andExpect(jsonPath("$.entries[0].name").value("示例笔记.txt"));

        mockMvc.perform(get("/api/modules/module_fs/query/todo.list"))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.code").value("MODULE_QUERY_NOT_FOUND"));
        mockMvc.perform(get("/api/modules/not_installed/query/not.query"))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.code").value("MODULE_NOT_FOUND"));
        mockMvc.perform(get("/api/modules/module_fs/query/fs.list")
                        .param("outside", "../escape"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("INVALID_QUERY_PARAMETERS"));

        mockMvc.perform(get("/api/modules/module_fs/ui/module.json"))
                .andExpect(status().isOk())
                .andExpect(content().contentTypeCompatibleWith(MediaType.APPLICATION_JSON))
                .andExpect(jsonPath("$.view.id").value("files"));
        mockMvc.perform(get("/api/modules/module_fs/ui/module.js"))
                .andExpect(status().isOk())
                .andExpect(content().contentTypeCompatibleWith(MediaType.parseMediaType("application/javascript")));
        mockMvc.perform(get("/api/modules/module_fs/ui/module.css"))
                .andExpect(status().isOk())
                .andExpect(content().contentTypeCompatibleWith(MediaType.parseMediaType("text/css")));
        mockMvc.perform(get("/api/modules/module_fs/ui/icons/materials.svg"))
                .andExpect(status().isOk())
                .andExpect(content().contentTypeCompatibleWith(MediaType.parseMediaType("image/svg+xml")))
                .andExpect(header().string("X-Content-Type-Options", "nosniff"));
        mockMvc.perform(get("/api/modules/module_fs/ui/icons/undeclared.svg"))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.code").value("MODULE_UI_NOT_FOUND"));
        mockMvc.perform(get("/api/modules/module_fs/ui/../module.json"))
                .andExpect(status().isNotFound());
        mockMvc.perform(get("/api/modules/module_fs/ui/unknown.js"))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.code").value("MODULE_UI_NOT_FOUND"));
    }

    @Test
    void fixedBusinessReadEndpointsAreRemoved() throws Exception {
        mockMvc.perform(get("/api/files")).andExpect(status().isNotFound());
        mockMvc.perform(get("/api/todos")).andExpect(status().isNotFound());
        mockMvc.perform(get("/api/calendar")).andExpect(status().isNotFound());
        mockMvc.perform(get("/api/trash")).andExpect(status().isNotFound());
    }

    @Test
    void codegenRoutesRequireExplicitLocalActions() throws Exception {
        String request = """
                {
                  "mode": "module",
                  "prompt": "创建一个演示模块",
                  "targetModuleId": "",
                  "motionTarget": "",
                  "themeId": "paper",
                  "moduleCatalog": [],
                  "motionScopes": []
                }
                """;
        mockMvc.perform(get("/api/codegen/sessions"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$").isArray());
        for (String path : List.of("/api/codegen/sessions", "/api/codegen/tasks")) {
            mockMvc.perform(post(path).contentType(MediaType.APPLICATION_JSON).content(request))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.code").value("CODEGEN_ACTION_REQUIRED"));
        }
        mockMvc.perform(post("/api/codegen/tasks")
                        .header("X-Orderly-Action", "generate-codegen")
                        .header("X-Orderly-Task-Id", "invalid")
                        .contentType(MediaType.APPLICATION_JSON).content(request))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("CODEGEN_TASK_ID_INVALID"));
        mockMvc.perform(get("/api/codegen/tasks/unknown"))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.code").value("CODEGEN_TASK_NOT_FOUND"));
        mockMvc.perform(post("/api/codegen/tasks/unknown/cancel"))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("CODEGEN_ACTION_REQUIRED"));
        mockMvc.perform(post("/api/codegen/tasks/unknown/cancel").header("X-Orderly-Action", "stop-codegen"))
                .andExpect(status().isNotFound())
                .andExpect(jsonPath("$.code").value("CODEGEN_TASK_NOT_FOUND"));
    }

    @Test
    void rejectsUnconfirmedWriteAndProducesQuestionForUnknownGoal() {
        PlanView plan = plans.create("创建目录 拒绝执行目录");
        assertThatThrownBy(() -> execution.confirm(plan.planId(), false, ""))
                .isInstanceOf(ApiException.class)
                .hasMessageContaining("必须确认");
        assertThat(runtime.exists(runtime.resolveWorkspacePath("拒绝执行目录"))).isFalse();

        PlanView question = plans.create("帮我写一篇散文");
        assertThat(question.kind()).isEqualTo("QUESTION");
        assertThat(question.steps()).isEmpty();
    }

    @Test
    void planningFeatureGateKeepsExecutionHistoryReadable() throws Exception {
        PlanView plan = plans.create("创建目录 功能关闭测试");
        execution.confirm(plan.planId(), true, "");
        features.setPlanningEnabled(false);
        try {
            mockMvc.perform(post("/api/plans")
                            .contentType("application/json")
                            .content("{\"goal\":\"创建目录 功能关闭后的计划\"}"))
                    .andExpect(status().isConflict())
                    .andExpect(jsonPath("$.code").value("FEATURE_DISABLED"));
            mockMvc.perform(post("/api/plans/{planId}/confirm", plan.planId())
                            .contentType("application/json")
                            .content("{\"confirmed\":true}"))
                    .andExpect(status().isConflict())
                    .andExpect(jsonPath("$.code").value("FEATURE_DISABLED"));
            mockMvc.perform(post("/api/plans/{planId}/rollback", plan.planId()))
                    .andExpect(status().isConflict())
                    .andExpect(jsonPath("$.code").value("FEATURE_DISABLED"));
            mockMvc.perform(get("/api/executions"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$[?(@.executionId=='" + plan.planId() + "')]").exists())
                    .andExpect(jsonPath("$[?(@.origin=='PLAN')]").exists())
                    .andExpect(jsonPath("$[?(@.goal=='创建目录 功能关闭测试')]").exists())
                    .andExpect(jsonPath("$[?(@.canRollback==true)]").exists())
                    .andExpect(jsonPath("$[?(@.stepCount>0)]").exists());
            mockMvc.perform(get("/api/executions/{id}", plan.planId()))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.origin").value("PLAN"))
                    .andExpect(jsonPath("$.snapshots").isMap())
                    .andExpect(jsonPath("$.events").isArray());
        } finally {
            features.setPlanningEnabled(true);
            execution.rollback(plan.planId());
        }
    }

    @Test
    void rejectsUnconfirmedAiDeleteBeforeAnyMutation() throws Exception {
        mockMvc.perform(post("/api/ai/actions/execute")
                        .contentType("application/json")
                        .content("""
                                {
                                  "confirmed": false,
                                  "actions": [{
                                    "moduleId": "module_fs",
                                    "actionId": "fs.trash",
                                    "arguments": {"path": "待整理/草案.txt"}
                                  }]
                                }
                                """))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value("CONFIRMATION_REQUIRED"))
                .andExpect(jsonPath("$.details.highestRisk").value("DELETE"));
        assertThat(runtime.exists(runtime.resolveWorkspacePath("待整理/草案.txt"))).isTrue();
    }

    @Test
    void rejectsDynamicallyDisabledAiAction() throws Exception {
        moduleControl.setInterfaceAiCallable("module_fs", "action", "fs.restore", false);
        try {
            mockMvc.perform(post("/api/ai/actions/execute")
                            .contentType("application/json")
                            .content("""
                                    {
                                      "confirmed": true,
                                      "actions": [{
                                        "moduleId": "module_fs",
                                        "actionId": "fs.restore",
                                        "arguments": {"trashId": "not-used"}
                                      }]
                                    }
                                    """))
                    .andExpect(status().isConflict())
                    .andExpect(jsonPath("$.code").value("ACTION_AI_DISABLED"));
        } finally {
            moduleControl.setInterfaceAiCallable("module_fs", "action", "fs.restore", true);
        }
    }

    @Test
    void moduleControlActionsUseAuditedSourceWhenAiIsDisabled() throws Exception {
        moduleControl.setInterfaceAiCallable(
                "module_calendar",
                "action",
                "calendar.space.create",
                false
        );
        try {
            clearCalendarSpaces();
            mockMvc.perform(post("/api/modules/module_calendar/actions/calendar.space.create")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "confirmed": true,
                                  "arguments": {
                                    "type": "text",
                                    "text": "这是一个模块控制创建的空间"
                                  }
                                }
                                """))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.origin").value("MODULE_CONTROL"))
                .andExpect(jsonPath("$.status").value("COMPLETED"))
                .andExpect(jsonPath("$.events").isArray());

        MvcResult spacesResult = mockMvc.perform(
                        get("/api/modules/module_calendar/query/calendar.space.list")
                )
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.count").value(1))
                .andExpect(jsonPath("$.items[0].type").value("text"))
                .andReturn();
        String spaceId = objectMapper.readTree(spacesResult.getResponse().getContentAsString())
                .path("items")
                .get(0)
                .path("id")
                .asText();

        mockMvc.perform(post("/api/modules/module_calendar/actions/calendar.space.delete")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "confirmed": true,
                                  "arguments": {"spaceId": "%s"}
                                }
                                """.formatted(spaceId)))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.origin").value("MODULE_CONTROL"))
                .andExpect(jsonPath("$.status").value("COMPLETED"));

            mockMvc.perform(get("/api/modules/module_calendar/query/calendar.space.list"))
                    .andExpect(status().isOk())
                    .andExpect(jsonPath("$.count").value(0));
            assertThat(runtime.listTrash()).anyMatch(entry ->
                    entry.originalPath().startsWith("modules/module_calendar/spaces/"));
        } finally {
            moduleControl.setInterfaceAiCallable(
                    "module_calendar",
                    "action",
                    "calendar.space.create",
                    true
            );
        }
    }

    @Test
    void moduleControlRejectsUnconfirmedWriteAndAiCannotOperateSpaces() throws Exception {
        mockMvc.perform(post("/api/modules/module_calendar/actions/calendar.space.create")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "confirmed": false,
                                  "arguments": {"type": "text", "text": "拒绝写入"}
                                }
                                """))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.code").value("CONFIRMATION_REQUIRED"));

        moduleControl.setInterfaceAiCallable(
                "module_calendar",
                "action",
                "calendar.space.create",
                false
        );
        try {
            mockMvc.perform(post("/api/ai/actions/execute")
                            .contentType(MediaType.APPLICATION_JSON)
                            .content("""
                                    {
                                      "confirmed": true,
                                      "actions": [{
                                        "moduleId": "module_calendar",
                                        "actionId": "calendar.space.create",
                                        "arguments": {"type": "text", "text": "AI 不允许创建"}
                                      }]
                                    }
                                    """))
                    .andExpect(status().isConflict())
                    .andExpect(jsonPath("$.code").value("ACTION_AI_DISABLED"));
        } finally {
            moduleControl.setInterfaceAiCallable(
                    "module_calendar",
                    "action",
                    "calendar.space.create",
                    true
            );
        }
    }

    @Test
    void moduleControlUploadStagesMediaAndServesItFromModuleData() throws Exception {
        clearCalendarSpaces();
        byte[] png = new byte[]{(byte) 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a};
        MockMultipartFile request = new MockMultipartFile(
                "request",
                "",
                MediaType.APPLICATION_JSON_VALUE,
                """
                        {
                          "confirmed": true,
                          "arguments": {
                            "type": "image",
                            "uploadPath": "uploads/integration.png",
                            "contentType": "image/png"
                          }
                        }
                        """.getBytes(java.nio.charset.StandardCharsets.UTF_8)
        );
        MockMultipartFile file = new MockMultipartFile(
                "file",
                "integration.png",
                "image/png",
                png
        );
        mockMvc.perform(multipart(
                                "/api/modules/module_calendar/actions/calendar.space.create/upload"
                        )
                        .file(request)
                        .file(file))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.origin").value("MODULE_CONTROL"))
                .andExpect(jsonPath("$.status").value("COMPLETED"));

        MvcResult spacesResult = mockMvc.perform(
                        get("/api/modules/module_calendar/query/calendar.space.list")
                )
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.count").value(1))
                .andExpect(jsonPath("$.items[0].type").value("image"))
                .andReturn();
        String mediaPath = objectMapper.readTree(spacesResult.getResponse().getContentAsString())
                .path("items")
                .get(0)
                .path("mediaPath")
                .asText();

        mockMvc.perform(get("/api/modules/module_calendar/data/" + mediaPath))
                .andExpect(status().isOk())
                .andExpect(content().contentTypeCompatibleWith(MediaType.IMAGE_PNG))
                .andExpect(content().bytes(png));
    }

    @Test
    void moduleControlUploadRejectsTraversalAndUnsupportedMedia() throws Exception {
        MockMultipartFile traversalRequest = new MockMultipartFile(
                "request",
                "",
                MediaType.APPLICATION_JSON_VALUE,
                """
                        {
                          "confirmed": true,
                          "arguments": {
                            "type": "image",
                            "uploadPath": "../escape.png",
                            "contentType": "image/png"
                          }
                        }
                        """.getBytes(java.nio.charset.StandardCharsets.UTF_8)
        );
        MockMultipartFile png = new MockMultipartFile(
                "file",
                "escape.png",
                "image/png",
                new byte[]{(byte) 0x89, 0x50, 0x4e, 0x47}
        );
        mockMvc.perform(multipart(
                                "/api/modules/module_calendar/actions/calendar.space.create/upload"
                        )
                        .file(traversalRequest)
                        .file(png))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("INVALID_MODULE_DATA_PATH"));

        MockMultipartFile textRequest = new MockMultipartFile(
                "request",
                "",
                MediaType.APPLICATION_JSON_VALUE,
                """
                        {
                          "confirmed": true,
                          "arguments": {
                            "type": "image",
                            "uploadPath": "uploads/unsupported.exe",
                            "contentType": "application/x-msdownload"
                          }
                        }
                        """.getBytes(java.nio.charset.StandardCharsets.UTF_8)
        );
        MockMultipartFile text = new MockMultipartFile(
                "file",
                "unsupported.exe",
                "application/x-msdownload",
                "not-media".getBytes(java.nio.charset.StandardCharsets.UTF_8)
        );
        mockMvc.perform(multipart(
                                "/api/modules/module_calendar/actions/calendar.space.create/upload"
                        )
                        .file(textRequest)
                        .file(text))
                .andExpect(status().isUnsupportedMediaType())
                .andExpect(jsonPath("$.code").value("MODULE_DATA_TYPE_UNSUPPORTED"));
    }

    @Test
    void stagedMaterialUploadCanBeCancelledBeforeImportAndConsumedAfterUpload() throws Exception {
        int before = moduleMaterialCount();
        MockMultipartFile rejectedRequest = moduleUploadRequest(
                "uploads/rejected.md",
                "text/markdown"
        );
        MockMultipartFile rejectedFile = new MockMultipartFile(
                "file",
                "rejected.md",
                "text/markdown",
                "# 拒绝".getBytes(java.nio.charset.StandardCharsets.UTF_8)
        );
        mockMvc.perform(multipart("/api/modules/module_materials/uploads")
                        .file(rejectedRequest)
                        .file(rejectedFile))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("INVALID_MODULE_UPLOAD_STAGE"));

        String cancelledPath = "uploads/" + UUID.randomUUID() + ".md";
        MockMultipartFile cancelledRequest = moduleUploadRequest(cancelledPath, "text/markdown");
        MockMultipartFile cancelledFile = new MockMultipartFile(
                "file",
                "cancelled.md",
                "text/markdown",
                "# 取消上传".getBytes(java.nio.charset.StandardCharsets.UTF_8)
        );

        mockMvc.perform(multipart("/api/modules/module_materials/uploads")
                        .file(cancelledRequest)
                        .file(cancelledFile)
                        .header("X-Orderly-Action", "stage-module-upload"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.uploadPath").value(cancelledPath))
                .andExpect(jsonPath("$.sizeBytes").value(cancelledFile.getBytes().length))
                .andExpect(jsonPath("$.expiresAt").isString());
        assertThat(moduleMaterialCount()).isEqualTo(before);
        Path cancelledFileOnDisk = runtime.resolveWorkspacePath(
                "modules/module_materials/" + cancelledPath
        );
        assertThat(Files.isRegularFile(cancelledFileOnDisk)).isTrue();

        mockMvc.perform(post("/api/modules/module_materials/uploads/cleanup")
                        .header("X-Orderly-Action", "cleanup-module-upload")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsString(Map.of(
                                "uploadPath", cancelledPath
                        ))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("CLEANED"));
        assertThat(Files.exists(cancelledFileOnDisk)).isFalse();
        assertThat(moduleMaterialCount()).isEqualTo(before);

        String consumedPath = "uploads/" + UUID.randomUUID() + ".md";
        MockMultipartFile consumedRequest = moduleUploadRequest(consumedPath, "text/markdown");
        MockMultipartFile consumedFile = new MockMultipartFile(
                "file",
                "integration-material.md",
                "text/markdown",
                "# 导入资料".getBytes(java.nio.charset.StandardCharsets.UTF_8)
        );
        mockMvc.perform(multipart("/api/modules/module_materials/uploads")
                        .file(consumedRequest)
                        .file(consumedFile)
                        .header("X-Orderly-Action", "stage-module-upload"))
                .andExpect(status().isOk());
        mockMvc.perform(post("/api/modules/module_materials/actions/materials.import")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsString(Map.of(
                                "confirmed", true,
                                "arguments", Map.of(
                                        "uploadPath", consumedPath,
                                        "fileName", "integration-material.md",
                                        "title", "集成导入",
                                        "contentType", "text/markdown"
                                )
                        ))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("COMPLETED"));
        assertThat(moduleMaterialCount()).isEqualTo(before + 1);
        assertThat(Files.exists(runtime.resolveWorkspacePath(
                "modules/module_materials/" + consumedPath
        ))).isFalse();
        assertThat(Files.readString(Path.of(TEST_DATA).toAbsolutePath()
                .resolve("module-uploads.json")))
                .doesNotContain(consumedPath);

        MvcResult materials = mockMvc.perform(
                        get("/api/modules/module_materials/query/materials.list")
                )
                .andExpect(status().isOk())
                .andReturn();
        String itemId = java.util.stream.StreamSupport.stream(
                        objectMapper.readTree(materials.getResponse().getContentAsString())
                                .path("items")
                                .spliterator(),
                        false
                )
                .filter(node -> "integration-material.md".equals(node.path("fileName").asText()))
                .findFirst()
                .map(node -> node.path("id").asText())
                .orElse("");
        assertThat(itemId).isNotBlank();
        mockMvc.perform(post("/api/modules/module_materials/actions/materials.trash")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(objectMapper.writeValueAsString(Map.of(
                                "confirmed", true,
                                "arguments", Map.of("id", itemId)
                        ))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("COMPLETED"));
    }

    @Test
    void moduleSummaryRequiresExplicitLocalActionHeader() throws Exception {
        mockMvc.perform(post("/api/modules/module_materials/summary")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {"storagePath":"files/material-1/file.md"}
                                """))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("INVALID_MODULE_SUMMARY_REQUEST"));
    }

    @Test
    void moduleRelationAnalysisRequiresExplicitLocalActionHeader() throws Exception {
        mockMvc.perform(post("/api/modules/module_materials/relations/analyze")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("""
                                {
                                  "category":"课程",
                                  "confirmed":true,
                                  "itemIds":["a","b"]
                                }
                                """))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.code").value("INVALID_RELATION_ANALYSIS_REQUEST"));
    }

    @Test
    void executesAiActionsWithStructuredReferenceAndRollsBackRecord() throws Exception {
        int before = runtime.readItems("module_calendar_todos").size();
        MvcResult result = mockMvc.perform(post("/api/ai/actions/execute")
                        .contentType("application/json")
                        .content("""
                                {
                                  "confirmed": true,
                                  "actions": [
                                    {
                                      "moduleId": "module_fs",
                                      "actionId": "fs.mkdir",
                                      "arguments": {"path": "收件箱/引用测试"}
                                    },
                                    {
                                      "moduleId": "module_calendar",
                                      "actionId": "calendar.todo.create",
                                      "arguments": {
                                        "title": {
                                          "$fromAction": 0,
                                          "path": ["output", "path"]
                                        }
                                      }
                                    }
                                  ]
                                }
                                """))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.origin").value("AI_DIRECT"))
                .andExpect(jsonPath("$.status").value("COMPLETED"))
                .andExpect(jsonPath("$.steps.length()").value(2))
                .andExpect(jsonPath("$.steps[1].arguments.title").value("收件箱/引用测试"))
                .andExpect(jsonPath("$.snapshots").isMap())
                .andExpect(jsonPath("$.outputs").isMap())
                .andExpect(jsonPath("$.events").isArray())
                .andReturn();
        String executionId = objectMapper.readTree(result.getResponse().getContentAsString())
                .path("executionId")
                .asText();
        assertThat(executionId).isNotBlank();
        assertThat(runtime.readItems("module_calendar_todos")).hasSize(before + 1);
        assertThat(runtime.readItems("module_calendar_todos"))
                .anyMatch(item -> "收件箱/引用测试".equals(item.get("title")));

        mockMvc.perform(post("/api/executions/{id}/rollback", executionId))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("ROLLED_BACK"))
                .andExpect(jsonPath("$.origin").value("AI_DIRECT"));
        assertThat(runtime.readItems("module_calendar_todos")).hasSize(before);
    }

    @Test
    void supportsTheFrontendExamples() {
        PlanView archive = plans.create("创建目录 归档，然后移动 收件箱/示例笔记.txt 到 归档");
        assertThat(archive.steps()).hasSize(2);
        assertThat(archive.steps().getFirst().arguments()).containsEntry("path", "归档");

        PlanView todo = plans.create("创建日历待办 提交周报");
        assertThat(todo.steps()).hasSize(1);
        assertThat(todo.steps().getFirst().arguments()).containsEntry("title", "提交周报");

        PlanView calendar = plans.create("把日程 项目评审 改到 2026-11-20 15:00");
        assertThat(calendar.steps()).hasSize(1);
        assertThat(calendar.steps().getFirst().arguments())
                .containsEntry("title", "项目评审")
                .containsEntry("newStartAt", "2026-11-20 15:00");
    }

    @Test
    void confirmResponseSupportsFrontendStatusContract() throws Exception {
        PlanView plan = plans.create("创建目录 HTTP状态字段目录");
        mockMvc.perform(post("/api/plans/{planId}/confirm", plan.planId())
                        .contentType("application/json")
                        .content("{\"confirmed\":true,\"confirmation\":\"\"}"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("COMPLETED"))
                .andExpect(jsonPath("$.plan.status").value("COMPLETED"));
        execution.rollback(plan.planId());
    }

    @Test
    void movesFileAndRollsBackInReverse() {
        PlanView plan = plans.create("移动 收件箱/示例笔记.txt 到 待整理/示例笔记.txt");
        ExecutionRunResult result = execution.confirm(plan.planId(), true, "");
        assertThat(result.outcome()).isEqualTo("COMPLETED");
        assertThat(runtime.exists(runtime.resolveWorkspacePath("收件箱/示例笔记.txt"))).isFalse();
        assertThat(runtime.exists(runtime.resolveWorkspacePath("待整理/示例笔记.txt"))).isTrue();

        ExecutionRunResult rollback = execution.rollback(plan.planId());
        assertThat(rollback.plan().status()).isEqualTo(PlanStatus.ROLLED_BACK.name());
        assertThat(runtime.exists(runtime.resolveWorkspacePath("收件箱/示例笔记.txt"))).isTrue();
        assertThat(runtime.exists(runtime.resolveWorkspacePath("待整理/示例笔记.txt"))).isFalse();
    }

    @Test
    void deleteOnlyMovesToTrashAndRequiresRiskConfirmation() {
        PlanView plan = plans.create("删除 待整理/草案.txt");
        assertThatThrownBy(() -> execution.confirm(plan.planId(), false, ""))
                .isInstanceOf(ApiException.class)
                .hasMessageContaining("必须确认");
        assertThat(runtime.exists(runtime.resolveWorkspacePath("待整理/草案.txt"))).isTrue();

        ExecutionRunResult result = execution.confirm(plan.planId(), true, "");
        assertThat(result.outcome()).isEqualTo("COMPLETED");
        assertThat(runtime.exists(runtime.resolveWorkspacePath("待整理/草案.txt"))).isFalse();
        assertThat(runtime.listTrash()).anyMatch(entry ->
                entry.originalPath().equals("待整理/草案.txt"));

        execution.rollback(plan.planId());
        assertThat(runtime.exists(runtime.resolveWorkspacePath("待整理/草案.txt"))).isTrue();
    }

    @Test
    void failedPlanPersistsFailedStepAndRolledBackOutcome() {
        PlanView plan = plans.create("移动 不存在/缺少.txt 到 目标/缺少.txt");
        ExecutionRunResult result = execution.confirm(plan.planId(), true, "");
        assertThat(result.outcome()).isEqualTo("FAILED_ROLLED_BACK");

        ExecutionRecord record = executionRecords.require(plan.planId());
        assertThat(record.origin()).isEqualTo("PLAN");
        assertThat(record.status()).isEqualTo("FAILED_ROLLED_BACK");
        assertThat(record.steps()).singleElement()
                .extracting(ExecutionRecordStep::status)
                .isEqualTo("FAILED");
    }

    @Test
    void createsAndRollsBackCalendarTodoAndEventChange() {
        int todoCount = runtime.readItems("module_calendar_todos").size();
        PlanView todoPlan = plans.create("创建日历待办 集成测试事项");
        execution.confirm(todoPlan.planId(), true, "");
        assertThat(runtime.readItems("module_calendar_todos")).hasSize(todoCount + 1);
        execution.rollback(todoPlan.planId());
        assertThat(runtime.readItems("module_calendar_todos")).hasSize(todoCount);

        List<Map<String, Object>> before = runtime.readItems("calendar");
        String originalStart = before.stream()
                .filter(item -> "项目评审".equals(item.get("title")))
                .map(item -> String.valueOf(item.get("startAt")))
                .findFirst()
                .orElseThrow();
        PlanView calendarPlan = plans.create(
                "修改日程 项目评审 改到 2026-12-05T09:00:00+08:00"
        );
        execution.confirm(calendarPlan.planId(), true, "");
        assertThat(runtime.readItems("calendar"))
                .anyMatch(item -> "2026-12-05T09:00:00+08:00".equals(item.get("startAt")));
        execution.rollback(calendarPlan.planId());
        assertThat(runtime.readItems("calendar"))
                .anyMatch(item -> originalStart.equals(item.get("startAt")));
    }

    @Test
    void rejectsWorkspaceTraversal() {
        assertThatThrownBy(() -> runtime.resolveWorkspacePath("../outside.txt"))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("越过工作区");
        assertThatThrownBy(() -> runtime.resolveWorkspacePath("C:\\Windows\\win.ini"))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("相对路径");
        assertThatThrownBy(() -> runtime.moveToTrash(runtime.workspaceRoot(), "test", "step"))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("整个工作区");
    }

    @Test
    void persistsAuditEventsWithMonotonicSequence() {
        assertThat(runtime.dataRoot().resolve("events.jsonl")).exists();
        List<Long> sequences = journal.snapshot().stream().map(event -> event.seq()).toList();
        assertThat(sequences).isSorted();
        assertThat(sequences).doesNotHaveDuplicates();
    }

    private int moduleMaterialCount() {
        return (int) runtime.readItems("module_materials_items").stream()
                .filter(item -> "ACTIVE".equals(item.get("status")))
                .count();
    }

    private MockMultipartFile moduleUploadRequest(String uploadPath, String contentType)
            throws Exception {
        return new MockMultipartFile(
                "request",
                "",
                MediaType.APPLICATION_JSON_VALUE,
                objectMapper.writeValueAsBytes(Map.of(
                        "uploadPath", uploadPath,
                        "contentType", contentType,
                        "confirmed", true
                ))
        );
    }

    private void clearCalendarSpaces() {
        var root = runtime.resolveWorkspacePath("modules/module_calendar/spaces");
        if (!runtime.exists(root)) {
            return;
        }
        for (var entry : runtime.listDirectory(root)) {
            runtime.moveToTrash(
                    runtime.resolveWorkspacePath("modules/module_calendar/spaces/" + entry.name()),
                    "test-cleanup",
                    entry.name()
            );
        }
    }
}
