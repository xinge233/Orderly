package com.orderly.host.moduledata;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.node.ArrayNode;
import com.fasterxml.jackson.databind.node.ObjectNode;
import com.orderly.host.api.ApiException;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.HttpStatus;
import org.springframework.stereotype.Service;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.StandardOpenOption;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

/**
 * 管理资料拖拽上传的两阶段暂存生命周期。
 *
 * <p>暂存请求只写入模块 uploads 目录，不执行模块 Action。客户端可以在上传阶段
 * 取消并由本服务把暂存文件移入项目回收站；成功执行消费 uploadPath 的 Action 后
 * 清除登记。宿主重启和定时扫描会把超过保留时间的暂存文件移入回收站。</p>
 */
@Service
public class ModuleUploadService {

    private static final int VERSION = 1;
    private static final long MAX_STATE_BYTES = 256L * 1024L;
    private static final Duration RETENTION = Duration.ofMinutes(10);
    private static final Pattern MODULE_ID = Pattern.compile("^module_[a-z0-9_]+$");
    private static final Pattern UPLOAD_PATH = Pattern.compile(
            "^uploads/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"
    );
    private static final Set<String> ROOT_FIELDS = Set.of("version", "uploads");
    private static final Set<String> ENTRY_FIELDS = Set.of("moduleId", "uploadPath", "expiresAt");

    private final ModuleDataService moduleData;
    private final ObjectMapper objectMapper;
    private final Path stateFile;
    private final Clock clock;
    private final ScheduledExecutorService scheduler;
    private final Map<String, Entry> entries = new LinkedHashMap<>();

    @Autowired
    public ModuleUploadService(
            ModuleDataService moduleData,
            ObjectMapper objectMapper,
            @Value("${orderly.data-dir:.orderly-data}") String dataDirectory
    ) {
        this(
                moduleData,
                objectMapper,
                Path.of(dataDirectory)
                        .toAbsolutePath()
                        .normalize()
                        .resolve("module-uploads.json"),
                Clock.systemUTC(),
                true
        );
    }

    ModuleUploadService(
            ModuleDataService moduleData,
            ObjectMapper objectMapper,
            Path stateFile,
            Clock clock,
            boolean schedule
    ) {
        this.moduleData = moduleData;
        this.objectMapper = objectMapper;
        this.stateFile = stateFile;
        this.clock = clock;
        this.scheduler = schedule
                ? Executors.newSingleThreadScheduledExecutor(runnable -> {
                    Thread thread = new Thread(runnable, "orderly-module-upload-expiry");
                    thread.setDaemon(true);
                    return thread;
                })
                : null;
    }

    @PostConstruct
    public synchronized void initialize() {
        readState();
        if (scheduler != null) {
            scheduler.scheduleWithFixedDelay(this::cleanupExpiredSafely, 60, 60, TimeUnit.SECONDS);
        }
    }

    @PreDestroy
    public synchronized void shutdown() {
        if (scheduler != null) {
            scheduler.shutdownNow();
        }
    }

    /** 暂存上传文件并登记十分钟内可清理的相对路径。 */
    public synchronized StagedUpload stage(
            String moduleId,
            String uploadPath,
            String contentType,
            byte[] content
    ) {
        requireModuleAndPath(moduleId, uploadPath);
        String key = key(moduleId, uploadPath);
        if (entries.containsKey(key)) {
            throw conflict("上传路径已被暂存");
        }
        ModuleDataService.ModuleDataAsset asset = moduleData.stage(
                moduleId,
                uploadPath,
                contentType,
                content
        );
        Entry entry = new Entry(moduleId, uploadPath, clock.instant().plus(RETENTION).toString());
        entries.put(key, entry);
        try {
            persist();
        } catch (RuntimeException exception) {
            entries.remove(key);
            try {
                moduleData.cleanup(moduleId, uploadPath, "module-upload-stage-failed", "cleanup");
            } catch (RuntimeException cleanupFailure) {
                exception.addSuppressed(cleanupFailure);
            }
            throw exception;
        }
        return new StagedUpload(
                asset.relativePath(),
                asset.contentType(),
                asset.size(),
                entry.expiresAt()
        );
    }

    /** 执行成功消费暂存文件后清除登记；文件应已由模块移动到最终目录。 */
    public synchronized void complete(String moduleId, String uploadPath) {
        if (Files.exists(moduleData.resolve(moduleId, uploadPath), LinkOption.NOFOLLOW_LINKS)) {
            return;
        }
        if (entries.remove(key(moduleId, uploadPath)) != null) {
            persist();
        }
    }

    /** 取消或失败时清理暂存文件，并清除对应登记。 */
    public synchronized void cleanup(
            String moduleId,
            String uploadPath,
            String planId,
            String stepId
    ) {
        requireModuleAndPath(moduleId, uploadPath);
        String key = key(moduleId, uploadPath);
        if (!entries.containsKey(key)) {
            return;
        }
        moduleData.cleanup(moduleId, uploadPath, planId, stepId);
        entries.remove(key);
        persist();
    }

    /** 清理全部过期暂存资源；清理失败项保留登记并在下轮重试。 */
    synchronized int cleanupExpired() {
        Instant now = clock.instant();
        List<Entry> expired = entries.values().stream()
                .filter(entry -> !Instant.parse(entry.expiresAt()).isAfter(now))
                .toList();
        if (expired.isEmpty()) {
            return 0;
        }
        int cleaned = 0;
        for (Entry entry : expired) {
            try {
                moduleData.cleanup(
                        entry.moduleId(),
                        entry.uploadPath(),
                        "module-upload-expired",
                        "expiry"
                );
                entries.remove(key(entry.moduleId(), entry.uploadPath()));
                cleaned += 1;
            } catch (RuntimeException ignored) {
                // 保留登记，等待下一轮过期扫描继续尝试。
            }
        }
        if (cleaned > 0) {
            persist();
        }
        return cleaned;
    }

    private void cleanupExpiredSafely() {
        try {
            cleanupExpired();
        } catch (RuntimeException ignored) {
            // 定时清理失败不能终止调度器；登记仍保留，下一轮重试。
        }
    }

    private void readState() {
        entries.clear();
        if (stateFile == null || !Files.exists(stateFile, LinkOption.NOFOLLOW_LINKS)) {
            return;
        }
        if (Files.isSymbolicLink(stateFile)
                || !Files.isRegularFile(stateFile, LinkOption.NOFOLLOW_LINKS)) {
            throw corrupted("模块暂存状态必须是普通文件");
        }
        try {
            if (Files.size(stateFile) > MAX_STATE_BYTES) {
                throw corrupted("模块暂存状态超过大小限制");
            }
            JsonNode root = objectMapper.readTree(Files.readAllBytes(stateFile));
            if (root == null || !root.isObject()) {
                throw corrupted("模块暂存状态根节点必须是对象");
            }
            rejectUnknownFields(root, ROOT_FIELDS, "根节点");
            if (!root.path("version").isInt() || root.path("version").asInt() != VERSION) {
                throw corrupted("模块暂存状态版本必须为 " + VERSION);
            }
            JsonNode uploads = root.path("uploads");
            if (!uploads.isArray()) {
                throw corrupted("uploads 必须是数组");
            }
            Map<String, Entry> loaded = new LinkedHashMap<>();
            for (JsonNode node : uploads) {
                Entry entry = parseEntry(node);
                String key = key(entry.moduleId(), entry.uploadPath());
                if (loaded.putIfAbsent(key, entry) != null) {
                    throw corrupted("模块暂存状态包含重复上传路径");
                }
            }
            entries.putAll(loaded);
        } catch (IOException exception) {
            throw corrupted("读取模块暂存状态失败：" + exception.getMessage());
        } catch (IllegalStateException exception) {
            throw exception;
        } catch (RuntimeException exception) {
            throw corrupted("解析模块暂存状态失败：" + exception.getMessage());
        }
    }

    private Entry parseEntry(JsonNode node) {
        if (node == null || !node.isObject()) {
            throw corrupted("uploads 条目必须是对象");
        }
        rejectUnknownFields(node, ENTRY_FIELDS, "uploads 条目");
        Entry entry = new Entry(
                requiredText(node, "moduleId"),
                requiredText(node, "uploadPath"),
                requiredText(node, "expiresAt")
        );
        try {
            requireModuleAndPath(entry.moduleId(), entry.uploadPath());
            Instant.parse(entry.expiresAt());
        } catch (RuntimeException exception) {
            throw corrupted("模块暂存条目字段非法");
        }
        return entry;
    }

    private void persist() {
        try {
            Files.createDirectories(stateFile.getParent());
            ObjectNode root = objectMapper.createObjectNode();
            root.put("version", VERSION);
            ArrayNode uploads = root.putArray("uploads");
            for (Entry entry : entries.values()) {
                ObjectNode node = uploads.addObject();
                node.put("moduleId", entry.moduleId());
                node.put("uploadPath", entry.uploadPath());
                node.put("expiresAt", entry.expiresAt());
            }
            Path temporary = stateFile.resolveSibling(stateFile.getFileName() + ".tmp");
            Files.writeString(
                    temporary,
                    objectMapper.writerWithDefaultPrettyPrinter().writeValueAsString(root)
                            + System.lineSeparator(),
                    StandardCharsets.UTF_8,
                    StandardOpenOption.CREATE,
                    StandardOpenOption.TRUNCATE_EXISTING,
                    StandardOpenOption.WRITE
            );
            try {
                Files.move(
                        temporary,
                        stateFile,
                        StandardCopyOption.ATOMIC_MOVE,
                        StandardCopyOption.REPLACE_EXISTING
                );
            } catch (AtomicMoveNotSupportedException exception) {
                Files.move(temporary, stateFile, StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (IOException exception) {
            throw new IllegalStateException("保存模块暂存状态失败：" + stateFile, exception);
        }
    }

    private void requireModuleAndPath(String moduleId, String uploadPath) {
        if (moduleId == null
                || !MODULE_ID.matcher(moduleId).matches()
                || moduleId.startsWith("module_system_")
                || uploadPath == null
                || !UPLOAD_PATH.matcher(uploadPath).matches()) {
            throw invalid("模块暂存路径非法");
        }
    }

    private String key(String moduleId, String uploadPath) {
        return moduleId + "\n" + uploadPath;
    }

    private String requiredText(JsonNode node, String field) {
        JsonNode value = node.path(field);
        if (!value.isTextual() || value.asText().isBlank()) {
            throw corrupted("模块暂存状态缺少文本字段：" + field);
        }
        return value.asText();
    }

    private void rejectUnknownFields(JsonNode node, Set<String> allowed, String label) {
        var names = new ArrayList<String>();
        node.fieldNames().forEachRemaining(names::add);
        for (String name : names) {
            if (!allowed.contains(name)) {
                throw corrupted(label + "包含未知字段：" + name);
            }
        }
    }

    private ApiException conflict(String message) {
        return new ApiException(HttpStatus.CONFLICT, "MODULE_UPLOAD_CONFLICT", message);
    }

    private ApiException invalid(String message) {
        return new ApiException(HttpStatus.BAD_REQUEST, "INVALID_MODULE_UPLOAD", message);
    }

    private IllegalStateException corrupted(String message) {
        return new IllegalStateException(message + "：" + stateFile);
    }

    /** 已暂存上传的安全响应；不暴露绝对路径或文件内容。 */
    public record StagedUpload(
            String uploadPath,
            String contentType,
            long sizeBytes,
            String expiresAt
    ) {
    }

    private record Entry(String moduleId, String uploadPath, String expiresAt) {
    }
}
