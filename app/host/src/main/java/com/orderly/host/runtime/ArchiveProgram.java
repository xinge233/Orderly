package com.orderly.host.runtime;

import com.orderly.host.contract.ContractCatalog;
import com.orderly.host.execution.ExecutionRecord;
import com.orderly.host.runtime.LocalRuleService.RuleConflict;
import com.orderly.kernel.ModuleInvocation;
import org.springframework.stereotype.Component;
import java.io.IOException;
import java.nio.file.*;
import java.nio.file.attribute.BasicFileAttributes;
import java.time.OffsetDateTime;
import java.util.*;
import java.util.function.Supplier;

import static com.orderly.host.runtime.LocalRuleService.*;

/** 固定单次日程 → 本规则创建的两份 Markdown。已有目标一律不接管，外部改写、回收、撤权均阻断。 */
@Component
final class ArchiveProgram implements LocalRuleProgram {
    private final ContractCatalog catalog;
    ArchiveProgram(ContractCatalog catalog) { this.catalog = catalog; }
    @Override public String kind() { return "EVENT_ARCHIVE"; }

    @SuppressWarnings("unchecked")
    private List<Map<String, Object>> read(Binding binding, String alias, Map<String, String> args) {
        var tool = binding.tool(alias);
        if (!tool.query()) throw new RuleConflict("该接口不是观测查询");
        var data = catalog.requireExecutor(tool.moduleId()).query(tool.id(), args,
                binding.runtime().bindModule(tool.moduleId()));
        if (!(data.get("items") instanceof List<?> items) || Boolean.TRUE.equals(data.get("hasMore")))
            throw new RuleConflict("查询结果不完整，未执行归档");
        return (List<Map<String, Object>>) items;
    }

    private Map<String, Object> event(Binding binding) {
        String id = binding.argument("eventId");
        var selected = read(binding, "events", Map.of()).stream()
                .filter(row -> id.equals(row.get("id")) && "SCHEDULED".equals(row.get("status")))
                .findFirst().orElseThrow(() -> new RuleConflict("原日程已取消或不可用，保留两份归档"));
        if (!binding.argument("eventTitle").equals(selected.get("title")))
            throw new RuleConflict("原日程已改名，需重新核实归档归属");
        return selected;
    }

    private static Path destination(Binding binding) {
        String path = binding.argument("path");
        if (!path.toLowerCase(Locale.ROOT).endsWith(".md")) throw new RuleConflict("归档目标必须是 Markdown 文件");
        var root = binding.runtime().originalGrant(binding.argument("rootId"), path, true);
        Path target = binding.runtime().resolveAuthorizedPath(root.id(), path);
        try {
            OriginalReview.requirePlainPath(root.rootPath(), target.getParent());
            if (!Files.isDirectory(target.getParent(), LinkOption.NOFOLLOW_LINKS)) throw new IOException();
            return target;
        } catch (IOException e) { throw new RuleConflict("目标目录不存在或无法核对"); }
    }

    static String parentKey(Path path) {
        try {
            var attr = Files.readAttributes(path, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
            return FileArrivalProgram.digest(OriginalReview.objectKey(path, attr) + ":" + attr.creationTime());
        } catch (IOException e) { throw new RuleConflict("目标目录身份不可用"); }
    }

    @Override public void validate(Binding binding) {
        destination(binding);
        var event = event(binding);
        if (!OffsetDateTime.parse(value(event, "startAt")).isEqual(OffsetDateTime.parse(binding.argument("startAt"))))
            throw new RuleConflict("日程已改期，请重新确认登记范围");
        if (read(binding, "categories", Map.of()).stream()
                .noneMatch(row -> binding.argument("category").equals(row.get("category"))))
            throw new RuleConflict("须选择已有资料分类");
    }

    @Override public Map<String, Object> enable(Binding binding, Map<String, Object> previous) {
        var renewed = new LinkedHashMap<>(previous);
        renewed.put("grant", binding.runtime().grantGeneration(binding.argument("rootId")));
        if (previous.isEmpty()) {
            validate(binding);
            renewed.put("documentId", binding.runtime().newId());
            renewed.put("parentKey", parentKey(destination(binding).getParent()));
        }
        return Map.copyOf(renewed);
    }

    private void verifyPair(Binding binding, Map<String, Object> state) {
        var target = destination(binding);
        if (!parentKey(target.getParent()).equals(state.get("parentKey")))
            throw new RuleConflict("归档目录已被替换，保留现状");
        String id = value(state, "documentId");
        Path managed = RuleTextWrite.managed(binding.runtime(), binding.tool("document").moduleId(), id);
        var docs = read(binding, "documents", Map.of("title", binding.argument("eventTitle"),
                "category", binding.argument("category"), "pageSize", "2"));
        if (!state.containsKey("fileIdentity")) {
            if (!Files.notExists(target, LinkOption.NOFOLLOW_LINKS)
                    || !Files.notExists(managed.getParent(), LinkOption.NOFOLLOW_LINKS) || !docs.isEmpty())
                throw new RuleConflict("文件或资料已存在，拒绝接管和覆盖。请更换目标或清理重名后再启用");
            return;
        }
        if (docs.size() != 1 || !id.equals(docs.getFirst().get("id"))
                || !Objects.equals(state.get("revision"), docs.getFirst().get("updatedAt")))
            throw new RuleConflict("资料已修改、回收或重名，保留双方内容并暂停");
        try {
            OriginalReview.checkManaged(binding.runtime(), binding.tool("document").moduleId(), managed);
            if (!OriginalReview.exportIdentity(target).equals(state.get("fileIdentity"))
                    || !OriginalReview.exportIdentity(managed).equals(state.get("materialIdentity")))
                throw new RuleConflict("归档内容已被改动，保留双方内容并暂停");
        } catch (IOException failure) { throw new RuleConflict("归档文件缺失或不可核对，保留双方内容并暂停"); }
    }

    @Override public Poll inspect(Binding binding, Map<String, Object> state) {
        if (!binding.runtime().grantGeneration(binding.argument("rootId")).equals(state.get("grant")))
            throw new RuleConflict("目录授权已变化，已停止观测，请重新核对范围");
        var selected = event(binding);
        String title = value(selected, "title");
        String start = value(selected, "startAt");
        String end = value(selected, "endAt");
        String category = binding.argument("category");
        String fingerprint = FileArrivalProgram.digest(start + "/" + end);
        verifyPair(binding, state);
        if (fingerprint.equals(state.get("observed"))) return Poll.idle(state);
        boolean updating = state.containsKey("fileIdentity");
        var document = binding.step("document", Map.of("title", title, "startAt", start, "endAt", end,
                "category", category));
        String text = catalog.requireExecutor(document.moduleId()).renderRuleDocument(
                new ModuleInvocation(document.moduleId(), document.actionId(), "preview", "a2", document.arguments()));
        var file = binding.step("file", Map.of("rootId", binding.argument("rootId"), "path", binding.argument("path"),
                "content", text, "overwrite", updating));
        var next = new LinkedHashMap<>(state);
        next.put("observed", fingerprint);
        String summary = (updating ? "更新本规则的两份归档，旧版进入回收站：" : "新建两份归档，拒绝同名覆盖：")
                + binding.argument("path") + " 和 " + category + " / " + title
                + "。本次正文：\n" + text;
        return new Poll(state, fingerprint, summary, List.of(file, document), next);
    }

    @Override public ExecutionRecord confirm(Binding binding, Poll poll, Supplier<ExecutionRecord> operation) {
        if (!poll.equals(inspect(binding, poll.state()))) throw new RuleConflict("日程或归档已变化");
        return operation.get();
    }

    @Override public Map<String, Object> completed(Binding binding, Poll poll, ExecutionRecord result) {
        var file = result.steps().get(0).output();
        var material = result.steps().get(1).output();
        var state = new LinkedHashMap<>(poll.next());
        state.put("fileIdentity", map(file.get("ruleArchive")).get("identity"));
        state.put("materialIdentity", map(material.get("ruleArchive")).get("identity"));
        state.put("revision", map(material.get("item")).get("updatedAt"));
        verifyPair(binding, state);
        return Map.copyOf(state);
    }
}
