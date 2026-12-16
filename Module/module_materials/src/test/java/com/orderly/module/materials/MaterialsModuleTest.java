package com.orderly.module.materials;

import com.orderly.kernel.FileEntry;
import com.orderly.kernel.ModuleInvocation;
import com.orderly.kernel.ModuleResult;
import com.orderly.kernel.ModuleRuntime;
import com.orderly.kernel.TrashEntry;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doAnswer;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class MaterialsModuleTest {

    @TempDir
    Path temp;

    private MaterialsModule module;
    private ModuleRuntime runtime;
    private Path workspace;

    @BeforeEach
    void setUp() throws IOException {
        workspace = temp.resolve("workspace");
        Files.createDirectories(workspace);
        module = new MaterialsModule();
        runtime = newRuntime(workspace, temp.resolve("trash"));
        module.initialize(runtime);
    }

    @Test
    void initializesAnEmptyOwnedCollectionIdempotently() {
        module.initialize(runtime);
        module.initialize(runtime);

        assertThat(runtime.readItems(MaterialsModule.ITEMS)).isEmpty();
        assertThat(module.query("materials.list", Map.of(), runtime))
                .containsEntry("count", 0);
        assertThat(module.query("materials.trash.list", Map.of(), runtime))
                .containsEntry("count", 0);
    }

    @Test
    void reportsTheStoredFileAndCategoryOnlyAfterReviewedCopy() {
        ModuleInvocation call = invocation("materials.importFile", Map.of(
                "rootId", "private-root", "path", "私有目录/2026 高数期末 A 卷.pdf",
                "title", "另外起的标题", "category", "高数"
        ));
        when(runtime.copyReviewedOriginal(eq(call), any(), any(Path.class))).thenAnswer(request -> {
            Files.writeString(request.<Path>getArgument(2), "%PDF-1.4");
            return "private-copy-proof";
        });

        ModuleResult result = module.execute(call, runtime);
        assertThat(result.message()).isEqualTo("已将《2026 高数期末 A 卷.pdf》复制导入「高数」，原件已保留。");
        assertThat(result.output()).containsEntry("originalIdentity", "private-copy-proof")
                .containsEntry("fileName", "2026 高数期末 A 卷.pdf").containsEntry("category", "高数");
        assertThat(runtime.readItems(MaterialsModule.ITEMS)).singleElement()
                .satisfies(row -> assertThat(row).containsEntry("title", "另外起的标题"));
    }

    @Test
    void createsCalendarMarkdownAndRollsBackOnlyItsOwnRecord() throws IOException {
        ModuleInvocation create = invocation("materials.createCalendarMarkdown", Map.of(
                "title", "设计 <评审>", "category", "会议",
                "startAt", "2026-12-01T09:30:00+08:00", "endAt", "2026-12-01T10:30:00+08:00"
        ));
        var snapshot = module.prepareSnapshot(create, runtime);
        ModuleResult result = module.execute(create, runtime);
        var item = nested(result.output(), "item");
        assertThat(item).containsEntry("category", "会议").containsEntry("format", "MD");
        Path file = runtime.resolveWorkspacePath("modules/module_materials/" + item.get("storagePath"));
        assertThat(Files.readString(file)).contains("设计 &lt;评审&gt;", "09:30+08:00", "分类：会议");

        ModuleResult other = module.execute(create, runtime);
        assertThat(module.query("materials.categories", Map.of(), runtime))
                .containsEntry("items", List.of(Map.of("category", "会议"))).containsEntry("count", 1);
        module.rollback(create, snapshot, result.output(), runtime);
        module.rollback(create, snapshot, result.output(), runtime);
        assertThat(runtime.exists(file)).isFalse();
        assertThat(runtime.readItems(MaterialsModule.ITEMS)).containsExactly(nested(other.output(), "item"));
        assertThat(runtime.listTrash()).hasSize(1);
    }

    @Test
    void movesNewMarkdownToTrashIfMetadataCannotBeSaved() {
        org.mockito.Mockito.doThrow(new IllegalStateException("模拟资料保存失败"))
                .when(runtime).writeItems(eq(MaterialsModule.ITEMS), anyList());
        ModuleInvocation create = invocation("materials.createCalendarMarkdown", Map.of(
                "title", "设计评审", "category", "会议",
                "startAt", "2026-12-01T09:30:00+08:00", "endAt", "2026-12-01T10:30:00+08:00"
        ));
        assertThatThrownBy(() -> module.execute(create, runtime)).hasMessageContaining("模拟资料保存失败");
        assertThat(runtime.readItems(MaterialsModule.ITEMS)).isEmpty();
        assertThat(runtime.listTrash()).hasSize(1);
    }

    @Test
    void importsListsUpdatesAndRollsBackMetadata() throws IOException {
        Path upload = stageUpload("pdf", "%PDF-1.7\nmaterial".getBytes(StandardCharsets.UTF_8));
        ModuleInvocation importInvocation = invocation(
                "materials.import",
                Map.of(
                        "uploadPath", uploadArgument(upload),
                        "fileName", "系统设计.pdf",
                        "title", "系统设计资料",
                        "category", "课程",
                        "tags", "系统, 设计，课程",
                        "description", "架构设计讲义",
                        "contentType", "application/pdf"
                )
        );
        ModuleResult imported = module.execute(importInvocation, runtime);
        Map<String, Object> importedItem = nested(imported.output(), "item");
        String id = text(importedItem.get("id"));

        assertThat(runtime.exists(upload)).isFalse();
        assertThat(importedItem)
                .containsEntry("title", "系统设计资料")
                .containsEntry("category", "课程")
                .containsEntry("format", "PDF")
                .containsEntry("status", "ACTIVE");
        assertThat(importedItem.get("tags")).isEqualTo(List.of("系统", "设计", "课程"));
        assertThat(runtime.exists(runtime.resolveWorkspacePath(
                "modules/module_materials/files/" + id + "/file.pdf"
        ))).isTrue();
        assertThat(module.query("materials.list", Map.of(), runtime))
                .containsEntry("count", 1);

        Path storedFile = runtime.resolveWorkspacePath(
                "modules/module_materials/files/" + id + "/file.pdf"
        );
        ModuleResult opened = module.execute(
                invocation("materials.open", Map.of("id", id)),
                runtime
        );
        ModuleResult openedWithDialog = module.execute(
                invocation("materials.openWith", Map.of("id", id)),
                runtime
        );
        assertThat(opened.message()).contains("默认应用");
        assertThat(openedWithDialog.message()).contains("选择打开方式");
        verify(runtime).openFile(eq(storedFile));
        verify(runtime).openFileWithDialog(eq(storedFile));

        ModuleInvocation update = invocation(
                "materials.update",
                Map.of(
                        "id", id,
                        "title", "系统架构设计",
                        "category", "工作",
                        "tags", "架构",
                        "description", "已归档"
                )
        );
        Map<String, Object> snapshot = module.prepareSnapshot(update, runtime);
        ModuleResult updated = module.execute(update, runtime);
        assertThat(nested(updated.output(), "after"))
                .containsEntry("title", "系统架构设计")
                .containsEntry("category", "工作");

        module.rollback(update, snapshot, updated.output(), runtime);
        assertThat(runtime.readItems(MaterialsModule.ITEMS))
                .filteredOn(item -> id.equals(item.get("id")))
                .singleElement()
                .satisfies(item -> assertThat(item)
                        .containsEntry("title", "系统设计资料")
                        .containsEntry("category", "课程"));

        ModuleResult importRolledBack = module.rollback(
                importInvocation,
                Map.of("items", List.of()),
                imported.output(),
                runtime
        );
        assertThat(importRolledBack.message()).contains("撤销");
        assertThat(runtime.readItems(MaterialsModule.ITEMS)).isEmpty();
        assertThat(runtime.exists(runtime.resolveWorkspacePath(
                "modules/module_materials/files/" + id
        ))).isFalse();
        assertThat(runtime.listTrash()).hasSize(1);
    }

    @Test
    void trashesRestoresAndRollsBackFileStateThroughProjectTrash() throws IOException {
        String id = importTextMaterial();
        ModuleInvocation trash = invocation("materials.trash", Map.of("id", id));
        Map<String, Object> snapshot = module.prepareSnapshot(trash, runtime);
        ModuleResult trashed = module.execute(trash, runtime);
        String trashId = text(nested(trashed.output(), "trashEntry").get("id"));

        assertThat(trashId).isNotBlank();
        assertThat(runtime.exists(runtime.resolveWorkspacePath(
                "modules/module_materials/files/" + id
        ))).isFalse();
        assertThat(module.query("materials.list", Map.of(), runtime))
                .containsEntry("count", 0);
        assertThat(module.query("materials.trash.list", Map.of(), runtime))
                .containsEntry("count", 1);

        module.rollback(trash, snapshot, trashed.output(), runtime);
        assertThat(module.query("materials.list", Map.of(), runtime))
                .containsEntry("count", 1);
        assertThat(runtime.exists(runtime.resolveWorkspacePath(
                "modules/module_materials/files/" + id
        ))).isTrue();

        ModuleInvocation trashAgain = invocation("materials.trash", Map.of("id", id));
        ModuleResult trashedAgain = module.execute(trashAgain, runtime);
        ModuleInvocation restore = invocation("materials.restore", Map.of("id", id));
        ModuleResult restored = module.execute(restore, runtime);
        assertThat(nested(restored.output(), "item"))
                .containsEntry("status", "ACTIVE");
        assertThat(runtime.exists(runtime.resolveWorkspacePath(
                "modules/module_materials/files/" + id
        ))).isTrue();

        module.rollback(restore, Map.of(), restored.output(), runtime);
        assertThat(module.query("materials.list", Map.of(), runtime))
                .containsEntry("count", 0);
        assertThat(module.query("materials.trash.list", Map.of(), runtime))
                .containsEntry("count", 1);
        assertThat(trashedAgain.output()).containsKey("item");
    }

    @Test
    void persistsUpdatesArchivesRestoresAndRollsBackMaterialRelations() throws IOException {
        String sourceId = importTextMaterial("源资料", "同一主题的源资料");
        String targetId = importTextMaterial("目标资料", "同一主题的目标资料");
        ModuleInvocation create = invocation("materials.relation.create", Map.of(
                "sourceId", sourceId,
                "targetId", targetId,
                "relationType", "same_topic",
                "note", "共享主题"
        ));
        Map<String, Object> createSnapshot = module.prepareSnapshot(create, runtime);
        ModuleResult created = module.execute(create, runtime);
        Map<String, Object> relation = nested(created.output(), "item");
        String relationId = text(relation.get("id"));

        assertThat(relation)
                .containsEntry("sourceItemId", sourceId)
                .containsEntry("targetItemId", targetId)
                .containsEntry("relationType", "same_topic")
                .containsEntry("directed", false)
                .containsEntry("status", "ACTIVE");
        assertThat(module.query("materials.relations", Map.of(), runtime))
                .containsEntry("count", 1);
        assertThatThrownBy(() -> module.execute(create, runtime))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("已经存在");

        String newTargetId = importTextMaterial("新目标", "替换关系端点");
        assertThatThrownBy(() -> module.execute(invocation("materials.relation.update", Map.of(
                "id", relationId,
                "targetId", sourceId
        )), runtime)).isInstanceOf(IllegalArgumentException.class).hasMessageContaining("自身");
        assertThatThrownBy(() -> module.execute(invocation("materials.relation.update", Map.of(
                "id", relationId,
                "targetId", "missing-material"
        )), runtime)).isInstanceOf(IllegalArgumentException.class);

        ModuleInvocation update = invocation("materials.relation.update", Map.of(
                "id", relationId,
                "relationType", "supports",
                "targetId", newTargetId,
                "label", "引用背景",
                "note", "源资料支撑目标资料"
        ));
        Map<String, Object> updateSnapshot = module.prepareSnapshot(update, runtime);
        ModuleResult updated = module.execute(update, runtime);
        assertThat(nested(updated.output(), "after"))
                .containsEntry("targetItemId", newTargetId)
                .containsEntry("label", "引用背景")
                .containsEntry("relationType", "supports")
                .containsEntry("directed", true);
        ModuleInvocation independent = invocation("materials.relation.create", Map.of(
                "sourceId", sourceId, "targetId", newTargetId, "relationType", "related"
        ));
        ModuleResult independentCreated = module.execute(independent, runtime);
        assertThatThrownBy(() -> module.execute(invocation("materials.relation.update", Map.of(
                "id", relationId, "relationType", "related"
        )), runtime)).isInstanceOf(IllegalArgumentException.class).hasMessageContaining("已经存在");
        module.rollback(update, updateSnapshot, updated.output(), runtime);
        module.rollback(update, updateSnapshot, updated.output(), runtime);
        assertThat(runtime.readItems(MaterialsModule.RELATIONS))
                .contains(nested(independentCreated.output(), "item"))
                .filteredOn(item -> relationId.equals(item.get("id")))
                .singleElement()
                .satisfies(item -> assertThat(item)
                        .containsEntry("targetItemId", targetId)
                        .containsEntry("label", "同一主题")
                        .containsEntry("relationType", "same_topic")
                        .containsEntry("directed", false));

        ModuleInvocation archive = invocation(
                "materials.relation.archive",
                Map.of("id", relationId)
        );
        ModuleResult archived = module.execute(archive, runtime);
        assertThat(nested(archived.output(), "item")).containsEntry("status", "ARCHIVED");
        assertThat(module.query("materials.relations", Map.of(), runtime))
                .containsEntry("count", 1);

        ModuleResult restored = module.execute(
                invocation("materials.relation.restore", Map.of("id", relationId)),
                runtime
        );
        assertThat(nested(restored.output(), "item")).containsEntry("status", "ACTIVE");

        module.rollback(independent, Map.of(), independentCreated.output(), runtime);
        // A later archive/restore changed the same record and must not be overwritten.
        assertThatThrownBy(() -> module.rollback(create, createSnapshot, created.output(), runtime))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("后续操作");
        assertThat(runtime.readItems(MaterialsModule.RELATIONS))
                .containsExactly(nested(restored.output(), "item"));
    }

    @Test
    void rejectsUnsafeUploadPathsFormatsAndMissingActions() throws IOException {
        Path upload = stageUpload("exe", new byte[]{0x4D, 0x5A});
        assertThatThrownBy(() -> module.execute(invocation(
                "materials.import",
                Map.of(
                        "uploadPath", uploadArgument(upload),
                        "fileName", "tool.exe",
                        "title", "工具"
                )
        ), runtime))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("不支持");

        assertThatThrownBy(() -> module.execute(invocation(
                "materials.import",
                Map.of(
                        "uploadPath", "../outside.pdf",
                        "fileName", "outside.pdf",
                        "title", "越界"
                )
        ), runtime))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("上传路径非法");

        assertThatThrownBy(() -> module.execute(invocation(
                "materials.unknown",
                Map.of()
        ), runtime))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("未知");
    }

    private String importTextMaterial() throws IOException {
        return importTextMaterial("说明资料", "资料正文");
    }

    private String importTextMaterial(String title, String content) throws IOException {
        Path upload = stageUpload("txt", content.getBytes(StandardCharsets.UTF_8));
        ModuleResult imported = module.execute(invocation(
                "materials.import",
                Map.of(
                        "uploadPath", uploadArgument(upload),
                        "fileName", "说明.txt",
                        "title", title,
                        "category", "文档",
                        "tags", "说明",
                        "description", content,
                        "contentType", "text/plain"
                )
        ), runtime);
        return text(nested(imported.output(), "item").get("id"));
    }

    private Path stageUpload(String extension, byte[] content) throws IOException {
        Path upload = workspace.resolve(
                "modules/module_materials/uploads/" + UUID.randomUUID() + "." + extension
        );
        Files.createDirectories(upload.getParent());
        Files.write(upload, content);
        return upload;
    }

    private String relativeWorkspace(Path path) {
        return workspace.relativize(path).toString().replace('\\', '/');
    }

    private String uploadArgument(Path path) {
        String relative = relativeWorkspace(path);
        String prefix = "modules/module_materials/";
        if (!relative.startsWith(prefix)) {
            throw new IllegalArgumentException("测试上传路径不在模块目录内");
        }
        return relative.substring(prefix.length());
    }

    private ModuleInvocation invocation(String actionId, Map<String, Object> arguments) {
        return new ModuleInvocation(
                MaterialsModule.MODULE_ID,
                actionId,
                "plan-materials",
                "step-materials",
                arguments
        );
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> nested(Map<String, Object> source, String key) {
        return (Map<String, Object>) source.get(key);
    }

    private String text(Object value) {
        return value == null ? "" : value.toString();
    }

    private ModuleRuntime newRuntime(Path workspacePath, Path trashPath) {
        Path normalizedWorkspace = workspacePath.toAbsolutePath().normalize();
        Path normalizedTrash = trashPath.toAbsolutePath().normalize();
        Map<String, List<Map<String, Object>>> collections = new LinkedHashMap<>();
        Map<String, TrashRecord> trash = new LinkedHashMap<>();
        ModuleRuntime mocked = mock(ModuleRuntime.class);

        when(mocked.workspaceLabel()).thenReturn("test");
        when(mocked.resolveWorkspacePath(anyString())).thenAnswer(invocation ->
                resolveWorkspace(normalizedWorkspace, invocation.getArgument(0))
        );
        when(mocked.exists(any(Path.class))).thenAnswer(invocation ->
                Files.exists(invocation.getArgument(0), LinkOption.NOFOLLOW_LINKS)
        );
        when(mocked.listDirectory(any(Path.class))).thenAnswer(invocation ->
                listFiles(
                        invocation.getArgument(0),
                        normalizedWorkspace,
                        normalizedTrash
                )
        );
        when(mocked.createDirectory(any(Path.class))).thenAnswer(invocation -> {
            try {
                return Files.createDirectories(invocation.getArgument(0));
            } catch (IOException exception) {
                throw new IllegalStateException("创建目录失败", exception);
            }
        });
        when(mocked.createTextFile(any(Path.class), anyString())).thenAnswer(invocation -> {
            Path file = invocation.getArgument(0);
            try {
                Files.createDirectories(file.getParent());
                Files.writeString(file, invocation.getArgument(1), StandardCharsets.UTF_8);
                return file;
            } catch (IOException exception) {
                throw new IllegalStateException("写入文本失败", exception);
            }
        });
        when(mocked.readTextFile(any(Path.class))).thenAnswer(invocation -> {
            try {
                return Files.readString(invocation.getArgument(0), StandardCharsets.UTF_8);
            } catch (IOException exception) {
                throw new IllegalStateException("读取文本失败", exception);
            }
        });
        doAnswer(invocation -> {
            moveFile(invocation.getArgument(0), invocation.getArgument(1));
            return null;
        }).when(mocked).move(any(Path.class), any(Path.class));
        when(mocked.moveToTrash(any(Path.class), anyString(), anyString()))
                .thenAnswer(invocation -> {
                    Path source = invocation.getArgument(0);
                    String id = UUID.randomUUID().toString();
                    Path stored = normalizedTrash.resolve(id).resolve(source.getFileName());
                    moveFile(source, stored);
                    TrashEntry entry = new TrashEntry(
                            id,
                            relativePath(normalizedWorkspace, normalizedTrash, source),
                            "trash/" + normalizedTrash.relativize(stored)
                                    .toString()
                                    .replace('\\', '/'),
                            source.getFileName().toString(),
                            Instant.now().toString()
                    );
                    trash.put(id, new TrashRecord(
                            entry,
                            source.toAbsolutePath().normalize(),
                            stored
                    ));
                    return entry;
                });
        when(mocked.restoreFromTrash(anyString())).thenAnswer(invocation -> {
            TrashRecord record = trash.get(invocation.getArgument(0));
            if (record == null) {
                throw new IllegalArgumentException("回收站条目不存在");
            }
            moveFile(record.stored(), record.original());
            trash.remove(invocation.getArgument(0));
            return record.original();
        });
        when(mocked.listTrash()).thenAnswer(invocation ->
                trash.values().stream().map(TrashRecord::entry).toList()
        );
        when(mocked.readItems(anyString())).thenAnswer(invocation ->
                collections.getOrDefault(invocation.getArgument(0), List.of()).stream()
                        .map(LinkedHashMap::new)
                        .map(Map::copyOf)
                        .toList()
        );
        when(mocked.hasItems(anyString())).thenAnswer(invocation ->
                collections.containsKey(invocation.getArgument(0))
        );
        doAnswer(invocation -> {
            List<Map<String, Object>> items = invocation.getArgument(1);
            collections.put(
                    invocation.getArgument(0),
                    items.stream().map(LinkedHashMap::new).map(Map::copyOf).toList()
            );
            return null;
        }).when(mocked).writeItems(anyString(), anyList());
        when(mocked.newId()).thenAnswer(invocation -> UUID.randomUUID().toString());
        when(mocked.relativePath(any(Path.class))).thenAnswer(invocation ->
                relativePath(
                        normalizedWorkspace,
                        normalizedTrash,
                        invocation.getArgument(0)
                )
        );
        return mocked;
    }

    private Path resolveWorkspace(Path workspacePath, String relativePath) {
        Path resolved = workspacePath.resolve(relativePath).normalize();
        if (!resolved.startsWith(workspacePath)) {
            throw new IllegalArgumentException("路径越过工作区");
        }
        return resolved;
    }

    private List<FileEntry> listFiles(
            Path directory,
            Path workspacePath,
            Path trashPath
    ) {
        try (var stream = Files.list(directory)) {
            return stream
                    .sorted(Comparator.comparing(path -> path.getFileName().toString()))
                    .map(path -> {
                        try {
                            boolean isDirectory = Files.isDirectory(
                                    path,
                                    LinkOption.NOFOLLOW_LINKS
                            );
                            return new FileEntry(
                                    path.getFileName().toString(),
                                    relativePath(workspacePath, trashPath, path),
                                    isDirectory,
                                    isDirectory ? 0 : Files.size(path),
                                    Instant.ofEpochMilli(
                                            Files.getLastModifiedTime(path).toMillis()
                                    ).toString()
                            );
                        } catch (IOException exception) {
                            throw new IllegalStateException(exception);
                        }
                    })
                    .toList();
        } catch (IOException exception) {
            throw new IllegalStateException("读取目录失败", exception);
        }
    }

    private void moveFile(Path source, Path target) {
        try {
            Files.createDirectories(target.getParent());
            Files.move(source, target);
        } catch (IOException exception) {
            throw new IllegalStateException("移动失败", exception);
        }
    }

    private String relativePath(Path workspacePath, Path trashPath, Path path) {
        Path normalized = path.toAbsolutePath().normalize();
        if (normalized.startsWith(workspacePath)) {
            return workspacePath.relativize(normalized).toString().replace('\\', '/');
        }
        if (normalized.startsWith(trashPath)) {
            return "trash/" + trashPath.relativize(normalized)
                    .toString()
                    .replace('\\', '/');
        }
        throw new IllegalArgumentException("路径不在受控根内");
    }

    private record TrashRecord(TrashEntry entry, Path original, Path stored) {
    }
}
