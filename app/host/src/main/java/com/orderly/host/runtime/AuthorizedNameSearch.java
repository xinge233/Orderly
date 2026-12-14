package com.orderly.host.runtime;

import java.io.IOException;
import java.nio.file.DirectoryIteratorException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.time.Duration;
import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.function.LongSupplier;
import java.util.function.Predicate;

/** 有界、只读的普通文件名检索。只扫描已授权的目录，不读取文件内容。 */
final class AuthorizedNameSearch {
    private static final int MAX_VISITS = 20_000;
    private static final long MAX_NANOS = Duration.ofSeconds(4).toNanos();
    private static final int RESULT_BYTES = 14 * 1024;

    private final Path root;
    private final Path start;
    private final Predicate<Path> readable;
    private final Predicate<Path> excluded;
    private final LongSupplier clock;
    private final long started;
    private final String keyword;
    private final String extension;
    private final long minBytes;
    private final long maxBytes;
    private final Instant from;
    private final Instant to;
    private final int maxEntries;
    private final int maxDepth;
    private final int limit;
    private final List<Map<String, Object>> matches = new ArrayList<>();
    private volatile boolean cancelled;
    private int visited;
    private int scanned;
    private int skipped;
    private int bytes;
    private boolean depthLimited;
    private String stop = "";

    AuthorizedNameSearch(Path root, Path start, Predicate<Path> readable, Predicate<Path> excluded,
                         Map<String, String> options, LongSupplier clock) {
        this.root = root;
        this.start = start;
        this.readable = readable;
        this.excluded = excluded;
        this.clock = clock;
        this.started = clock.getAsLong();
        keyword = term(options, "keyword", 255);
        extension = term(options, "extension", 32).replaceFirst("^\\.", "");
        if (keyword.isEmpty()) throw new IllegalArgumentException("请输入文件名关键词");
        minBytes = number(options, "minBytes", 0, 0, Long.MAX_VALUE);
        maxBytes = number(options, "maxBytes", Long.MAX_VALUE, 0, Long.MAX_VALUE);
        maxEntries = (int) number(options, "maxEntries", MAX_VISITS, 1, MAX_VISITS);
        maxDepth = (int) number(options, "maxDepth", 12, 0, 32);
        limit = (int) number(options, "limit", 20, 1, 30);
        from = instant(options, "from", Instant.MIN);
        to = instant(options, "to", Instant.MAX);
        if (from.isAfter(to) || minBytes > maxBytes) throw new IllegalArgumentException("搜索区间不合法");
    }

    void cancel() {
        cancelled = true;
    }

    Map<String, Object> run() {
        if (!start.startsWith(root)) {
            throw new IllegalArgumentException("搜索范围必须是授权根中的目录");
        }
        try {
            // 用户指定的起点也可能经过中间目录的重解析点，不能只检查最后一个分量。
            Path part = root;
            requireSafeStart(part);
            if (!root.equals(start)) {
                for (Path component : root.relativize(start)) {
                    part = part.resolve(component);
                    requireSafeStart(part);
                }
            }
        } catch (IOException | SecurityException e) {
            throw new IllegalArgumentException("无法校验搜索目录");
        }
        if (!Files.isDirectory(start, LinkOption.NOFOLLOW_LINKS)) {
            throw new IllegalArgumentException("搜索范围必须是授权根中的目录");
        }
        visit(start, 0);
        if (!readable.test(start)) throw new IllegalArgumentException("文件根读取授权已撤销");
        // 扫描期间新增的嵌套根也不属于原授权。结果交付前再次核验匹配项。
        for (var match : matches) {
            if (!readable.test(root.resolve((String) match.get("path")))) {
                throw new IllegalArgumentException("搜索期间文件根授权已变化，请重新搜索");
            }
        }
        if (stop.isEmpty() && depthLimited) stop = "depth";
        if (stop.isEmpty() && skipped > 0) stop = "skipped";
        matches.sort(Comparator.comparing(row -> row.get("path").toString()));
        return Map.of("entries", List.copyOf(matches), "count", matches.size(),
                "scanned", scanned, "skipped", skipped,
                "complete", stop.isEmpty(), "stopReason", stop);
    }

    private void requireSafeStart(Path path) throws IOException {
        if (!readable.test(path) || excluded.test(path) || ScanPathGuard.isRedirected(path)) {
            throw new IllegalArgumentException("搜索范围不属于所选授权根，或包含链接、重解析点或受限目录");
        }
    }

    private boolean stopped() {
        if (!stop.isEmpty()) return true;
        if (cancelled || Thread.currentThread().isInterrupted()) stop = "cancelled";
        else if (clock.getAsLong() - started >= MAX_NANOS) stop = "time";
        return !stop.isEmpty();
    }

    private void visit(Path path, int depth) {
        if (stopped()) return;
        // 只有遇到下一项才表明被上限截断；刚好查完最后一项不算遗漏。
        if (visited >= maxEntries) {
            stop = "entries";
            return;
        }
        if (!readable.test(start)) throw new IllegalArgumentException("文件根读取授权已撤销");
        visited++;
        try {
            if (!path.startsWith(start) || excluded.test(path) || !readable.test(path)
                    || ScanPathGuard.isRedirected(path)) {
                skipped++;
                return;
            }
            var attrs = Files.readAttributes(path, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
            if (attrs.isDirectory()) {
                if (depth > maxDepth) {
                    depthLimited = true;
                    skipped++;
                    return;
                }
                try (var children = Files.newDirectoryStream(path)) {
                    if (ScanPathGuard.isRedirected(path) || !readable.test(path)) {
                        skipped++;
                        return;
                    }
                    for (Path child : children) {
                        visit(child, depth + 1);
                        if (stopped()) break;
                    }
                }
            } else if (attrs.isRegularFile()) {
                scanned++;
                collect(path, attrs);
            } else {
                skipped++;
            }
        } catch (IOException | DirectoryIteratorException | SecurityException e) {
            skipped++;
        }
    }

    private void collect(Path path, BasicFileAttributes attrs) {
        String name = path.getFileName().toString();
        String folded = name.toLowerCase(Locale.ROOT);
        Instant modified = attrs.lastModifiedTime().toInstant();
        if (!folded.contains(keyword) || !extension.isEmpty() && !folded.endsWith("." + extension)
                || attrs.size() < minBytes || attrs.size() > maxBytes
                || modified.isBefore(from) || modified.isAfter(to)) return;
        if (matches.size() >= limit) {
            stop = "results";
            return;
        }
        String relative = root.relativize(path).toString().replace(path.getFileSystem().getSeparator(), "/");
        // 每个 UTF-16 单元按最坏的 JSON 转义计费，另留字段名、大小数值和时间戳空间。
        bytes += 160 + 6 * (relative.length() + name.length());
        if (bytes > RESULT_BYTES) {
            stop = "bytes";
            return;
        }
        matches.add(Map.of("name", name, "path", relative, "size", attrs.size(), "modifiedAt", modified.toString()));
    }

    private static String term(Map<String, String> args, String key, int max) {
        String value = args.getOrDefault(key, "").strip().toLowerCase(Locale.ROOT);
        if (value.length() > max || value.contains("/") || value.contains("\\") || value.indexOf(0) >= 0) {
            throw new IllegalArgumentException("搜索条件应为文件名片段，不是路径");
        }
        return value;
    }

    private static long number(Map<String, String> args, String key, long fallback, long min, long max) {
        String input = args.get(key);
        if (input == null || input.isBlank()) return fallback;
        try {
            long value = Long.parseLong(input);
            if (value >= min && value <= max) return value;
        } catch (NumberFormatException ignored) {
            // 统一对外错误，不回显用户输入。
        }
        throw new IllegalArgumentException("搜索参数超出范围：" + key);
    }

    private static Instant instant(Map<String, String> args, String key, Instant fallback) {
        String value = args.get(key);
        if (value == null || value.isBlank()) return fallback;
        try {
            return OffsetDateTime.parse(value).toInstant();
        } catch (DateTimeParseException e) {
            throw new IllegalArgumentException("修改时间需要带时区的 ISO 日期时间：" + key);
        }
    }
}
