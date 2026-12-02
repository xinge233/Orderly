package com.orderly.host.api;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.orderly.host.contract.OutputSchemaValidator;
import com.orderly.host.execution.AiActionService;
import com.orderly.host.execution.ExecutionRecord;
import com.orderly.host.runtime.WorkspaceRuntime;
import org.springframework.core.io.ClassPathResource;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.time.Duration;
import java.time.Instant;
import java.util.HashMap;
import java.util.Map;
import java.util.Objects;
import java.util.UUID;

/** 为当前目录新建或回收选中对象签发一次性本机操作凭证。 */
@RestController
@RequestMapping("/api/file-browser-mutations")
public class FileBrowserMutationController {
    private static final String HEADER = "X-Orderly-Action";
    private static final String ACTION = "file-browser-mutation";
    private static final Duration LIFETIME = Duration.ofMinutes(5);
    private static final int MAX_PENDING = 128;

    private final WorkspaceRuntime runtime;
    private final AiActionService actions;
    private final ObjectMapper objectMapper;
    private final JsonNode contract;
    private final Map<String, Pending> pending = new HashMap<>();

    public FileBrowserMutationController(WorkspaceRuntime runtime, AiActionService actions, ObjectMapper objectMapper)
            throws IOException {
        this.runtime = runtime;
        this.actions = actions;
        this.objectMapper = objectMapper;
        try (var input = new ClassPathResource("contracts/file-browser-mutation.schema.json").getInputStream()) {
            contract = objectMapper.readTree(input).required("oneOf");
            for (JsonNode branch : contract) {
                OutputSchemaValidator.validateDefinition(branch);
            }
        }
    }

    @PostMapping
    public synchronized Map<String, String> prepare(
            @RequestHeader(name = HEADER, defaultValue = "") String header,
            @RequestBody Map<String, Object> body
    ) {
        requireLocalAction(header);
        validate(body, 0);
        Prepare request = objectMapper.convertValue(body, Prepare.class);
        if (request.rootId().isBlank()) {
            throw invalid("请先选择文件夹或待回收对象");
        }
        String actionId = switch (request.operation()) {
            case "mkdir" -> "fs.mkdir";
            case "text" -> "fs.write";
            case "trash" -> "fs.trash";
            default -> throw invalid("不支持此文件管理器动作");
        };
        actions.requireFileBrowserTarget(request.moduleId(), actionId);
        boolean trash = "trash".equals(request.operation());
        if (trash && request.path().isBlank()) {
            throw invalid("请选择待回收的文件或文件夹");
        }
        Instant now = Instant.now();
        pending.values().removeIf(grant -> !now.isBefore(grant.expiresAt()));
        if (pending.size() >= MAX_PENDING) {
            throw new ApiException(HttpStatus.TOO_MANY_REQUESTS, "FILE_BROWSER_BUSY", "待确认操作过多");
        }
        Path anchor = runtime.fileBrowserAnchor(request.rootId(), request.path(), trash);
        requireCreationAccess(request, anchor);
        String token = UUID.randomUUID().toString();
        pending.put(token, new Pending(request, anchor, attributes(anchor), now.plus(LIFETIME)));
        return Map.of("token", token);
    }

    @PostMapping("/{token}")
    public synchronized ExecutionRecord commit(
            @RequestHeader(name = HEADER, defaultValue = "") String header,
            @PathVariable String token,
            @RequestBody Map<String, Object> body
    ) {
        requireLocalAction(header);
        validate(body, 1);
        Commit request = objectMapper.convertValue(body, Commit.class);
        Pending grant = pending.remove(token);
        if (grant == null || !Instant.now().isBefore(grant.expiresAt())) {
            throw invalid("本次授权已失效，请重新发起操作");
        }
        Prepare operation = grant.operation();
        boolean trash = "trash".equals(operation.operation());
        Path anchor = runtime.fileBrowserAnchor(operation.rootId(), operation.path(), trash);
        BasicFileAttributes current = attributes(anchor);
        if (!anchor.equals(grant.anchor()) || !sameObject(grant.attributes(), current, trash)) {
            throw invalid("操作目标已变化，请重新选择");
        }
        if (trash) {
            return runtime.withConfirmedFileTarget(anchor, grant.attributes(), true,
                    () -> actions.executeFileBrowserAction(operation.moduleId(), "fs.trash",
                            Map.of("rootId", operation.rootId(), "path", operation.path())));
        }
        requireCreationAccess(operation, anchor);
        boolean folder = "mkdir".equals(operation.operation());
        String path = runtime.fileBrowserChildPath(operation.rootId(), operation.path(),
                Objects.requireNonNullElse(request.name(), ""), folder);
        return runtime.withConfirmedFileTarget(anchor, grant.attributes(), false, () -> folder
                ? actions.executeFileBrowserAction(operation.moduleId(), "fs.mkdir", Map.of("rootId", operation.rootId(), "path", path))
                : actions.executeFileBrowserAction(operation.moduleId(), "fs.write",
                        Map.of("rootId", operation.rootId(), "path", path, "content", "", "overwrite", false)));
    }

    private void requireCreationAccess(Prepare request, Path anchor) {
        if (!"trash".equals(request.operation())) {
            runtime.requireFileBrowserCreationAccess(anchor, "mkdir".equals(request.operation()));
        }
    }

    private static boolean sameObject(BasicFileAttributes before, BasicFileAttributes after, boolean trash) {
        return Objects.equals(before.fileKey(), after.fileKey())
                && before.creationTime().equals(after.creationTime())
                && before.isDirectory() == after.isDirectory()
                && (!trash || (before.size() == after.size()
                        && before.lastModifiedTime().equals(after.lastModifiedTime())));
    }

    private static BasicFileAttributes attributes(Path path) {
        try {
            return Files.readAttributes(path, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
        } catch (IOException exception) {
            throw invalid("操作目标已无法访问，请刷新目录");
        }
    }

    private void validate(Map<String, Object> request, int branch) {
        try {
            OutputSchemaValidator.validateOutput(contract.required(branch), request, objectMapper, ACTION);
        } catch (IllegalStateException exception) {
            throw invalid("文件变更请求无效或尚未确认");
        }
    }

    private static void requireLocalAction(String header) {
        if (!ACTION.equals(header)) {
            throw invalid("文件变更需要本机用户发起");
        }
    }

    private static ApiException invalid(String message) {
        return new ApiException(HttpStatus.BAD_REQUEST, "INVALID_FILE_BROWSER_MUTATION", message);
    }

    public record Prepare(String moduleId, String rootId, String path, String operation) {}
    public record Commit(boolean confirmed, String name) {}
    private record Pending(Prepare operation, Path anchor, BasicFileAttributes attributes, Instant expiresAt) {}
}
