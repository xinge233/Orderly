package com.orderly.module.materials;

import com.orderly.kernel.FileEntry;
import com.orderly.kernel.ModuleInvocation;
import com.orderly.kernel.ModuleResult;
import com.orderly.kernel.ModuleRuntime;
import com.orderly.kernel.OrderlyModule;
import com.orderly.kernel.OriginalTransfer;
import com.orderly.kernel.TrashEntry;

import java.nio.file.Path;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;
import java.util.regex.Pattern;

/**
 * 本地资料管理模块（{@code module_materials}）。
 *
 * <p>模块保存资料元数据与导入文件的一一对应关系。文件只存放在应用自管工作区
 * {@code modules/module_materials/} 内；删除和失败补偿只通过宿主回收站与快照完成。
 * 授权、确认、审计、执行顺序和反向回滚仍由宿主担保。</p>
 */
public final class MaterialsModule implements OrderlyModule {

    public static final String MODULE_ID = "module_materials";
    static final String ITEMS = "module_materials_items";
    static final String RELATIONS = "module_materials_relations";

    private static final String MODULE_ROOT = "modules/" + MODULE_ID;
    private static final Pattern SAFE_ID = Pattern.compile("[A-Za-z0-9][A-Za-z0-9_-]{0,63}");
    private static final Pattern SAFE_UPLOAD = Pattern.compile(
            "uploads/[A-Za-z0-9][A-Za-z0-9._-]{0,127}"
    );
    private static final Set<String> FORMATS = Set.of(
            "pdf", "docx", "xlsx", "pptx",
            "txt", "md", "csv", "json",
            "png", "jpg", "jpeg", "webp", "mp4", "webm"
    );
    private static final int MAX_TITLE = 200;
    private static final int MAX_CATEGORY = 80;
    private static final int MAX_FILE_NAME = 255;
    private static final int MAX_DESCRIPTION = 2_000;
    private static final int MAX_TAGS = 12;
    private static final int MAX_TAG_LENGTH = 40;
    private static final int MAX_RELATION_NOTE = 400;
    private static final int MAX_RELATION_LABEL = 80;
    private static final Set<String> UNDIRECTED_RELATION_TYPES = Set.of(
            "related",
            "same_topic"
    );
    private static final Set<String> DIRECTED_RELATION_TYPES = Set.of(
            "references",
            "depends_on",
            "supports",
            "derived_from"
    );

    @Override
    public String moduleId() {
        return MODULE_ID;
    }

    /**
     * 建立空的资料集合。只在集合文件尚不存在时写入，重复启动不会覆盖已有资料，
     * 也不会注入伪资料。
     */
    @Override
    public void initialize(ModuleRuntime runtime) {
        if (!runtime.hasItems(ITEMS)) {
            runtime.writeItems(ITEMS, List.of());
        }
        if (!runtime.hasItems(RELATIONS)) {
            runtime.writeItems(RELATIONS, List.of());
        }
    }

    /**
     * 执行只读资料查询。查询只返回元数据，不读取文件正文，也不产生集合或文件副作用。
     */
    @Override
    public Map<String, Object> query(
            String queryId,
            Map<String, String> parameters,
            ModuleRuntime runtime
    ) {
        List<Map<String, Object>> items = runtime.readItems(ITEMS);
        return switch (queryId) {
            case "materials.fulltext" -> runtime.searchLocalText(parameters.get("category"),
                    parameters.get("format"), parameters.get("keyword"));
            case "materials.list" -> result("ACTIVE", items);
            case "materials.search" -> MaterialSearch.search(items, parameters);
            case "materials.relations" -> relationResult(runtime.readItems(RELATIONS));
            case "materials.categories" -> {
                var categories = items.stream()
                        .filter(item -> "ACTIVE".equals(text(item.get("status"))))
                        .map(item -> text(item.get("category")).strip())
                        .filter(category -> !category.isEmpty())
                        .distinct()
                        .sorted()
                        .map(category -> Map.of("category", category))
                        .toList();
                yield Map.of("items", categories, "count", categories.size());
            }
            case "materials.trash.list" -> result("TRASHED", items);
            default -> throw new IllegalArgumentException("资料模块未提供查询：" + queryId);
        };
    }

    /**
     * 为任意资料写入动作保存完整集合快照。文件状态由对应动作的逆操作单独处理。
     */
    @Override
    public Map<String, Object> prepareSnapshot(
            ModuleInvocation invocation,
            ModuleRuntime runtime
    ) {
        if ("materials.createCalendarMarkdown".equals(invocation.actionId()) && runtime.ruleArchive(invocation).isPresent())
            return Map.of("targeted", true);
        if ("materials.importFile".equals(invocation.actionId()) || "materials.exportOriginal".equals(invocation.actionId())) {
            runtime.requireOriginalReview(invocation);
            return Map.of("createsOnly", true);
        }
        return Map.of(
                "items", copy(runtime.readItems(ITEMS)),
                "relations", copy(runtime.readItems(RELATIONS))
        );
    }

    @Override
    public String localTextQuery() { return "materials.fulltext"; }

    @Override
    public List<com.orderly.kernel.ResourceReference> localTextDocuments(
            String category, String format, ModuleRuntime runtime) {
        if (!List.of("MD", "TXT", "PDF").contains(format)) return List.of();
        return runtime.readItems(ITEMS).stream()
                .filter(row -> "ACTIVE".equals(row.get("status")) && category.equals(row.get("category"))
                        && format.equals(row.get("format")))
                .filter(row -> ("files/" + row.get("id") + "/file." + format.toLowerCase(Locale.ROOT))
                        .equals(row.get("storagePath")))
                .map(row -> new com.orderly.kernel.ResourceReference(text(row.get("id")), text(row.get("title")),
                        text(row.get("updatedAt")))).toList();
    }

    @Override
    public java.util.Optional<com.orderly.kernel.ResourceReference> describeReference(
            String query, String id, ModuleRuntime runtime) {
        if (!"materials.search".equals(query)) return java.util.Optional.empty();
        return runtime.readItems(ITEMS).stream().filter(row -> id.equals(row.get("id")) && "ACTIVE".equals(row.get("status")))
                .findFirst().map(row -> new com.orderly.kernel.ResourceReference(id,
                        text(row.get("title")), text(row.get("updatedAt"))));
    }

    @Override
    public synchronized OriginalTransfer reviewOriginal(ModuleInvocation invocation, ModuleRuntime runtime) {
        if ("materials.exportOriginal".equals(invocation.actionId())) {
            requireModule(invocation);
            String id = safeId(required(invocation, "id"));
            var items = runtime.readItems(ITEMS);
            requireActiveItem(items, id);
            var item = items.get(findById(items, id));
            String path = required(invocation, "path");
            String format = text(item.get("format")).toLowerCase(Locale.ROOT);
            String storage = "files/" + id + "/file." + format;
            if (!FORMATS.contains(format) || !storage.equals(item.get("storagePath"))) {
                throw new IllegalArgumentException("资料原件路径或格式异常，无法导出");
            }
            String targetName = path.substring(path.lastIndexOf('/') + 1);
            if (!targetName.equals(safeFileName(targetName)) || !extension(targetName).equals(format)) {
                throw new IllegalArgumentException("导出必须保留原件格式，请使用 ." + format + " 扩展名");
            }
            return new OriginalTransfer(OriginalTransfer.Direction.EXPORT, required(invocation, "rootId"), path,
                    storage, text(item.get("updatedAt")), text(item.get("title")) + " · " + text(item.get("fileName")),
                    "module_fs", "fs.write");
        }
        if (!"materials.importFile".equals(invocation.actionId())) return null;
        requireModule(invocation);
        String path = required(invocation, "path");
        String name = safeFileName(path.substring(path.lastIndexOf('/') + 1));
        if (!FORMATS.contains(extension(name))) throw new IllegalArgumentException("资料库不支持该文件格式");
        String title = singleLine(required(invocation, "title"), "资料标题", MAX_TITLE);
        String category = singleLine(required(invocation, "category"), "资料分类", MAX_CATEGORY);
        boolean conflict = runtime.readItems(ITEMS).stream().anyMatch(row -> "ACTIVE".equals(row.get("status"))
                && category.equalsIgnoreCase(text(row.get("category"))) && title.equalsIgnoreCase(text(row.get("title"))));
        if (conflict) throw new IllegalArgumentException("该分类已有同名资料，请换一个标题后重新预览");
        return new OriginalTransfer(OriginalTransfer.Direction.IMPORT, required(invocation, "rootId"), path,
                "", "", category + " / " + title, "module_fs", "fs.search");
    }

    private ModuleResult importFile(ModuleInvocation invocation, ModuleRuntime runtime) {
        OriginalTransfer spec = reviewOriginal(invocation, runtime);
        String name = safeFileName(spec.path().substring(spec.path().lastIndexOf('/') + 1));
        var identity = new java.util.concurrent.atomic.AtomicReference<String>();
        var result = storeMaterial(invocation, runtime, required(invocation, "title"), name, extension(name),
                required(invocation, "category"), "", List.of(), "",
                target -> identity.set(runtime.copyReviewedOriginal(invocation, spec, target)), "原件已导入：");
        var row = nestedMap(result.output(), "item");
        // 只在宿主逐字节复制和资料登记都完成后说明结果。显示登记的文件名，不用可改名的标题或源路径。
        String receipt = "已将《" + row.get("fileName") + "》复制导入「" + row.get("category") + "」，原件已保留。";
        return new ModuleResult(receipt, Map.of(
                "id", row.get("id"), "title", row.get("title"), "category", row.get("category"),
                "fileName", row.get("fileName"), "sizeBytes", row.get("sizeBytes"), "updatedAt", row.get("updatedAt"),
                "originalIdentity", identity.get()));
    }

    private ModuleResult undoImportedFile(ModuleInvocation invocation, Map<String, Object> output, ModuleRuntime runtime) {
        String id = safeId(text(output.get("id")));
        var directory = itemDirectory(runtime, id);
        var items = new ArrayList<>(runtime.readItems(ITEMS));
        int index = findById(items, id);
        if (index < 0 && !runtime.exists(directory)) return ModuleResult.completed("本次副本已不存在");
        if (index < 0 || !"ACTIVE".equals(items.get(index).get("status"))
                || !output.get("updatedAt").equals(items.get(index).get("updatedAt"))
                || runtime.readItems(RELATIONS).stream().anyMatch(row ->
                    id.equals(row.get("sourceItemId")) || id.equals(row.get("targetItemId")))) {
            throw new IllegalStateException("资料已修改、回收或有关联，保留当前资料");
        }
        var trash = runtime.rollbackOriginal(invocation, directory)
                .orElseThrow(() -> new IllegalStateException("本次原件副本已变化，拒绝移除登记"));
        items.remove(index);
        try {
            runtime.writeItems(ITEMS, items);
        } catch (RuntimeException failure) {
            try {
                runtime.restoreFromTrash(trash.id());
            } catch (RuntimeException restoreFailure) {
                failure.addSuppressed(restoreFailure);
                throw new IllegalStateException("登记回退失败，副本保留在回收站，请核对资料", failure);
            }
            throw failure;
        }
        return ModuleResult.completed("仅撤销了本次导入，来源文件未修改");
    }

    /**
     * 按契约执行单个资料动作。宿主必须在调用前完成模块启用、参数、风险和确认校验。
     */
    @Override
    public synchronized ModuleResult execute(ModuleInvocation invocation, ModuleRuntime runtime) {
        requireModule(invocation);
        return switch (invocation.actionId()) {
            case "materials.exportOriginal" -> {
                var spec = reviewOriginal(invocation, runtime);
                String proof = runtime.copyReviewedOriginal(invocation, spec, resolve(runtime, spec.managedSource()));
                yield new ModuleResult("原件已导出：" + spec.path(), Map.of(
                        "id", required(invocation, "id"), "path", spec.path(), "originalIdentity", proof));
            }
            case "materials.importFile" -> importFile(invocation, runtime);
            case "materials.import" -> importMaterial(invocation, runtime);
            case "materials.createCalendarMarkdown" -> createCalendarMarkdown(invocation, runtime);
            case "materials.update" -> updateMaterial(invocation, runtime);
            case "materials.open" -> openMaterial(invocation, runtime, false);
            case "materials.openWith" -> openMaterial(invocation, runtime, true);
            case "materials.trash" -> trashMaterial(invocation, runtime);
            case "materials.restore" -> restoreMaterial(invocation, runtime);
            case "materials.relation.create" -> createRelation(invocation, runtime);
            case "materials.relation.update" -> updateRelation(invocation, runtime);
            case "materials.relation.archive" -> archiveRelation(invocation, runtime);
            case "materials.relation.restore" -> restoreRelation(invocation, runtime);
            default -> throw new IllegalArgumentException("未知资料动作：" + invocation.actionId());
        };
    }

    /**
     * 根据正向动作执行幂等逆操作。导入回滚会回收已创建目录；删除回滚会恢复回收站对象；
     * 恢复回滚会再次把对象移入回收站。资料关系回滚只恢复对应记录。
     */
    @Override
    public synchronized ModuleResult rollback(
            ModuleInvocation invocation,
            Map<String, Object> snapshot,
            Map<String, Object> executionOutput,
            ModuleRuntime runtime
    ) {
        requireModule(invocation);
        return switch (invocation.actionId()) {
            case "materials.update" -> rollbackUpdate(invocation, executionOutput, runtime);
            case "materials.exportOriginal" -> {
                runtime.rollbackOriginal(invocation, null);
                yield ModuleResult.completed("已撤销本次原件导出，资料库原件未修改");
            }
            case "materials.importFile" -> undoImportedFile(invocation, executionOutput, runtime);
            case "materials.import" -> rollbackImport(
                    invocation,
                    executionOutput,
                    castItems(snapshot.get("items")),
                    runtime
            );
            case "materials.createCalendarMarkdown" -> executionOutput.containsKey("ruleArchive")
                    ? rollbackRuleDocument(invocation, executionOutput, runtime)
                    : rollbackCreatedMarkdown(invocation, executionOutput, runtime);
            case "materials.trash" -> rollbackTrash(
                    executionOutput,
                    castItems(snapshot.get("items")),
                    runtime
            );
            case "materials.restore" -> rollbackRestore(
                    invocation,
                    executionOutput,
                    runtime
            );
            case "materials.relation.create", "materials.relation.update",
                    "materials.relation.archive", "materials.relation.restore" ->
                    rollbackRelation(invocation, snapshot, executionOutput, runtime);
            default -> {
                runtime.writeItems(ITEMS, castItems(snapshot.get("items")));
                runtime.writeItems(RELATIONS, castItems(snapshot.get("relations")));
                yield ModuleResult.completed("已恢复资料变更前的元数据");
            }
        };
    }

    /** 导入一个已由宿主暂存的文件并创建资料记录。 */
    private ModuleResult importMaterial(ModuleInvocation invocation, ModuleRuntime runtime) {
        String uploadPath = required(invocation, "uploadPath");
        if (!SAFE_UPLOAD.matcher(uploadPath).matches()) {
            throw new IllegalArgumentException("上传路径非法");
        }
        String format = extension(uploadPath);
        if (!FORMATS.contains(format)) {
            throw new IllegalArgumentException("不支持的资料格式：" + format);
        }
        String title = bounded(required(invocation, "title"), "资料标题", MAX_TITLE);
        String fileName = safeFileName(required(invocation, "fileName"));
        String category = bounded(optional(invocation, "category"), "分类", MAX_CATEGORY);
        String description = bounded(
                optional(invocation, "description"),
                "资料说明",
                MAX_DESCRIPTION
        );
        List<String> tags = parseTags(optional(invocation, "tags"));
        String contentType = optional(invocation, "contentType");
        if (contentType.length() > 128) {
            throw new IllegalArgumentException("内容类型过长");
        }

        var source = resolve(runtime, uploadPath);
        if (!runtime.exists(source)) {
            throw new IllegalArgumentException("上传文件不存在或已被清理");
        }
        return storeMaterial(
                invocation, runtime, title, fileName, format, category, description, tags, contentType,
                target -> runtime.move(source, target), "已导入资料："
        );
    }

    @Override
    public String renderRuleDocument(ModuleInvocation invocation) {
        requireModule(invocation);
        if (!"materials.createCalendarMarkdown".equals(invocation.actionId())) throw new IllegalArgumentException("非归档动作");
        String title = singleLine(required(invocation, "title"), "日程标题", MAX_TITLE);
        String category = singleLine(required(invocation, "category"), "分类", MAX_CATEGORY);
        OffsetDateTime start = OffsetDateTime.parse(required(invocation, "startAt"));
        OffsetDateTime end = OffsetDateTime.parse(required(invocation, "endAt"));
        if (end.isBefore(start)) {
            throw new IllegalArgumentException("日程结束时间不能早于开始时间");
        }
        return "# " + markdownText(title) + "\n\n"
                + "- 开始：" + start + "\n"
                + "- 结束：" + end + "\n"
                + "- 分类：" + markdownText(category) + "\n";
    }

    /** 使用已确认的结构化日程字段生成模块自有 Markdown 文件。 */
    private ModuleResult createCalendarMarkdown(ModuleInvocation invocation, ModuleRuntime runtime) {
        String content = renderRuleDocument(invocation);
        String title = required(invocation, "title");
        String category = required(invocation, "category");
        OffsetDateTime start = OffsetDateTime.parse(required(invocation, "startAt"));
        var archive = runtime.ruleArchive(invocation);
        if (archive.isPresent()) return syncRuleDocument(invocation, runtime, archive.get(), content);
        return storeMaterial(
                invocation, runtime, title, "日程-" + start.toLocalDate() + ".md",
                "md", category, "", List.of(), "text/markdown",
                target -> runtime.createTextFile(target, content), "已创建日程资料："
        );
    }

    /** 只有经宿主绑定的规则确认步骤可复用历史资料 ID。普通创建不能指定或接管它。 */
    private ModuleResult syncRuleDocument(ModuleInvocation call, ModuleRuntime runtime,
            com.orderly.kernel.RuleArchive archive, String content) {
        if (!content.equals(archive.text())) throw new IllegalArgumentException("文档内容与计划不一致");
        String id = safeId(archive.documentId());
        String title = required(call, "title");
        String category = required(call, "category");
        String location = "files/" + id + "/file.md";
        var rows = new ArrayList<>(runtime.readItems(ITEMS));
        int index = findById(rows, id);
        boolean conflict = rows.stream().anyMatch(row -> "ACTIVE".equals(row.get("status"))
                && !id.equals(row.get("id")) && title.equalsIgnoreCase(text(row.get("title")))
                && category.equalsIgnoreCase(text(row.get("category"))));
        if (conflict || archive.creating() != (index < 0)) throw new IllegalStateException("重名资料或归档归属已变化");
        Map<String, Object> before = index < 0 ? Map.of() : rows.get(index);
        if (!archive.creating() && (!archive.expectedRevision().equals(before.get("updatedAt"))
                || !location.equals(before.get("storagePath")) || !"ACTIVE".equals(before.get("status"))
                || !title.equals(before.get("title")) || !category.equals(before.get("category"))))
            throw new IllegalStateException("归档资料已被改动，保留现状");
        var row = new LinkedHashMap<String, Object>(before);
        String now = Instant.now().toString();
        if (archive.creating()) {
            row.put("id", id);
            row.put("title", title);
            row.put("description", "");
            row.put("category", category);
            row.put("tags", List.of());
            row.put("format", "MD");
            row.put("contentType", "text/markdown");
            row.put("storagePath", location);
            row.put("status", "ACTIVE");
            row.put("createdAt", now);
        }
        row.put("updatedAt", now);
        row.put("fileName", "日程-" + OffsetDateTime.parse(required(call, "startAt")).toLocalDate() + ".md");
        row.put("sizeBytes", content.getBytes(java.nio.charset.StandardCharsets.UTF_8).length);
        if (index < 0) rows.add(Map.copyOf(row)); else rows.set(index, Map.copyOf(row));
        var proof = runtime.publishRuleArchive(call, () -> runtime.writeItems(ITEMS, rows));
        return new ModuleResult("已同步日程归档资料：" + title,
                Map.of("item", Map.copyOf(row), "previousItem", before, "ruleArchive", proof));
    }

    private ModuleResult rollbackRuleDocument(ModuleInvocation call, Map<String, Object> output, ModuleRuntime runtime) {
        var current = nestedMap(output, "item");
        var before = nestedMap(output, "previousItem");
        String id = safeId(text(current.get("id")));
        var original = runtime.readItems(ITEMS);
        var rows = new ArrayList<>(original);
        int index = findById(rows, id);
        if (index < 0 || !rows.get(index).equals(current)) throw new IllegalStateException("资料已编辑，拒绝回退");
        if (before.isEmpty()) {
            if (runtime.readItems(RELATIONS).stream().anyMatch(row ->
                    id.equals(row.get("sourceItemId")) || id.equals(row.get("targetItemId"))))
                throw new IllegalStateException("资料已有关系，保留当前资料");
            rows.remove(index);
        } else rows.set(index, before);
        runtime.writeItems(ITEMS, rows);
        try {
            runtime.undoRuleArchive(call);
        } catch (RuntimeException failure) {
            try { runtime.writeItems(ITEMS, original); }
            catch (RuntimeException recovery) {
                failure.addSuppressed(recovery);
                throw new IllegalStateException("归档回退失败，请核对资料登记和文档版本", failure);
            }
            throw failure;
        }
        return ModuleResult.completed("已回退本次归档资料");
    }

    /** 文件与资料记录由同一动作创建，失败时只回收本次创建的目录。 */
    private ModuleResult storeMaterial(
            ModuleInvocation invocation,
            ModuleRuntime runtime,
            String title,
            String fileName,
            String format,
            String category,
            String description,
            List<String> tags,
            String contentType,
            Consumer<Path> writeFile,
            String successPrefix
    ) {
        String id = safeId(runtime.newId());
        var directory = itemDirectory(runtime, id);
        String storedName = "file." + format;
        var target = directory.resolve(storedName);

        runtime.createDirectory(directory);
        try {
            writeFile.accept(target);
            long size = sizeOf(runtime, directory, storedName);
            Instant now = Instant.now();
            Map<String, Object> item = new LinkedHashMap<>();
            item.put("id", id);
            item.put("title", title);
            item.put("description", description);
            item.put("category", category);
            item.put("tags", tags);
            item.put("fileName", fileName);
            item.put("format", format.toUpperCase(Locale.ROOT));
            item.put("sizeBytes", size);
            item.put("contentType", contentType.isBlank()
                    ? defaultContentType(format)
                    : contentType);
            item.put("storagePath", "files/" + id + "/" + storedName);
            item.put("status", "ACTIVE");
            item.put("createdAt", now.toString());
            item.put("updatedAt", now.toString());
            Map<String, Object> immutable = Map.copyOf(item);

            List<Map<String, Object>> items = new ArrayList<>(runtime.readItems(ITEMS));
            items.add(immutable);
            runtime.writeItems(ITEMS, items);
            return new ModuleResult(successPrefix + title, Map.of("item", immutable));
        } catch (RuntimeException exception) {
            if (runtime.exists(directory)) {
                try {
                    runtime.moveToTrash(directory, invocation.planId(), invocation.stepId());
                } catch (RuntimeException cleanupFailure) {
                    exception.addSuppressed(cleanupFailure);
                    throw new IllegalStateException(
                            exception.getMessage() + "；资料目录回收失败，可能残留未登记文件", exception
                    );
                }
            }
            throw exception;
        }
    }

    /** 只回退本条，不能用历史整库快照复活已撤销的导入，或覆盖后续编辑。 */
    private ModuleResult rollbackUpdate(ModuleInvocation invocation, Map<String, Object> output, ModuleRuntime runtime) {
        String id = safeId(required(invocation, "id"));
        var before = nestedMap(output, "before");
        var after = nestedMap(output, "after");
        var items = new ArrayList<>(runtime.readItems(ITEMS));
        int index = findById(items, id);
        if (index < 0 || !id.equals(before.get("id")) || !id.equals(after.get("id"))) {
            throw new IllegalStateException("目标已移除或记录不一致，拒绝覆盖资料");
        }
        var current = items.get(index);
        if (before.equals(current)) return ModuleResult.completed("资料编辑已撤销");
        if (!after.equals(current)) throw new IllegalStateException("资料已变化，保留当前编辑");
        items.set(index, before);
        runtime.writeItems(ITEMS, items);
        return ModuleResult.completed("已撤销本条资料编辑");
    }

    /** 修改资料展示信息，不改变文件内容或存储位置。 */
    private ModuleResult updateMaterial(ModuleInvocation invocation, ModuleRuntime runtime) {
        String id = safeId(required(invocation, "id"));
        List<Map<String, Object>> items = new ArrayList<>(runtime.readItems(ITEMS));
        int index = findById(items, id);
        if (index < 0) {
            throw new IllegalArgumentException("未找到资料：" + id);
        }
        Map<String, Object> before = new LinkedHashMap<>(items.get(index));
        if (!"ACTIVE".equals(text(before.get("status")))) {
            throw new IllegalArgumentException("只能编辑资料库中的有效资料");
        }
        Map<String, Object> after = new LinkedHashMap<>(before);
        boolean changed = false;
        if (invocation.arguments().containsKey("title")) {
            after.put("title", bounded(
                    required(invocation, "title"),
                    "资料标题",
                    MAX_TITLE
            ));
            changed = true;
        }
        if (invocation.arguments().containsKey("category")) {
            after.put("category", bounded(
                    optional(invocation, "category"),
                    "分类",
                    MAX_CATEGORY
            ));
            changed = true;
        }
        if (invocation.arguments().containsKey("tags")) {
            after.put("tags", parseTags(optional(invocation, "tags")));
            changed = true;
        }
        if (invocation.arguments().containsKey("description")) {
            after.put("description", bounded(
                    optional(invocation, "description"),
                    "资料说明",
                    MAX_DESCRIPTION
            ));
            changed = true;
        }
        if (!changed) {
            throw new IllegalArgumentException("至少提供一个需要修改的资料字段");
        }
        after.put("updatedAt", Instant.now().toString());
        Map<String, Object> immutableAfter = Map.copyOf(after);
        items.set(index, immutableAfter);
        runtime.writeItems(ITEMS, items);
        return new ModuleResult(
                "已更新资料：" + text(immutableAfter.get("title")),
                Map.of("before", Map.copyOf(before), "after", immutableAfter)
        );
    }

    /** 使用系统默认应用或“打开方式”选择器打开当前有效资料。 */
    private ModuleResult openMaterial(
            ModuleInvocation invocation,
            ModuleRuntime runtime,
            boolean chooseApplication
    ) {
        String id = safeId(required(invocation, "id"));
        List<Map<String, Object>> items = runtime.readItems(ITEMS);
        int index = findById(items, id);
        if (index < 0) {
            throw new IllegalArgumentException("未找到资料：" + id);
        }
        Map<String, Object> item = items.get(index);
        if (!"ACTIVE".equals(text(item.get("status")))) {
            throw new IllegalArgumentException("只能打开资料库中的有效资料");
        }
        String storagePath = text(item.get("storagePath"));
        if (!Pattern.matches(
                "files/" + Pattern.quote(id) + "/file\\.[a-z0-9]{1,8}",
                storagePath
        )) {
            throw new IllegalStateException("资料存储路径非法");
        }
        var file = resolve(runtime, storagePath);
        if (chooseApplication) {
            runtime.openFileWithDialog(file);
        } else {
            runtime.openFile(file);
        }
        return new ModuleResult(
                chooseApplication ? "已请求选择打开方式" : "已请求使用默认应用打开",
                Map.of("opened", true)
        );
    }

    /** 把资料目录整体移入项目回收站，并保留恢复所需元数据。 */
    private ModuleResult trashMaterial(ModuleInvocation invocation, ModuleRuntime runtime) {
        String id = safeId(required(invocation, "id"));
        List<Map<String, Object>> items = new ArrayList<>(runtime.readItems(ITEMS));
        int index = findById(items, id);
        if (index < 0) {
            throw new IllegalArgumentException("未找到资料：" + id);
        }
        Map<String, Object> before = new LinkedHashMap<>(items.get(index));
        if (!"ACTIVE".equals(text(before.get("status")))) {
            throw new IllegalArgumentException("资料已经在回收站中");
        }
        var directory = itemDirectory(runtime, id);
        if (!runtime.exists(directory)) {
            throw new IllegalStateException("资料文件目录不存在，无法安全移入回收站");
        }

        TrashEntry trash = runtime.moveToTrash(
                directory,
                invocation.planId(),
                invocation.stepId()
        );
        Instant now = Instant.now();
        Map<String, Object> after = new LinkedHashMap<>(before);
        after.put("status", "TRASHED");
        after.put("trashId", trash.id());
        after.put("deletedAt", now.toString());
        after.put("updatedAt", now.toString());
        Map<String, Object> immutableAfter = Map.copyOf(after);
        items.set(index, immutableAfter);
        try {
            runtime.writeItems(ITEMS, items);
        } catch (RuntimeException exception) {
            try {
                runtime.restoreFromTrash(trash.id());
            } catch (RuntimeException restoreFailure) {
                exception.addSuppressed(restoreFailure);
            }
            throw exception;
        }
        return new ModuleResult(
                "已将资料移入回收站：" + text(before.get("title")),
                Map.of("item", immutableAfter, "trashEntry", trash.asMap())
        );
    }

    /** 从项目回收站恢复资料目录，并把元数据重新标记为有效。 */
    private ModuleResult restoreMaterial(ModuleInvocation invocation, ModuleRuntime runtime) {
        String id = safeId(required(invocation, "id"));
        List<Map<String, Object>> items = new ArrayList<>(runtime.readItems(ITEMS));
        int index = findById(items, id);
        if (index < 0) {
            throw new IllegalArgumentException("未找到资料：" + id);
        }
        Map<String, Object> before = new LinkedHashMap<>(items.get(index));
        if (!"TRASHED".equals(text(before.get("status")))) {
            throw new IllegalArgumentException("资料不在回收站中");
        }
        String trashId = text(before.get("trashId"));
        if (!SAFE_ID.matcher(trashId).matches()) {
            throw new IllegalStateException("资料缺少有效回收站条目");
        }
        var directory = itemDirectory(runtime, id);
        if (!runtime.exists(directory)) {
            runtime.restoreFromTrash(trashId);
        }

        Map<String, Object> after = new LinkedHashMap<>(before);
        after.put("status", "ACTIVE");
        after.remove("trashId");
        after.remove("deletedAt");
        after.put("updatedAt", Instant.now().toString());
        Map<String, Object> immutableAfter = Map.copyOf(after);
        items.set(index, immutableAfter);
        try {
            runtime.writeItems(ITEMS, items);
        } catch (RuntimeException exception) {
            compensateFailedRestore(
                    invocation,
                    items,
                    index,
                    directory,
                    runtime,
                    exception
            );
            throw exception;
        }
        return new ModuleResult(
                "已从回收站恢复资料：" + text(after.get("title")),
                Map.of("item", immutableAfter)
        );
    }

    /** 新增一条只描述资料关系的持久化元数据，不修改任何资料文件。 */
    private ModuleResult createRelation(ModuleInvocation invocation, ModuleRuntime runtime) {
        String sourceId = safeId(required(invocation, "sourceId"));
        String targetId = safeId(required(invocation, "targetId"));
        if (sourceId.equals(targetId)) {
            throw new IllegalArgumentException("资料不能与自身建立关系");
        }
        List<Map<String, Object>> items = runtime.readItems(ITEMS);
        requireActiveItem(items, sourceId);
        requireActiveItem(items, targetId);
        String relationType = relationType(required(invocation, "relationType"));
        String note = bounded(optional(invocation, "note"), "关系说明", MAX_RELATION_NOTE);
        List<Map<String, Object>> relations = new ArrayList<>(runtime.readItems(RELATIONS));
        requireUniqueRelation(relations, -1, sourceId, targetId, relationType);

        Instant now = Instant.now();
        Map<String, Object> relation = new LinkedHashMap<>();
        relation.put("id", safeId(runtime.newId()));
        relation.put("sourceItemId", sourceId);
        relation.put("targetItemId", targetId);
        relation.put("relationType", relationType);
        relation.put("directed", DIRECTED_RELATION_TYPES.contains(relationType));
        relation.put("label", relationLabel(relationType));
        relation.put("note", note);
        relation.put("status", "ACTIVE");
        relation.put("createdAt", now.toString());
        relation.put("updatedAt", now.toString());
        Map<String, Object> immutable = immutableItem(relation);
        relations.add(immutable);
        runtime.writeItems(RELATIONS, relations);
        return new ModuleResult("已新增资料关系", Map.of("item", immutable));
    }

    /** 在同一次可回滚写入中更新有效关系。 */
    private ModuleResult updateRelation(ModuleInvocation invocation, ModuleRuntime runtime) {
        String id = safeId(required(invocation, "id"));
        List<Map<String, Object>> relations = new ArrayList<>(runtime.readItems(RELATIONS));
        int index = findById(relations, id);
        if (index < 0) {
            throw new IllegalArgumentException("未找到资料关系：" + id);
        }
        Map<String, Object> before = new LinkedHashMap<>(relations.get(index));
        if (!"ACTIVE".equals(text(before.get("status")))) {
            throw new IllegalArgumentException("只能修改有效资料关系");
        }
        Map<String, Object> arguments = invocation.arguments();
        if (List.of("relationType", "note", "sourceId", "targetId", "label")
                .stream().noneMatch(arguments::containsKey)) {
            throw new IllegalArgumentException("至少提供一个需要修改的关系字段");
        }
        Map<String, Object> after = new LinkedHashMap<>(before);
        boolean endpointsChanged = arguments.containsKey("sourceId") || arguments.containsKey("targetId");
        String sourceId = arguments.containsKey("sourceId")
                ? safeId(required(invocation, "sourceId")) : text(before.get("sourceItemId"));
        String targetId = arguments.containsKey("targetId")
                ? safeId(required(invocation, "targetId")) : text(before.get("targetItemId"));
        String type = arguments.containsKey("relationType")
                ? relationType(required(invocation, "relationType")) : text(before.get("relationType"));
        if (endpointsChanged) {
            if (sourceId.equals(targetId)) {
                throw new IllegalArgumentException("资料不能与自身建立关系");
            }
            List<Map<String, Object>> items = runtime.readItems(ITEMS);
            requireActiveItem(items, sourceId);
            requireActiveItem(items, targetId);
            after.put("sourceItemId", sourceId);
            after.put("targetItemId", targetId);
        }
        if (endpointsChanged || arguments.containsKey("relationType")) {
            requireUniqueRelation(relations, index, sourceId, targetId, type);
        }
        if (arguments.containsKey("relationType")) {
            after.put("relationType", type);
            after.put("directed", DIRECTED_RELATION_TYPES.contains(type));
            if (relationLabel(text(before.get("relationType"))).equals(text(before.get("label")))) {
                after.put("label", relationLabel(type));
            }
        }
        if (arguments.containsKey("label")) {
            String label = bounded(optional(invocation, "label"), "关系显示标签", MAX_RELATION_LABEL);
            after.put("label", label.isEmpty() ? relationLabel(type) : label);
        }
        if (invocation.arguments().containsKey("note")) {
            after.put(
                    "note",
                    bounded(optional(invocation, "note"), "关系说明", MAX_RELATION_NOTE)
            );
        }
        after.put("updatedAt", Instant.now().toString());
        Map<String, Object> immutableAfter = immutableItem(after);
        relations.set(index, immutableAfter);
        runtime.writeItems(RELATIONS, relations);
        return new ModuleResult(
                "已更新资料关系",
                Map.of("before", immutableItem(before), "after", immutableAfter)
        );
    }

    /** 归档关系但不物理删除记录，后续可以明确恢复。 */
    private ModuleResult archiveRelation(ModuleInvocation invocation, ModuleRuntime runtime) {
        String id = safeId(required(invocation, "id"));
        List<Map<String, Object>> relations = new ArrayList<>(runtime.readItems(RELATIONS));
        int index = findById(relations, id);
        if (index < 0) {
            throw new IllegalArgumentException("未找到资料关系：" + id);
        }
        Map<String, Object> before = new LinkedHashMap<>(relations.get(index));
        if (!"ACTIVE".equals(text(before.get("status")))) {
            throw new IllegalArgumentException("资料关系已经归档");
        }
        Instant now = Instant.now();
        before.put("status", "ARCHIVED");
        before.put("archivedAt", now.toString());
        before.put("updatedAt", now.toString());
        Map<String, Object> immutableAfter = immutableItem(before);
        relations.set(index, immutableAfter);
        runtime.writeItems(RELATIONS, relations);
        return new ModuleResult("已归档资料关系", Map.of("item", immutableAfter));
    }

    /** 恢复已归档关系，并拒绝恢复与现有有效关系重复的记录。 */
    private ModuleResult restoreRelation(ModuleInvocation invocation, ModuleRuntime runtime) {
        String id = safeId(required(invocation, "id"));
        List<Map<String, Object>> relations = new ArrayList<>(runtime.readItems(RELATIONS));
        int index = findById(relations, id);
        if (index < 0) {
            throw new IllegalArgumentException("未找到资料关系：" + id);
        }
        Map<String, Object> before = new LinkedHashMap<>(relations.get(index));
        if (!"ARCHIVED".equals(text(before.get("status")))) {
            throw new IllegalArgumentException("资料关系不在归档状态");
        }
        requireUniqueRelation(
                relations,
                index,
                text(before.get("sourceItemId")),
                text(before.get("targetItemId")),
                text(before.get("relationType"))
        );
        before.put("status", "ACTIVE");
        before.remove("archivedAt");
        before.put("updatedAt", Instant.now().toString());
        Map<String, Object> immutableAfter = immutableItem(before);
        relations.set(index, immutableAfter);
        runtime.writeItems(RELATIONS, relations);
        return new ModuleResult("已恢复资料关系", Map.of("item", immutableAfter));
    }

    private ModuleResult rollbackRelation(
            ModuleInvocation invocation,
            Map<String, Object> snapshot,
            Map<String, Object> output,
            ModuleRuntime runtime
    ) {
        boolean created = invocation.actionId().equals("materials.relation.create");
        Map<String, Object> after = nestedMap(output,
                invocation.actionId().equals("materials.relation.update") ? "after" : "item");
        if (after.isEmpty()) {
            return ModuleResult.completed("资料关系没有已执行的变更");
        }
        String id = safeId(text(after.get("id")));
        Map<String, Object> before = Map.of();
        if (!created) {
            before = nestedMap(output, "before");
            if (before.isEmpty()) {
                var previous = castItems(snapshot.get("relations"));
                int previousIndex = findById(previous, id);
                if (previousIndex < 0) throw new IllegalStateException("缺少资料关系回滚快照");
                before = previous.get(previousIndex);
            }
        }
        List<Map<String, Object>> relations = new ArrayList<>(runtime.readItems(RELATIONS));
        int index = findById(relations, id);
        Map<String, Object> current = index < 0 ? Map.of() : relations.get(index);
        if (current.equals(before)) {
            return ModuleResult.completed("资料关系已恢复到执行前状态");
        }
        if (!current.equals(after)) {
            throw new IllegalStateException("资料关系已被后续操作修改，无法覆盖");
        }
        if (created) {
            relations.remove(index);
        } else {
            if ("ACTIVE".equals(text(before.get("status")))) {
                requireUniqueRelation(relations, index, text(before.get("sourceItemId")),
                        text(before.get("targetItemId")), text(before.get("relationType")));
            }
            relations.set(index, before);
        }
        runtime.writeItems(RELATIONS, relations);
        return ModuleResult.completed("已撤销资料关系变更");
    }

    /** 导入回滚只回收本动作新建目录，并恢复执行前元数据。 */
    private ModuleResult rollbackImport(
            ModuleInvocation invocation,
            Map<String, Object> output,
            List<Map<String, Object>> snapshotItems,
            ModuleRuntime runtime
    ) {
        Map<String, Object> item = nestedMap(output, "item");
        String id = text(item.get("id"));
        if (SAFE_ID.matcher(id).matches()) {
            var directory = itemDirectory(runtime, id);
            if (runtime.exists(directory)) {
                runtime.moveToTrash(directory, invocation.planId(), invocation.stepId());
            }
        }
        runtime.writeItems(ITEMS, snapshotItems);
        return ModuleResult.completed("已撤销资料导入");
    }

    /** 只撤销本次创建的文件和记录，保留后来新增或编辑的其他资料。 */
    private ModuleResult rollbackCreatedMarkdown(
            ModuleInvocation invocation,
            Map<String, Object> output,
            ModuleRuntime runtime
    ) {
        String id = safeId(text(nestedMap(output, "item").get("id")));
        var directory = itemDirectory(runtime, id);
        List<Map<String, Object>> items = new ArrayList<>(runtime.readItems(ITEMS));
        boolean removed = items.removeIf(item -> id.equals(text(item.get("id"))));
        TrashEntry trash = runtime.exists(directory)
                ? runtime.moveToTrash(directory, invocation.planId(), invocation.stepId())
                : null;
        try {
            if (removed) {
                runtime.writeItems(ITEMS, items);
            }
        } catch (RuntimeException exception) {
            if (trash != null) {
                try {
                    runtime.restoreFromTrash(trash.id());
                } catch (RuntimeException restoreFailure) {
                    exception.addSuppressed(restoreFailure);
                    throw new IllegalStateException(
                            exception.getMessage() + "；资料目录恢复失败，文件与资料记录可能不一致", exception
                    );
                }
            }
            throw exception;
        }
        return ModuleResult.completed("已撤销日程资料创建");
    }

    /** 删除回滚优先恢复原回收站条目，再恢复执行前元数据。 */
    private ModuleResult rollbackTrash(
            Map<String, Object> output,
            List<Map<String, Object>> snapshotItems,
            ModuleRuntime runtime
    ) {
        Map<String, Object> item = nestedMap(output, "item");
        String id = text(item.get("id"));
        String trashId = text(nestedMap(output, "trashEntry").get("id"));
        if (SAFE_ID.matcher(id).matches()) {
            var directory = itemDirectory(runtime, id);
            if (!runtime.exists(directory) && SAFE_ID.matcher(trashId).matches()) {
                runtime.restoreFromTrash(trashId);
            }
        }
        runtime.writeItems(ITEMS, snapshotItems);
        return ModuleResult.completed("已撤销资料删除");
    }

    /**
     * 恢复动作的逆操作是再次移入回收站。原 trashId 已被宿主消费，因此生成新的条目，
     * 避免把过期 ID 写回元数据。
     */
    private ModuleResult rollbackRestore(
            ModuleInvocation invocation,
            Map<String, Object> output,
            ModuleRuntime runtime
    ) {
        Map<String, Object> item = nestedMap(output, "item");
        String id = text(item.get("id"));
        if (!SAFE_ID.matcher(id).matches()) {
            throw new IllegalStateException("恢复输出缺少资料 ID");
        }
        List<Map<String, Object>> items = new ArrayList<>(runtime.readItems(ITEMS));
        int index = findById(items, id);
        if (index < 0) {
            throw new IllegalStateException("恢复资料元数据不存在");
        }
        Map<String, Object> current = new LinkedHashMap<>(items.get(index));
        if ("TRASHED".equals(text(current.get("status")))) {
            return ModuleResult.completed("资料已经处于回收站状态");
        }
        var directory = itemDirectory(runtime, id);
        if (!runtime.exists(directory)) {
            throw new IllegalStateException("已恢复资料目录不存在");
        }
        TrashEntry trash = runtime.moveToTrash(
                directory,
                invocation.planId(),
                invocation.stepId()
        );
        Instant now = Instant.now();
        current.put("status", "TRASHED");
        current.put("trashId", trash.id());
        current.put("deletedAt", now.toString());
        current.put("updatedAt", now.toString());
        items.set(index, Map.copyOf(current));
        runtime.writeItems(ITEMS, items);
        return ModuleResult.completed("已撤销资料恢复");
    }

    /** 元数据写入失败时尽力把已经恢复的目录重新移入回收站，并保留双重失败原因。 */
    private void compensateFailedRestore(
            ModuleInvocation invocation,
            List<Map<String, Object>> items,
            int index,
            java.nio.file.Path directory,
            ModuleRuntime runtime,
            RuntimeException original
    ) {
        if (!runtime.exists(directory)) {
            return;
        }
        try {
            TrashEntry replacement = runtime.moveToTrash(
                    directory,
                    invocation.planId(),
                    invocation.stepId()
            );
            Map<String, Object> item = new LinkedHashMap<>(items.get(index));
            item.put("status", "TRASHED");
            item.put("trashId", replacement.id());
            item.put("deletedAt", Instant.now().toString());
            item.put("updatedAt", Instant.now().toString());
            items.set(index, Map.copyOf(item));
            runtime.writeItems(ITEMS, items);
        } catch (RuntimeException compensationFailure) {
            original.addSuppressed(compensationFailure);
        }
    }

    private Map<String, Object> result(String status, List<Map<String, Object>> items) {
        List<Map<String, Object>> visible = items.stream()
                .filter(item -> status.equals(text(item.get("status"))))
                .sorted(Comparator.comparing(
                        (Map<String, Object> item) -> text(item.get("updatedAt"))
                ).reversed())
                .map(MaterialsModule::immutableItem)
                .toList();
        return Map.of("items", visible, "count", visible.size());
    }

    private Map<String, Object> relationResult(List<Map<String, Object>> relations) {
        List<Map<String, Object>> visible = relations.stream()
                .filter(relation -> "ACTIVE".equals(text(relation.get("status"))))
                .sorted(Comparator.comparing(
                        (Map<String, Object> relation) -> text(relation.get("updatedAt"))
                ).reversed())
                .map(MaterialsModule::immutableItem)
                .toList();
        return Map.of("items", visible, "count", visible.size());
    }

    private void requireActiveItem(List<Map<String, Object>> items, String id) {
        int index = findById(items, id);
        if (index < 0) {
            throw new IllegalArgumentException("未找到资料：" + id);
        }
        if (!"ACTIVE".equals(text(items.get(index).get("status")))) {
            throw new IllegalArgumentException("只能连接资料库中的有效资料");
        }
    }

    private String relationType(String value) {
        String normalized = value == null
                ? ""
                : value.trim().toLowerCase(Locale.ROOT).replace('-', '_');
        if (!UNDIRECTED_RELATION_TYPES.contains(normalized)
                && !DIRECTED_RELATION_TYPES.contains(normalized)) {
            throw new IllegalArgumentException("不支持的关系类型：" + normalized);
        }
        return normalized;
    }

    private String relationLabel(String relationType) {
        return switch (relationType) {
            case "related" -> "相关资料";
            case "same_topic" -> "同一主题";
            case "references" -> "引用";
            case "depends_on" -> "依赖";
            case "supports" -> "支撑";
            case "derived_from" -> "衍生";
            default -> throw new IllegalArgumentException("不支持的关系类型：" + relationType);
        };
    }

    private void requireUniqueRelation(
            List<Map<String, Object>> relations,
            int ignoredIndex,
            String sourceId,
            String targetId,
            String relationType
    ) {
        String candidate = relationKey(sourceId, targetId, relationType);
        for (int index = 0; index < relations.size(); index++) {
            Map<String, Object> relation = relations.get(index);
            if (index == ignoredIndex
                    || !"ACTIVE".equals(text(relation.get("status")))) {
                continue;
            }
            String existing = relationKey(
                    text(relation.get("sourceItemId")),
                    text(relation.get("targetItemId")),
                    text(relation.get("relationType"))
            );
            if (candidate.equals(existing)) {
                throw new IllegalArgumentException("相同资料关系已经存在");
            }
        }
    }

    private String relationKey(String sourceId, String targetId, String relationType) {
        String source = sourceId;
        String target = targetId;
        if (UNDIRECTED_RELATION_TYPES.contains(relationType)
                && source.compareTo(target) > 0) {
            source = targetId;
            target = sourceId;
        }
        return relationType + "\u0000" + source + "\u0000" + target;
    }

    private java.nio.file.Path resolve(ModuleRuntime runtime, String relativePath) {
        return runtime.resolveWorkspacePath(MODULE_ROOT + "/" + relativePath);
    }

    private java.nio.file.Path itemDirectory(ModuleRuntime runtime, String id) {
        return resolve(runtime, "files/" + safeId(id));
    }

    private long sizeOf(
            ModuleRuntime runtime,
            java.nio.file.Path directory,
            String storedName
    ) {
        return runtime.listDirectory(directory).stream()
                .filter(entry -> !entry.directory())
                .filter(entry -> storedName.equals(entry.name()))
                .mapToLong(FileEntry::size)
                .findFirst()
                .orElseThrow(() -> new IllegalStateException("无法读取导入文件摘要"));
    }

    private int findById(List<Map<String, Object>> items, String id) {
        for (int index = 0; index < items.size(); index++) {
            if (id.equals(text(items.get(index).get("id")))) {
                return index;
            }
        }
        return -1;
    }

    private void requireModule(ModuleInvocation invocation) {
        if (!MODULE_ID.equals(invocation.moduleId())) {
            throw new IllegalArgumentException("模块身份与资料模块不一致");
        }
    }

    private String required(ModuleInvocation invocation, String key) {
        Object value = invocation.arguments().get(key);
        if (value == null || value.toString().isBlank()) {
            throw new IllegalArgumentException("缺少参数：" + key);
        }
        return value.toString().trim();
    }

    private String optional(ModuleInvocation invocation, String key) {
        Object value = invocation.arguments().get(key);
        return value == null ? "" : value.toString().trim();
    }

    private String safeId(String value) {
        if (value == null || !SAFE_ID.matcher(value).matches()) {
            throw new IllegalArgumentException("资料 ID 非法");
        }
        return value;
    }

    private String singleLine(String value, String label, int length) {
        String checked = bounded(value, label, length);
        if (checked.codePoints().anyMatch(Character::isISOControl)
                || checked.contains("\u2028") || checked.contains("\u2029")) {
            throw new IllegalArgumentException(label + "必须为单行文本");
        }
        return checked;
    }

    private String markdownText(String value) {
        return value.replace("\\", "\\\\")
                .replace("&", "&amp;")
                .replace("<", "&lt;")
                .replace(">", "&gt;")
                .replace("[", "\\[")
                .replace("]", "\\]")
                .replace("*", "\\*")
                .replace("_", "\\_")
                .replace("`", "\\`")
                .replace("#", "\\#");
    }

    private String safeFileName(String value) {
        String fileName = bounded(value, "文件名", MAX_FILE_NAME);
        if (fileName.contains("/")
                || fileName.contains("\\")
                || fileName.chars().anyMatch(Character::isISOControl)) {
            throw new IllegalArgumentException("文件名包含非法字符");
        }
        return fileName;
    }

    private String bounded(String value, String label, int maxLength) {
        String normalized = value == null ? "" : value.trim();
        if (normalized.length() > maxLength) {
            throw new IllegalArgumentException(label + "不能超过 " + maxLength + " 个字符");
        }
        return normalized;
    }

    private List<String> parseTags(String raw) {
        if (raw == null || raw.isBlank()) {
            return List.of();
        }
        if (raw.length() > 1_000) {
            throw new IllegalArgumentException("标签文本不能超过 1000 个字符");
        }
        LinkedHashSet<String> tags = new LinkedHashSet<>();
        for (String candidate : raw.split("[,，;；]")) {
            String tag = candidate.trim();
            if (tag.isBlank()) {
                continue;
            }
            if (tag.length() > MAX_TAG_LENGTH) {
                throw new IllegalArgumentException("单个标签不能超过 " + MAX_TAG_LENGTH + " 个字符");
            }
            tags.add(tag);
        }
        if (tags.size() > MAX_TAGS) {
            throw new IllegalArgumentException("标签不能超过 " + MAX_TAGS + " 个");
        }
        return List.copyOf(tags);
    }

    private String extension(String path) {
        int slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
        int dot = path.lastIndexOf('.');
        if (dot <= slash || dot == path.length() - 1) {
            return "";
        }
        return path.substring(dot + 1).toLowerCase(Locale.ROOT);
    }

    private String defaultContentType(String format) {
        return switch (format) {
            case "pdf" -> "application/pdf";
            case "docx" -> "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
            case "xlsx" -> "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
            case "pptx" -> "application/vnd.openxmlformats-officedocument.presentationml.presentation";
            case "txt", "md", "csv" -> "text/plain";
            case "json" -> "application/json";
            case "png" -> "image/png";
            case "jpg", "jpeg" -> "image/jpeg";
            case "webp" -> "image/webp";
            case "mp4" -> "video/mp4";
            case "webm" -> "video/webm";
            default -> "application/octet-stream";
        };
    }

    private List<Map<String, Object>> copy(List<Map<String, Object>> items) {
        return items.stream().map(MaterialsModule::immutableItem).toList();
    }

    private static Map<String, Object> immutableItem(Map<String, Object> item) {
        return Map.copyOf(new LinkedHashMap<>(item));
    }

    private List<Map<String, Object>> castItems(Object raw) {
        if (!(raw instanceof List<?> list)) {
            throw new IllegalStateException("资料快照缺少集合内容");
        }
        List<Map<String, Object>> items = new ArrayList<>();
        for (Object value : list) {
            if (!(value instanceof Map<?, ?> map)) {
                throw new IllegalStateException("资料快照条目格式非法");
            }
            Map<String, Object> item = new LinkedHashMap<>();
            map.forEach((key, entry) -> item.put(String.valueOf(key), entry));
            items.add(Map.copyOf(item));
        }
        return List.copyOf(items);
    }

    @SuppressWarnings("unchecked")
    private Map<String, Object> nestedMap(Map<String, Object> source, String key) {
        Object value = source.get(key);
        return value instanceof Map<?, ?> map
                ? (Map<String, Object>) map
                : Map.of();
    }

    private String text(Object value) {
        return value == null ? "" : value.toString();
    }
}
