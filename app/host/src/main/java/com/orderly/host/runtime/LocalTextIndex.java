package com.orderly.host.runtime;

import com.orderly.host.contract.ContractCatalog;
import com.orderly.host.modulecontrol.ModuleControlService;
import com.orderly.kernel.ResourceReference;
import org.apache.pdfbox.Loader;
import org.apache.pdfbox.text.PDFTextStripper;
import org.springframework.stereotype.Component;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.text.Normalizer;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;

/**
 * 会话内分类索引，无盘上全文副本。授权是当时有效 ID/版本的有限集合；正文仅在受控本地查询期间使用。
 * 每次读取核对有效条目和文件内容，跳过新资料、已改版本、链接、超限与扫描页；只返回匹配元数据。
 */
@Component
public final class LocalTextIndex {
    private static final int MAX_FILE_BYTES = 8 * 1024 * 1024;
    private static final int MAX_TEXT = 256 * 1024;
    private static final int MAX_CACHE = 2 * 1024 * 1024;
    private static final Set<String> TYPES = Set.of("PDF", "TXT", "MD");
    private final ModuleControlService modules;
    private final ContractCatalog catalog;
    private final Map<Key, Scope> active = new ConcurrentHashMap<>();

    public LocalTextIndex(ModuleControlService modules, ContractCatalog catalog) {
        this.modules = modules;
        this.catalog = catalog;
    }

    private record Key(String owner, String category, String format) {
        static Key of(String owner, String category, String format) {
            String kind = Objects.toString(format, "").trim().toUpperCase(Locale.ROOT);
            if (owner == null || !owner.matches("[A-Za-z0-9_-]{1,128}") || category == null || category.isBlank()
                    || category.length() > 80 || !TYPES.contains(kind)) {
                throw new IllegalArgumentException("请指定单个已有分类和格式（PDF、TXT 或 MD）");
            }
            return new Key(owner, category.trim(), kind);
        }
    }

    static final class PageText {
        final String normalized;
        final boolean partial;
        PageText(String text, boolean partial) {
            this.normalized = normalize(text);
            this.partial = partial;
        }
    }

    private record Version(String revision, String fileKey, String digest) {}
    private record Sample(Version version, byte[] data) {}

    private static final class Scope {
        final Map<String, Version> versions;
        final Map<String, PageText> indexed = new ConcurrentHashMap<>();
        Scope(Map<String, Version> versions) { this.versions = Map.copyOf(versions); }
    }

    /** 授权与检索共用读取边界；仅保留本机指纹，确认时不做提取或索引。 */
    private static final class Budget {
        final long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(5);
        long remaining = 64L * 1024 * 1024;

        Sample read(Key key, ResourceReference doc, WorkspaceRuntime runtime) throws IOException {
            if (System.nanoTime() > deadline) throw new IOException("已达核验时间上限");
            String storage = "modules/" + key.owner() + "/files/" + doc.id() + "/file."
                    + key.format().toLowerCase(Locale.ROOT);
            var source = runtime.resolveWorkspacePath(storage);
            OriginalReview.checkManaged(runtime, key.owner(), source);
            try (var lock = LocalVolumeIdentity.isWindows() ? WindowsPreviewSource.lock(source) : null) {
                var attrs = Files.readAttributes(source, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
                if (!attrs.isRegularFile() || attrs.size() > MAX_FILE_BYTES || attrs.size() > remaining)
                    throw new IOException("文件超出索引限制");
                remaining -= attrs.size();
                String identity = OriginalReview.objectKey(source, attrs);
                byte[] data;
                try (var input = Files.newInputStream(source, LinkOption.NOFOLLOW_LINKS)) {
                    data = input.readNBytes((int) attrs.size() + 1);
                }
                var after = Files.readAttributes(source, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
                if (data.length != attrs.size() || data.length != after.size()
                        || !attrs.lastModifiedTime().equals(after.lastModifiedTime())
                        || !identity.equals(OriginalReview.objectKey(source, after)))
                    throw new IOException("读取期间原件已改变");
                return new Sample(new Version(doc.revision(), identity, digest(data)), data);
            }
        }
    }

    private final Map<Key, Object> pendingGrants = new ConcurrentHashMap<>();

    public List<Map<String, Object>> scopes(String owner) {
        List<Map<String, Object>> rows = new ArrayList<>();
        active.forEach((key, scope) -> {
            if (owner.equals(key.owner())) rows.add(Map.of("category", key.category(),
                    "format", key.format(), "count", scope.versions.size(), "indexed", scope.indexed.size()));
        });
        return rows;
    }

    public synchronized void forget(String owner) {
        for (Key key : List.copyOf(active.keySet())) if (key.owner().equals(owner)) revoke(key);
        for (Key key : List.copyOf(pendingGrants.keySet())) if (key.owner().equals(owner)) revoke(key);
    }

    private synchronized void revoke(Key key) {
        pendingGrants.remove(key);
        Scope previous = active.remove(key);
        if (previous != null) previous.indexed.clear();
    }

    public void configure(String owner, String category, String format, boolean enable, WorkspaceRuntime runtime) {
        var key = Key.of(owner, category, format);
        if (!enable) {
            revoke(key);
            return;
        }
        modules.withEnabledBusinessModule(owner, target -> {
            var provider = catalog.requireExecutor(owner);
            if (provider.localTextQuery().isBlank() ||
                    target.queries().stream().noneMatch(q -> q.id().equals(provider.localTextQuery()))) {
                throw new IllegalArgumentException("该模块未声明本地正文检索");
            }
            var docs = documents(key, runtime);
            if (docs.isEmpty() || docs.size() > 256)
                throw new IllegalArgumentException("每个授权范围需有 1 至 256 份有效资料，请先调整分类");
            Object request = new Object();
            synchronized (this) {
                if (!active.containsKey(key) && !pendingGrants.containsKey(key)
                        && active.size() + pendingGrants.size() >= 8)
                    throw new IllegalArgumentException("最多同时授权 8 个范围");
                revoke(key);
                pendingGrants.put(key, request);
            }
            try {
                var budget = new Budget();
                Map<String, Version> versions = new HashMap<>();
                for (var doc : docs) {
                    if (pendingGrants.get(key) != request) throw new IllegalArgumentException("本次授权已撤回");
                    try {
                        versions.put(doc.id(), budget.read(key, doc, runtime).version());
                    } catch (IOException | RuntimeException unreadable) {
                        // 当前无法核对的资料不授权。即使稍后可读，也要用户重新确认。
                    }
                }
                if (versions.isEmpty()) throw new IllegalArgumentException("没有可核对原件，请检查范围、大小与权限");
                if (!docs.equals(documents(key, runtime))) throw new IllegalArgumentException("资料已变化，请重新授权");
                synchronized (this) {
                    if (!pendingGrants.remove(key, request)) throw new IllegalArgumentException("本次授权已撤回");
                    active.put(key, new Scope(versions));
                }
            } finally { pendingGrants.remove(key, request); }
            return true;
        });
    }

    private List<ResourceReference> documents(Key key, WorkspaceRuntime runtime) {
        return catalog.requireExecutor(key.owner()).localTextDocuments(key.category(), key.format(),
                runtime.bindModule(key.owner())).stream().sorted(Comparator.comparing(ResourceReference::id)).toList();
    }

    Map<String, Object> query(String owner, String category, String format, String search, WorkspaceRuntime runtime) {
        Key key = Key.of(owner, category, format);
        String keyword = normalize(Objects.toString(search, "").trim());
        if (keyword.isBlank() || keyword.length() > 100) throw new IllegalArgumentException("请提供 1 到 100 字的关键词");
        Scope scope = active.get(key);
        if (scope == null) return unavailable();
        return modules.withEnabledBusinessModule(owner, ignored -> {
            synchronized (scope) {
                return scan(scope, key, keyword, runtime);
            }
        });
    }

    private static Map<String, Object> unavailable() {
        return Map.of("items", List.of(), "count", 0, "complete", false, "authorized", false, "matched", 0,
                "checked", 0, "skipped", 0, "partial", 0, "notice", "尚未授权或已撤销，请在本机资料页选择分类和格式授权");
    }

    private Map<String, Object> scan(Scope scope, Key key, String keyword, WorkspaceRuntime runtime) {
        var docs = documents(key, runtime);
        var hits = new ArrayList<Map<String, Object>>();
        var retained = new HashMap<String, PageText>();
        var budget = new Budget();
        int checked = 0, skipped = 0, partial = 0, matched = 0, cached = 0;
        for (var doc : docs) {
            if (active.get(key) != scope) return unavailable();
            var version = scope.versions.get(doc.id());
            if (version == null || !doc.revision().equals(version.revision()) || System.nanoTime() > budget.deadline) {
                skipped++;
                continue;
            }
            try {
                var sample = budget.read(key, doc, runtime);
                // 文件被直接替换时，资料记录的 updatedAt 可能完全没变。指纹不符时禁止提取或命中缓存。
                if (!version.equals(sample.version())) {
                    skipped++;
                    continue;
                }
                String fingerprint = doc.id() + ":" + version.digest();
                var page = scope.indexed.get(fingerprint);
                if (page == null) page = extract(sample.data(), key.format(), budget.deadline);
                checked++;
                if (page.partial) partial++;
                if (cached + page.normalized.length() <= MAX_CACHE) {
                    retained.put(fingerprint, page);
                    cached += page.normalized.length();
                }
                if (page.normalized.contains(keyword)) {
                    matched++;
                    if (hits.size() < 8) hits.add(Map.of("id", doc.id(), "title", doc.title(),
                            "format", key.format(), "partial", page.partial));
                }
            } catch (IOException | RuntimeException unreadable) {
                skipped++;
            }
        }
        synchronized (this) {
            if (active.get(key) != scope) return unavailable();
            if (!docs.equals(documents(key, runtime))) {
                scope.indexed.clear();
                throw new IllegalArgumentException("检索范围已变化，请在资料页「正文检索」选择原范围，点击「更新授权」后再试");
            }
            scope.indexed.clear();
            scope.indexed.putAll(retained);
        }
        boolean complete = skipped == 0 && partial == 0 && hits.size() == matched;
        return Map.of("items", hits, "count", hits.size(), "complete", complete, "authorized", true,
                "matched", matched, "checked", checked, "skipped", skipped, "partial", partial,
                "notice", complete ? "仅命中已授权文字层，不含 OCR" :
                        "最多展示 8 项，不含 OCR；超限或无法读取的资料已跳过。新增或变更后需重新授权：资料页「正文检索」选择原范围，点击「更新授权」。");
    }

    private static String digest(byte[] data) {
        try {
            return HexFormat.of().formatHex(java.security.MessageDigest.getInstance("SHA-256").digest(data));
        } catch (java.security.NoSuchAlgorithmException failure) {
            throw new IllegalStateException(failure);
        }
    }

    static PageText extract(byte[] data, String format, long deadline) throws IOException {
        if (!"PDF".equals(format)) {
            String text = StandardCharsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(data)).toString();
            return new PageText(text.substring(0, Math.min(text.length(), MAX_TEXT)), text.length() > MAX_TEXT);
        }
        try (var pdf = Loader.loadPDF(data)) {
            if (pdf.isEncrypted() || !pdf.getCurrentAccessPermission().canExtractContent()) throw new IOException("受限 PDF");
            var text = new StringBuilder();
            int count = pdf.getNumberOfPages();
            boolean partial = count == 0 || count > 64;
            var stripper = new PDFTextStripper();
            for (int i = 1; i <= Math.min(count, 64); i++) {
                if (System.nanoTime() > deadline || text.length() >= MAX_TEXT) {
                    partial = true;
                    break;
                }
                stripper.setStartPage(i);
                stripper.setEndPage(i);
                String page = stripper.getText(pdf);
                if (page.isBlank() || page.contains("\uFFFD")) partial = true;
                if (page.length() + text.length() > MAX_TEXT) partial = true;
                text.append(page, 0, Math.min(page.length(), MAX_TEXT - text.length()));
            }
            return new PageText(text.toString(), partial);
        }
    }

    private static String normalize(String text) {
        return Normalizer.normalize(text, Normalizer.Form.NFKC).toLowerCase(Locale.ROOT);
    }
}
