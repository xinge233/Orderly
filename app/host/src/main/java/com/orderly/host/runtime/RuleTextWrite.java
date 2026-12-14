package com.orderly.host.runtime;

import com.orderly.kernel.ModuleInvocation;
import com.orderly.kernel.RuleArchive;
import com.orderly.kernel.TrashEntry;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.*;
import static com.orderly.host.runtime.LocalRuleService.*;

/** 只发布由宿主复核的两份归档；不接受模块指定任意路径、文件内容、可覆盖标志或备份凭据。 */
final class RuleTextWrite {
    private RuleTextWrite() {}

    static Path managed(WorkspaceRuntime runtime, String owner, String documentId) {
        if (!documentId.matches("[a-zA-Z0-9_-]{1,128}")) throw conflict("归档标识无效");
        return runtime.resolveWorkspacePath("modules/" + owner + "/files/" + documentId + "/file.md");
    }

    static Optional<RuleArchive> selected(ModuleInvocation invocation) {
        var context = applying(invocation);
        if (context == null || !"EVENT_ARCHIVE".equals(context.binding().spec().kind())) return Optional.empty();
        var data = context.poll().state();
        boolean file = "a1".equals(invocation.stepId());
        var expected = context.binding().tool(file ? "file" : "document");
        if (!expected.moduleId().equals(invocation.moduleId()) || !expected.id().equals(invocation.actionId()))
            throw conflict("归档步骤与确认不一致");
        return Optional.of(new RuleArchive(file ? "" : value(data, "documentId"),
                !data.containsKey("fileIdentity"), value(data, "revision"),
                value(context.poll().calls().getFirst().arguments(), "content")));
    }

    private static Path destination(WorkspaceRuntime runtime, ModuleInvocation call, String id) throws IOException {
        if (!id.isEmpty()) {
            var target = managed(runtime, call.moduleId(), id);
            Path ancestor = target;
            while (Files.notExists(ancestor, LinkOption.NOFOLLOW_LINKS) && !ancestor.equals(runtime.workspaceRoot()))
                ancestor = ancestor.getParent();
            OriginalReview.requirePlainPath(runtime.workspaceRoot(), ancestor);
            return target;
        }
        String root = value(call.arguments(), "rootId");
        String path = value(call.arguments(), "path");
        if (!path.toLowerCase(Locale.ROOT).endsWith(".md")) throw conflict("归档文件必须为 Markdown");
        var grant = runtime.originalGrant(root, path, true);
        Path target = runtime.resolveAuthorizedPath(root, path);
        OriginalReview.requirePlainPath(grant.rootPath(), target.getParent());
        return target;
    }

    static Map<String, Object> publish(WorkspaceRuntime runtime, ModuleInvocation call, Runnable register) {
        RuleArchive archive = selected(call).orElseThrow(() -> conflict("未确认的归档步骤"));
        var context = applying(call);
        var state = context.poll().state();
        if (!runtime.grantGeneration(context.binding().argument("rootId")).equals(state.get("grant")))
            throw conflict("目录授权已变化，拒绝继续归档");
        boolean file = archive.documentId().isEmpty();
        String expected = value(state, file ? "fileIdentity" : "materialIdentity");
        byte[] bytes = archive.text().getBytes(StandardCharsets.UTF_8);
        if (bytes.length == 0 || bytes.length > 65536) throw conflict("归档内容超出范围");
        Path target;
        try {
            target = destination(runtime, call, archive.documentId());
            if (file && !ArchiveProgram.parentKey(target.getParent()).equals(state.get("parentKey")))
                throw conflict("目标目录已替换");
            if (!file && archive.creating()) {
                if (!Files.notExists(target.getParent(), LinkOption.NOFOLLOW_LINKS)) throw conflict("归档资料目录已存在");
                runtime.createDirectory(target.getParent());
            }
        } catch (IOException invalid) { throw conflict("归档路径不可用"); }
        Path stage = target.resolveSibling(".orderly-archive-" + runtime.newId() + ".tmp");
        TrashEntry backup = null;
        Map<String, Object> proof;
        try (var parent = FileCopyTree.lockDirectory(target.getParent())) {
            if (!target.equals(destination(runtime, call, archive.documentId()))) throw conflict("归档位置已变化");
            if (archive.creating() && !Files.notExists(target, LinkOption.NOFOLLOW_LINKS))
                throw conflict("归档目标已存在，拒绝覆盖");
            Files.write(stage, bytes, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE, LinkOption.NOFOLLOW_LINKS);
            String own = OriginalReview.exportIdentity(stage);
            try (var input = Files.newInputStream(stage, LinkOption.NOFOLLOW_LINKS)) {
                if (!Arrays.equals(bytes, input.readNBytes(bytes.length + 1)))
                    throw new IOException("暂存正文已变化，拒绝发布");
            }
            if (!archive.creating()) backup = runtime.recycleRuleVersion(target, expected, false, call, "previous");
            proof = Map.of("identity", own, "documentId", archive.documentId(),
                    "previous", expected, "backupId", backup == null ? "" : backup.id(),
                    "parent", ArchiveProgram.parentKey(target.getParent()));
            verify(stage, own, false);
            Files.move(stage, target);
        } catch (IOException | RuntimeException failure) {
            try {
                if (backup != null && Files.notExists(target, LinkOption.NOFOLLOW_LINKS))
                    runtime.restoreFromTrash(backup.id());
                if (Files.exists(stage, LinkOption.NOFOLLOW_LINKS))
                    runtime.moveToTrashForRecovery(stage, call.planId(), "stage-" + call.stepId());
                if (!file && archive.creating() && Files.isDirectory(target.getParent(), LinkOption.NOFOLLOW_LINKS)) {
                    try (var entries = Files.list(target.getParent())) {
                        if (entries.findAny().isEmpty()) runtime.moveToTrashForRecovery(target.getParent(),
                                call.planId(), "empty-" + call.stepId());
                    }
                }
            } catch (RuntimeException | IOException recovery) {
                failure.addSuppressed(recovery);
                throw new IllegalStateException("归档写入不完整，请核对回收站与目标，未自动重试", failure);
            }
            throw new IllegalStateException("目标已变化或写入失败，未覆盖冲突内容", failure);
        }
        try {
            register.run();
        } catch (RuntimeException failure) {
            try { undo(runtime, call, proof); }
            catch (RuntimeException failedUndo) {
                failure.addSuppressed(failedUndo);
                throw new IllegalStateException("资料登记失败，文件回退不完整，请检查目标和回收站", failure);
            }
            throw failure;
        }
        return proof;
    }

    static void undo(WorkspaceRuntime runtime, ModuleInvocation call, Map<String, Object> proof) {
        String id = value(proof, "documentId");
        String backup = value(proof, "backupId");
        try {
            Path target = destination(runtime, call, id);
            if (!ArchiveProgram.parentKey(target.getParent()).equals(proof.get("parent")))
                throw conflict("原归档目录已变化，保留现状");
            boolean whole = !id.isEmpty() && backup.isEmpty();
            if (!backup.isEmpty()) runtime.verifyRuleBackup(backup, target, value(proof, "previous"));
            Path recycle = whole ? target.getParent() : target;
            try (var parent = FileCopyTree.lockDirectory(recycle.getParent())) {
                var removed = runtime.recycleRuleVersion(recycle, value(proof, "identity"), whole, call, "undo");
                if (!backup.isEmpty()) {
                    try {
                        runtime.restoreFromTrash(backup);
                    } catch (RuntimeException failure) {
                        try { runtime.restoreFromTrash(removed.id()); }
                        catch (RuntimeException recovery) {
                            failure.addSuppressed(recovery);
                            throw new IllegalStateException("回退不完整，所有可恢复版本保留在回收站", failure);
                        }
                        throw failure;
                    }
                }
            }
        } catch (IOException failure) { throw conflict("无法复核归档回退目标，保留现状"); }
    }

    static void verify(Path resource, String identity, boolean folder) throws IOException {
        Path file = resource;
        if (folder) {
            try (var children = Files.list(resource)) {
                if (children.limit(2).count() != 1) throw new IOException("资料目录有其它内容");
            }
            file = resource.resolve("file.md");
        }
        if (!OriginalReview.exportIdentity(file).equals(identity)) throw new IOException("归档已变化");
    }
}
