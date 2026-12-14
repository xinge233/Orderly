package com.orderly.host.runtime;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.orderly.kernel.FileWriteResult;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.condition.EnabledOnOs;
import org.junit.jupiter.api.condition.OS;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class WorkspaceRuntimeAuthorizedFilesTest {

    @TempDir
    Path temporaryDirectory;

    @Test
    void ruleCaptionShowsCurrentLabelNeverPhysicalPathsOrControlText() throws Exception {
        Path root = Files.createDirectories(temporaryDirectory.resolve("scope"));
        WorkspaceRuntime runtime = runtime(temporaryDirectory.resolve("data"));
        String id = runtime.authorizeFileRoot(root.toString(), "青禾", true, false).id();
        assertThat(runtime.ruleRootLabel(id)).isEqualTo("青禾");
        for (String unsafe : List.of(root.toAbsolutePath().toString(), "甲\n乙", "甲" + (char) 0x202E + "乙")) {
            runtime.authorizeFileRoot(root.toString(), unsafe, true, false);
            assertThat(runtime.ruleRootLabel(id)).isEqualTo("本机目录");
        }
        runtime.revokeFileRoot(id);
        assertThat(runtime.ruleRootLabel(id)).contains("不可用");
    }

    @Test
    void largestFilesRanksNestedFilesAndRequiresActiveAuthorization() throws Exception {
        Path root = Files.createDirectories(temporaryDirectory.resolve("authorized"));
        Path nested = Files.createDirectory(root.resolve("nested"));
        Files.write(root.resolve("small.bin"), new byte[2]);
        Files.write(nested.resolve("largest.bin"), new byte[20]);
        WorkspaceRuntime runtime = runtime(temporaryDirectory.resolve("data"));
        String rootId = runtime.authorizeFileRoot(root.toString(), "测试根", false, false).id();

        assertThat(runtime.findLargestAuthorizedFiles(rootId, "", null))
                .containsEntry("entries", List.of(Map.of("path", "nested/largest.bin", "size", 20L),
                        Map.of("path", "small.bin", "size", 2L)))
                .containsEntry("complete", true)
                .containsEntry("scanned", 2);
        assertThatThrownBy(() -> runtime.findLargestAuthorizedFiles(rootId, "..", null))
                .isInstanceOf(IllegalArgumentException.class);
        runtime.revokeFileRoot(rootId);
        assertThatThrownBy(() -> runtime.findLargestAuthorizedFiles(rootId, "", null))
                .isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void cancelledLargestFileScanReturnsAnIncompleteResult() throws Exception {
        Path root = Files.createDirectory(temporaryDirectory.resolve("authorized"));
        Files.write(root.resolve("file.bin"), new byte[10]);
        LargestFileScan scan = new LargestFileScan(root, root, ignored -> true, ignored -> false);
        scan.cancel();
        assertThat(scan.run()).containsEntry("stopReason", "cancelled")
                .containsEntry("complete", false).containsEntry("scanned", 0);
    }

    @Test
    void firstStartDoesNotAuthorizeAnyFileRootWithoutUserAction() throws Exception {
        Path data = temporaryDirectory.resolve("data");
        WorkspaceRuntime runtime = runtime(data);

        assertThat(runtime.listFileRoots()).isEmpty();
        assertThat(new ObjectMapper().readTree(
                Files.readString(data.resolve("file-roots.json"))
        ).isEmpty()).isTrue();
    }

    @Test
    void startupRemovesLegacyImplicitUserHomeRootAndPersistsExplicitRoots() throws Exception {
        Path data = temporaryDirectory.resolve("data");
        Path explicitRoot = Files.createDirectories(temporaryDirectory.resolve("explicit"));
        Path userHome = Path.of(System.getProperty("user.home")).toAbsolutePath().normalize();
        List<Map<String, Object>> roots = List.of(
                Map.of(
                        "id", "legacy-user-home",
                        "label", "用户目录",
                        "path", userHome.toString(),
                        "read", true,
                        "write", true,
                        "delete", true
                ),
                Map.of(
                        "id", "explicit-root",
                        "label", "显式资料",
                        "path", explicitRoot.toString(),
                        "read", true,
                        "write", false,
                        "delete", false
                )
        );
        Files.createDirectories(data);
        ObjectMapper objectMapper = new ObjectMapper();
        Files.writeString(data.resolve("file-roots.json"), objectMapper.writeValueAsString(roots));

        WorkspaceRuntime runtime = runtime(data);

        assertThat(runtime.listFileRoots())
                .extracting(root -> root.id())
                .containsExactly("explicit-root");
        var persisted = objectMapper.readTree(Files.readString(data.resolve("file-roots.json")));
        assertThat(persisted.size()).isEqualTo(1);
        assertThat(persisted.get(0).path("id").asText()).isEqualTo("explicit-root");
        assertThat(persisted.get(0).path("label").asText()).isEqualTo("显式资料");
    }

    @Test
    void authorizedRootDescriptorDoesNotExposeAbsolutePath() throws Exception {
        Path data = temporaryDirectory.resolve("data");
        Path root = Files.createDirectories(temporaryDirectory.resolve("authorized"));
        WorkspaceRuntime runtime = runtime(data);

        var descriptor = runtime.authorizeFileRoot(root.toString(), "测试根", true, true);

        assertThat(descriptor.label()).isEqualTo("测试根");
        assertThat(descriptor.read()).isTrue();
        assertThat(descriptor.write()).isTrue();
        assertThat(descriptor.delete()).isTrue();
        assertThat(new ObjectMapper().writeValueAsString(runtime.listFileRoots()))
                .doesNotContain(root.toString());
        Files.writeString(root.resolve("note.txt"), "撤销后不可读取");
        String token = runtime.issueReadGrant(descriptor.id(), "note.txt", "summary")
                .get("token")
                .toString();
        runtime.revokeFileRoot(descriptor.id());
        assertThat(runtime.listFileRoots()).isEmpty();
        assertThatThrownBy(() -> runtime.readGrantedText(token, 0, 100))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("不存在或已过期");
    }

    @Test
    void overwriteUsesTrashBackupAndCanRestoreOriginalContent() throws Exception {
        Path data = temporaryDirectory.resolve("data");
        Path root = Files.createDirectories(temporaryDirectory.resolve("authorized"));
        Path file = root.resolve("note.txt");
        Files.writeString(file, "old");
        WorkspaceRuntime runtime = runtime(data);
        var authorized = runtime.authorizeFileRoot(root.toString(), "测试根", true, true);
        Path target = runtime.resolveAuthorizedPath(authorized.id(), "note.txt");

        FileWriteResult result = runtime.writeAuthorizedTextFile(
                target,
                "new",
                true,
                "write-test",
                "step-1"
        );

        assertThat(Files.readString(target)).isEqualTo("new");
        assertThat(result.backup()).isNotNull();
        assertThat(runtime.listTrash()).extracting(entry -> entry.id())
                .contains(result.backup().id());

        runtime.moveToTrash(target, "rollback-test", "step-1");
        runtime.restoreFromTrash(result.backup().id());
        assertThat(Files.readString(target)).isEqualTo("old");
    }

    @Test
    void overwriteUsesRecoveryBackupWithoutGrantingDirectDelete() throws Exception {
        Path data = temporaryDirectory.resolve("data");
        Path root = Files.createDirectories(temporaryDirectory.resolve("authorized"));
        Files.writeString(root.resolve("note.txt"), "old");
        WorkspaceRuntime runtime = runtime(data);
        var authorized = runtime.authorizeFileRoot(root.toString(), "测试根", true, false);
        Path target = runtime.resolveAuthorizedPath(authorized.id(), "note.txt");

        FileWriteResult result = runtime.writeAuthorizedTextFile(
                target,
                "new",
                true,
                "write-test",
                "step-1"
        );
        assertThat(Files.readString(target)).isEqualTo("new");
        assertThat(result.backup()).isNotNull();
        assertThatThrownBy(() -> runtime.moveToTrash(target, "delete-test", "step-2"))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("删除能力");
    }

    @Test
    void authorizedRelativePathCannotEscapeRoot() throws Exception {
        Path data = temporaryDirectory.resolve("data");
        Path root = Files.createDirectories(temporaryDirectory.resolve("authorized"));
        WorkspaceRuntime runtime = runtime(data);
        var authorized = runtime.authorizeFileRoot(root.toString(), "测试根", true, true);

        assertThatThrownBy(() -> runtime.resolveAuthorizedPath(authorized.id(), "../escape.txt"))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("授权根边界");
    }

    @Test
    void trashedAuthorizedFileReturnsNoHostAbsolutePathAndCanBeRestored() throws Exception {
        Path data = temporaryDirectory.resolve("data");
        Path root = Files.createDirectories(temporaryDirectory.resolve("authorized"));
        Path file = root.resolve("note.txt");
        Files.writeString(file, "待回收");
        WorkspaceRuntime runtime = runtime(data);
        var authorized = runtime.authorizeFileRoot(root.toString(), "测试根", true, true);

        var entry = runtime.moveToTrash(
                runtime.resolveAuthorizedPath(authorized.id(), "note.txt"),
                "delete-test",
                "step-1"
        );

        assertThat(entry.originalPath()).startsWith(authorized.id() + ":");
        assertThat(new ObjectMapper().writeValueAsString(entry.asMap()))
                .doesNotContain(root.toString(), data.toString());
        Path restored = runtime.restoreFromTrash(entry.id());
        assertThat(Files.readString(restored)).isEqualTo("待回收");
    }

    @Test
    void readGrantUsesOpaqueTokenAndExpiresOnlyInMemory() throws Exception {
        Path data = temporaryDirectory.resolve("data");
        Path root = Files.createDirectories(temporaryDirectory.resolve("authorized"));
        Files.writeString(root.resolve("note.txt"), "授权正文");
        WorkspaceRuntime runtime = runtime(data);
        var authorized = runtime.authorizeFileRoot(root.toString(), "测试根", true, true);

        var grant = runtime.issueReadGrant(authorized.id(), "note.txt", "summary");
        var result = runtime.readGrantedText(grant.get("token").toString(), 0, 100);

        assertThat(result.content()).isEqualTo("授权正文");
        assertThatThrownBy(() -> runtime.readGrantedText("missing-token", 0, 100))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("不存在或已过期");
    }

    @Test
    void sessionRootStaysInMemoryAndDoesNotCreatePersistentAuthorization() throws Exception {
        Path data = temporaryDirectory.resolve("data");
        Path root = Files.createDirectories(temporaryDirectory.resolve("session-volume"));
        WorkspaceRuntime runtime = runtime(data);

        var descriptor = runtime.authorizeSessionFileRoot(root.toString(), "会话目录");

        assertThat(runtime.listFileRoots()).extracting(item -> item.id())
                .containsExactly(descriptor.id());
        assertThat(new ObjectMapper().readTree(
                Files.readString(data.resolve("file-roots.json"))
        ).isEmpty()).isTrue();
        assertThat(runtime.resolveAuthorizedPath(descriptor.id(), "note.txt"))
                .isEqualTo(root.resolve("note.txt"));
        assertThatThrownBy(() -> runtime.writeAuthorizedTextFile(
                root.resolve("note.txt"),
                "blocked",
                false,
                "session-test",
                "step-1"
        )).isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("写入能力");
    }

    @Test
    void sessionRootCanBePromotedToPersistentAuthorizationOnlyWhenRequested() throws Exception {
        Path data = temporaryDirectory.resolve("data");
        Path root = Files.createDirectories(temporaryDirectory.resolve("persisted-volume"));
        WorkspaceRuntime runtime = runtime(data);
        var session = runtime.authorizeSessionFileRoot(root.toString(), "待记住目录");

        var persisted = runtime.persistSessionFileRoot(session.id());

        assertThat(persisted.id()).isEqualTo(session.id());
        assertThat(runtime.volumeIdentityForRoot(persisted.id())).isEmpty();
        WorkspaceRuntime restarted = runtime(data);
        assertThat(restarted.listFileRoots()).extracting(item -> item.id())
                .containsExactly(persisted.id());
    }

    @Test
    void revokingSessionVolumeDoesNotRemovePersistentAuthorizations() throws Exception {
        Path data = temporaryDirectory.resolve("data");
        Path persistentRoot = Files.createDirectories(temporaryDirectory.resolve("persistent-root"));
        Path sessionRoot = Files.createDirectories(temporaryDirectory.resolve("session-root"));
        WorkspaceRuntime runtime = runtime(data);
        var persistent = runtime.authorizeFileRoot(
                persistentRoot.toString(),
                "持久目录",
                false,
                false
        );
        var session = runtime.authorizeSessionFileRoot(sessionRoot.toString(), "会话目录");

        runtime.revokeFileRoot(session.id());

        assertThat(runtime.listFileRoots()).extracting(item -> item.id())
                .containsExactly(persistent.id());
    }

    @Test
    void persistentRootCannotBePromotedAgain() throws Exception {
        Path data = temporaryDirectory.resolve("data");
        Path root = Files.createDirectories(temporaryDirectory.resolve("already-persistent"));
        WorkspaceRuntime runtime = runtime(data);
        var persistent = runtime.authorizeFileRoot(
                root.toString(),
                "持久目录",
                false,
                false
        );

        assertThatThrownBy(() -> runtime.persistSessionFileRoot(persistent.id()))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("已经持久授权");
    }

    @Test
    void openFileDelegatesOnlyAfterAuthorizedPathValidation() throws Exception {
        Path data = temporaryDirectory.resolve("data");
        Path root = Files.createDirectories(temporaryDirectory.resolve("authorized-open"));
        Path file = root.resolve("note.txt");
        Files.writeString(file, "打开测试");
        List<Path> opened = new ArrayList<>();
        WorkspaceRuntime runtime = runtime(data, opened::add);
        var authorized = runtime.authorizeFileRoot(root.toString(), "测试根", false, false);

        runtime.openFile(runtime.resolveAuthorizedPath(authorized.id(), "note.txt"));

        assertThat(opened).containsExactly(file.toAbsolutePath().normalize());
    }

    @Test
    void openFileCopyOpensReadOnlyCopyAndProtectsOriginal() throws Exception {
        Path root = Files.createDirectories(temporaryDirectory.resolve("authorized-copy"));
        Path source = Files.writeString(root.resolve("note.txt"), "原始内容");
        List<Path> opened = new ArrayList<>();
        WorkspaceRuntime runtime = runtime(temporaryDirectory.resolve("data"), opened::add);
        var authorized = runtime.authorizeFileRoot(root.toString(), "只读根", false, false);

        runtime.openFileCopy(runtime.resolveAuthorizedPath(authorized.id(), "note.txt"));

        assertThat(opened).hasSize(1);
        Path copy = opened.getFirst();
        assertThat(copy).isNotEqualTo(source).hasFileName("note.txt");
        assertThat(Files.readString(copy)).isEqualTo("原始内容");
        assertThatThrownBy(() -> Files.writeString(copy, "外部编辑"))
                .isInstanceOf(java.io.IOException.class);
        assertThat(Files.readString(source)).isEqualTo("原始内容");
        Path shortcut = Files.writeString(root.resolve("shortcut.lnk"), "快捷方式");
        assertThatThrownBy(() -> runtime.openFileCopy(shortcut))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("不支持");
        assertThatThrownBy(() -> runtime.openFileCopy(temporaryDirectory.resolve("outside.txt")))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> runtime.openFileCopy(root))
                .isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("普通文件");
        assertThat(opened).containsExactly(copy);
        runtime.cleanTemporaryOpenCopies();
        assertThat(copy).doesNotExist();
        assertThat(source).exists();
    }

    @Test
    @EnabledOnOs(OS.WINDOWS)
    void windowsPreviewLockPreventsReplacingSourceAndItsParent() throws Exception {
        Path parent = Files.createDirectory(temporaryDirectory.resolve("source-parent"));
        Path file = Files.writeString(parent.resolve("note.txt"), "原件").toRealPath();
        try (var locked = WindowsPreviewSource.lock(file)) {
            assertThatThrownBy(() -> Files.move(file, parent.resolve("renamed.txt")))
                    .isInstanceOf(java.io.IOException.class);
            assertThatThrownBy(() -> Files.move(parent, temporaryDirectory.resolve("renamed-parent")))
                    .isInstanceOf(java.io.IOException.class);
        }
        assertThat(Files.move(file, parent.resolve("renamed.txt"))).hasContent("原件");
    }

    @Test
    void initializationRecyclesOnlyCopiesFromStoppedProcesses() throws Exception {
        Path data = temporaryDirectory.resolve("data");
        Path state = Files.createDirectories(data.resolve("state"));
        Path abandoned = Files.createDirectory(state.resolve("orderly-open-4294967295-1"));
        Path active = Files.createDirectory(
                state.resolve("orderly-open-" + ProcessHandle.current().pid() + "-2"));
        Path unrelated = Files.createDirectory(state.resolve("orderly-open-unrelated"));
        Files.writeString(abandoned.resolve("note.txt"), "遗留副本");

        runtime(data);

        assertThat(abandoned).doesNotExist();
        assertThat(data.resolve("trash/open-previews").resolve(abandoned.getFileName()).resolve("note.txt"))
                .hasContent("遗留副本");
        assertThat(active).isDirectory();
        assertThat(unrelated).isDirectory();
    }

    @Test
    void openFileRejectsUnauthorizedAndDirectoryBeforeNativeOpen() throws Exception {
        Path data = temporaryDirectory.resolve("data");
        Path root = Files.createDirectories(temporaryDirectory.resolve("authorized-open"));
        Path directory = Files.createDirectories(root.resolve("folder"));
        Path outside = temporaryDirectory.resolve("outside.txt");
        Files.writeString(outside, "越界");
        List<Path> opened = new ArrayList<>();
        WorkspaceRuntime runtime = runtime(data, opened::add);
        var authorized = runtime.authorizeFileRoot(root.toString(), "测试根", false, false);

        assertThatThrownBy(() -> runtime.openFile(outside))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> runtime.openFile(
                runtime.resolveAuthorizedPath(authorized.id(), "folder")
        )).isInstanceOf(IllegalArgumentException.class)
                .hasMessageContaining("普通文件");
        assertThat(opened).isEmpty();
    }

    private WorkspaceRuntime runtime(Path data) {
        return runtime(data, file -> {
            throw new AssertionError("测试不应启动外部应用：" + file);
        });
    }

    private WorkspaceRuntime runtime(Path data, SystemFileOpener fileOpener) {
        WorkspaceRuntime runtime = new WorkspaceRuntime(
                data.toString(),
                new ObjectMapper(),
                fileOpener
        );
        runtime.initialize();
        return runtime;
    }
}
