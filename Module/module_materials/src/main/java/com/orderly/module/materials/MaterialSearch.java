package com.orderly.module.materials;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HexFormat;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/** 在本地筛选有效资料。只返回一页可定位的元数据，不返回正文、长说明或内部存储路径。 */
final class MaterialSearch {
    private static final int MAX_PAGE = 30;
    // 留出页头、游标和宿主包装空间，不依赖 AI 层截断过大的结果。
    private static final int ROW_BUDGET = 14 * 1024;
    private static final List<String> COLUMNS = List.of(
            "id", "title", "fileName", "category", "format", "tags", "sizeBytes", "updatedAt");

    private MaterialSearch() {}

    static Map<String, Object> search(List<Map<String, Object>> items, Map<String, String> args) {
        String keyword = term(args, "keyword", 255);
        String title = term(args, "title", 200);
        String category = term(args, "category", 80);
        String tag = term(args, "tag", 40);
        String format = term(args, "format", 16);
        String sort = args.getOrDefault("sort", "updated-desc");
        int limit = pageSize(args.getOrDefault("pageSize", "12"));
        Comparator<Map<String, Object>> order = switch (sort) {
            case "updated-desc" -> Comparator.comparing(
                    (Map<String, Object> item) -> Instant.parse(text(item, "updatedAt"))).reversed();
            case "title-asc" -> Comparator.comparing(item -> normalize(text(item, "title")));
            case "size-desc" -> Comparator.comparingLong(
                    (Map<String, Object> item) -> ((Number) item.get("sizeBytes")).longValue()).reversed();
            default -> throw new IllegalArgumentException("不支持该资料排序方式");
        };
        var matches = items.stream()
                .filter(item -> "ACTIVE".equals(item.get("status")))
                .filter(item -> title.isEmpty() || title.equals(normalize(text(item, "title"))))
                .filter(item -> category.isEmpty() || category.equals(normalize(text(item, "category"))))
                .filter(item -> format.isEmpty() || format.equals(normalize(text(item, "format"))))
                .filter(item -> tag.isEmpty() || tags(item).stream().anyMatch(t -> tag.equals(normalize(t))))
                .filter(item -> keyword.isEmpty() || contains(item, keyword))
                .sorted(order.thenComparing(item -> text(item, "id")))
                .toList();

        String version = fingerprint(matches, keyword, title, category, tag, format, sort, String.valueOf(limit));
        int start = startIndex(args.getOrDefault("cursor", ""), version, matches.size());
        List<Map<String, Object>> rows = new ArrayList<>();
        int bytes = 0;
        boolean limited = false;
        for (int i = start; i < matches.size() && rows.size() < limit; i++) {
            Map<String, Object> item = matches.get(i);
            Map<String, Object> row = new LinkedHashMap<>();
            for (String column : COLUMNS) {
                row.put(column, item.get(column));
            }
            bytes += rowBytes(row);
            if (bytes > ROW_BUDGET) {
                if (rows.isEmpty()) {
                    throw new IllegalArgumentException("单条资料元数据过大，无法安全分页");
                }
                limited = true;
                break;
            }
            rows.add(row);
        }
        int end = start + rows.size();
        return Map.of("items", rows, "count", rows.size(), "offset", start,
                "total", matches.size(), "hasMore", end < matches.size(),
                "nextCursor", end < matches.size() ? version + ":" + end : "",
                "byteLimited", limited);
    }

    private static boolean contains(Map<String, Object> item, String keyword) {
        for (String key : List.of("title", "category", "fileName", "description", "format")) {
            if (normalize(text(item, key)).contains(keyword)) return true;
        }
        return tags(item).stream().anyMatch(t -> normalize(t).contains(keyword));
    }

    private static List<String> tags(Map<String, Object> item) {
        return item.get("tags") instanceof List<?> values
                ? values.stream().map(String::valueOf).toList() : List.of();
    }

    private static String text(Map<String, Object> item, String key) {
        return String.valueOf(item.getOrDefault(key, ""));
    }

    private static String normalize(String input) {
        return input.strip().toLowerCase(Locale.ROOT);
    }

    private static String term(Map<String, String> args, String name, int max) {
        String value = args.getOrDefault(name, "").strip();
        if (value.length() > max) throw new IllegalArgumentException("资料查询条件过长：" + name);
        return normalize(value);
    }

    private static int pageSize(String value) {
        if (!value.matches("[1-9][0-9]?") || Integer.parseInt(value) > MAX_PAGE) {
            throw new IllegalArgumentException("每页应为 1 至 30 条");
        }
        return Integer.parseInt(value);
    }

    // 游标只用于检测翻页期间的变化，不代替授权。相同时间和同名资料始终以 ID 打破平局。
    private static String fingerprint(List<Map<String, Object>> rows, String... criteria) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            for (String part : criteria) feed(digest, part);
            for (var row : rows) {
                feed(digest, text(row, "id"));
                feed(digest, text(row, "updatedAt"));
            }
            return HexFormat.of().formatHex(digest.digest(), 0, 16);
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }

    private static void feed(MessageDigest digest, String part) {
        digest.update((part.length() + ":" + part).getBytes(StandardCharsets.UTF_8));
    }

    private static int startIndex(String cursor, String version, int total) {
        if (cursor.isEmpty()) return 0;
        if (cursor.matches("[0-9a-f]{32}:[1-9][0-9]{0,8}") && cursor.startsWith(version + ":")) {
            int start = Integer.parseInt(cursor.substring(version.length() + 1));
            if (start < total) return start;
        }
        throw new IllegalArgumentException("资料或条件已变化，或游标无效。请从第一页重新查询。");
    }

    private static int rowBytes(Map<String, Object> row) {
        // 字段名、分隔符和数值留固定余量，字符串计入 UTF-8 与可能的 JSON 转义。
        int bytes = 256;
        for (Object value : row.values()) {
            if (value instanceof String s) bytes += stringBytes(s);
            if (value instanceof List<?> tags) {
                for (Object tag : tags) bytes += 3 + stringBytes(String.valueOf(tag));
            }
        }
        return bytes;
    }

    private static int stringBytes(String value) {
        int bytes = 0;
        for (int i = 0; i < value.length(); i++) {
            char ch = value.charAt(i);
            if (ch < 32 || Character.isSurrogate(ch)) bytes += 6;
            else if (ch == '"' || ch == '\\') bytes += 2;
            else bytes += ch < 128 ? 1 : ch < 2048 ? 2 : 3;
        }
        return bytes;
    }
}
