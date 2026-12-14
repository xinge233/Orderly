package com.orderly.host.runtime;

import com.orderly.host.moduledata.ModuleDataService;
import com.orderly.kernel.ModuleInvocation;
import com.orderly.kernel.OriginalTransfer;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.time.Instant;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Supplier;

/** 只存在于宿主内存的计划绑定。无可序列化路径或可交给模型复用的令牌。 */
public final class OriginalReview {
    record Ticket(ModuleInvocation request, OriginalTransfer spec, FileRootRegistration grant, String generation,
                  String sourceIdentity, String sourceKey, String parentIdentity, long size) {
        String summary() {
            String file = grant.label() + " / " + spec.path();
            return (spec.exporting() ? spec.label() + " → " + file : file + " → " + spec.label())
                    + " · " + size + " B · 保留原件，不覆盖";
        }
    }

    private final String planId;
    private final Instant expiresAt;
    private final Map<String, Ticket> tickets;
    private final AtomicBoolean consumed = new AtomicBoolean();
    private static final ThreadLocal<Map<String, Ticket>> ACTIVE = new ThreadLocal<>();

    OriginalReview(String planId, Instant expiresAt, Map<String, Ticket> tickets) {
        this.planId = planId;
        this.expiresAt = expiresAt;
        this.tickets = Map.copyOf(tickets);
    }

    public String description(int index, String fallback) {
        Ticket ticket = tickets.get("a" + (index + 1));
        return ticket == null ? fallback : ticket.summary();
    }

    public Instant expiresAt() {
        return expiresAt;
    }

    <T> T confirmed(String id, Instant now, java.util.function.Consumer<Ticket> validate, Supplier<T> operation) {
        if (!planId.equals(id) || !now.isBefore(expiresAt) || ACTIVE.get() != null
                || !consumed.compareAndSet(false, true)) {
            throw new IllegalArgumentException("原件传递未确认、已过期或已使用，请重新预览");
        }
        tickets.values().forEach(validate);
        ACTIVE.set(new HashMap<>(tickets));
        try {
            return operation.get();
        } finally {
            ACTIVE.remove();
        }
    }

    static Ticket require(String owner, ModuleInvocation invocation) {
        var current = ACTIVE.get();
        Ticket ticket = current == null ? null : current.get(invocation.stepId());
        if (ticket == null || !invocation.moduleId().equals(owner)
                || !ticket.request().moduleId().equals(owner)
                || !ticket.request().actionId().equals(invocation.actionId())
                || !ticket.request().arguments().equals(invocation.arguments())) {
            throw new IllegalArgumentException("原件传递必须先预览，再由本机用户确认原计划");
        }
        return ticket;
    }

    static String objectKey(Path path, BasicFileAttributes attr) throws IOException {
        if (attr.fileKey() != null) return attr.fileKey().toString();
        if (!LocalVolumeIdentity.isWindows()) throw new IOException("文件身份不可核验");
        try (var locked = WindowsPreviewSource.lockDirectory(path)) {
            return locked.objectKey();
        }
    }

    static Ticket inspect(WorkspaceRuntime runtime, ModuleInvocation request, OriginalTransfer spec) {
        if (!spec.rootId().equals(request.arguments().get("rootId"))
                || !spec.path().equals(request.arguments().get("path"))) {
            throw new IllegalArgumentException("传递目标与本次计划参数不一致");
        }
        try {
            String generation = runtime.grantGeneration(spec.rootId());
            var grant = runtime.originalGrant(spec.rootId(), spec.path(), spec.exporting());
            Path external = runtime.resolveAuthorizedPath(spec.rootId(), spec.path());
            Path source = external;
            if (spec.exporting()) {
                if (!Files.notExists(external, LinkOption.NOFOLLOW_LINKS)) {
                    throw new IllegalArgumentException("目标已存在或不可校验，请另选文件名，拒绝覆盖");
                }
                source = runtime.resolveWorkspacePath("modules/" + request.moduleId() + "/" + spec.managedSource());
                checkManaged(runtime, request.moduleId(), source);
            }
            requirePlainPath(grant.rootPath(), spec.exporting() ? external.getParent() : external);
            var parent = Files.readAttributes(external.getParent(), BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
            if (!parent.isDirectory()) throw new IOException("目录身份不可核验");
            var attr = Files.readAttributes(source, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
            if (!attr.isRegularFile() || attr.size() < 1
                    || attr.size() > ModuleDataService.MAX_BYTES) {
                throw new IllegalArgumentException("仅支持可核验且非空、最大 64 MiB 的普通文件");
            }
            // 身份包含文件键、时间、大小和本地 SHA-256，不向模型或界面投影摘要。
            return new Ticket(request, spec, grant, generation, FileCopyTree.identity(source),
                    objectKey(source, attr), objectKey(external.getParent(), parent) + ":" + parent.creationTime(), attr.size());
        } catch (IOException | SecurityException e) {
            throw new IllegalArgumentException("原件或目标目录不存在、不可读或身份无法核对", e);
        }
    }

    static void requirePlainPath(Path base, Path end) throws IOException {
        if (!end.normalize().equals(end) || !end.startsWith(base) || ScanPathGuard.isRedirected(base)) {
            throw new IOException("路径不属于当前根");
        }
        Path cursor = base;
        for (Path part : base.relativize(end)) {
            cursor = cursor.resolve(part);
            if (ScanPathGuard.isRedirected(cursor)) throw new IOException("拒绝链接和重解析点");
        }
    }

    static void checkManaged(WorkspaceRuntime runtime, String owner, Path resource) throws IOException {
        Path root = runtime.resolveWorkspacePath("modules/" + owner);
        if (!resource.startsWith(root) || root.relativize(resource).getNameCount() < 2) {
            throw new IllegalArgumentException("原件不属于所选模块");
        }
        requirePlainPath(runtime.workspaceRoot(), resource);
    }

    /** NTFS 同名重建时可沿用旧路径的创建时间。改用卷/文件 ID、修改时间、长度与字节证明来跨重命名核对。 */
    static String exportIdentity(Path path) throws IOException {
        try (var locked = LocalVolumeIdentity.isWindows() ? WindowsPreviewSource.lock(path) : null) {
            var attr = Files.readAttributes(path, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
            if (!attr.isRegularFile() || attr.size() < 1 || attr.size() > ModuleDataService.MAX_BYTES) {
                throw new IOException("非本次导出原件");
            }
            var hash = java.security.MessageDigest.getInstance("SHA-256");
            String identity = objectKey(path, attr) + ":" + attr.lastModifiedTime() + ":" + attr.size() + ":";
            hash.update(identity.getBytes(java.nio.charset.StandardCharsets.UTF_8));
            try (var input = Files.newInputStream(path, LinkOption.NOFOLLOW_LINKS);
                 var out = new java.security.DigestOutputStream(java.io.OutputStream.nullOutputStream(), hash)) {
                if (input.transferTo(out) != attr.size()) throw new IOException("副本正在变化");
            }
            return java.util.HexFormat.of().formatHex(hash.digest());
        } catch (java.security.NoSuchAlgorithmException failure) {
            throw new IllegalStateException(failure);
        }
    }

    static String copy(WorkspaceRuntime runtime, String owner, ModuleInvocation invocation,
                       OriginalTransfer spec, Path managed) {
        Ticket ticket = require(owner, invocation);
        ACTIVE.get().remove(invocation.stepId());
        if (!ticket.spec().equals(spec)) throw new IllegalArgumentException("资料已变化，请重新预览");
        Path external = runtime.resolveAuthorizedPath(spec.rootId(), spec.path());
        Path source = spec.exporting() ? managed : external;
        Path target = spec.exporting() ? external : managed;
        try (var lockedParent = FileCopyTree.lockDirectory(target.getParent())) {
            if (spec.exporting()) {
                checkManaged(runtime, owner, managed);
                if (!managed.equals(runtime.resolveWorkspacePath("modules/" + owner + "/" + spec.managedSource()))) {
                    throw new IllegalArgumentException("资料原件与预览不一致");
                }
            } else {
                checkManaged(runtime, owner, managed.getParent());
            }
            if (!ticket.equals(inspect(runtime, ticket.request(), spec))) {
                throw new IllegalArgumentException("来源、目标或授权已变化，请重新预览");
            }
            byte[] data;
            try (var lock = LocalVolumeIdentity.isWindows() ? WindowsPreviewSource.lock(source) : null;
                 var input = Files.newInputStream(source, LinkOption.NOFOLLOW_LINKS)) {
                data = input.readNBytes(Math.toIntExact(ticket.size()) + 1);
                if (data.length != ticket.size() || !ticket.sourceIdentity().equals(FileCopyTree.identity(source))) {
                    throw new IllegalArgumentException("读取期间原件发生变化，请重新预览");
                }
            }
            ModuleDataService.requireContentSignature(spec.path(), data);
            if (!spec.exporting()) {
                Files.write(target, data, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE);
                return "IN:" + FileCopyTree.identity(target.getParent());
            }
            Path stage = target.resolveSibling(".orderly-origin-" + UUID.randomUUID() + ".tmp");
            Files.createFile(stage);
            try {
                Files.write(stage, data, StandardOpenOption.WRITE, LinkOption.NOFOLLOW_LINKS);
                String identity = exportIdentity(stage);
                if (!ticket.generation().equals(runtime.grantGeneration(spec.rootId()))
                        || !ticket.grant().equals(runtime.originalGrant(spec.rootId(), spec.path(), true))) {
                    throw new IllegalArgumentException("目标授权已变化");
                }
                FileCopyTree.publish(stage, target);
                return "OUT:" + identity;
            } catch (IOException | RuntimeException failure) {
                if (Files.exists(stage, LinkOption.NOFOLLOW_LINKS)) {
                    runtime.moveToTrashForRecovery(stage, invocation.planId(), "failed-" + invocation.stepId());
                }
                throw failure;
            }
        } catch (IOException | SecurityException e) {
            throw new IllegalStateException("本地原件复制失败，请检查授权、文件状态及同名冲突");
        }
    }
}
