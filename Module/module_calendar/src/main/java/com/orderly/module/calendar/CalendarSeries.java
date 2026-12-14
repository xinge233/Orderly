package com.orderly.module.calendar;

import com.orderly.kernel.ModuleInvocation;
import com.orderly.kernel.ModuleResult;
import com.orderly.kernel.ModuleRuntime;
import java.time.DateTimeException;
import java.time.Duration;
import java.time.LocalDate;
import java.time.OffsetDateTime;
import java.time.ZoneId;
import java.time.ZonedDateTime;
import java.time.temporal.ChronoUnit;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/** 每周规则与单次例外分开保存；读取有限窗口时才计算实例，不预创建未来日程。 */
final class CalendarSeries {
    static final String SERIES = "module_calendar_series";
    private static final int MAX_OCCURRENCES = 512;
    private CalendarSeries() {}

    static List<Map<String, Object>> rows(ModuleRuntime runtime) {
        return runtime.hasItems(SERIES) ? runtime.readItems(SERIES) : List.of();
    }

    static Map<String, Object> list(ModuleRuntime runtime) {
        List<Map<String, Object>> items = new ArrayList<>();
        for (var row : rows(runtime)) {
            var result = new LinkedHashMap<>(row);
            result.remove("exceptions");
            result.put("exceptionCount", exceptions(row).size());
            items.add(result);
        }
        return Map.of("items", items, "count", items.size());
    }

    static Map<String, Object> snapshot(ModuleInvocation call, ModuleRuntime runtime) {
        return call.actionId().equals("calendar.series.create") ? Map.of("createsOnly", true)
                : Map.of("before", existing(rows(runtime), required(call, "seriesId")));
    }

    static ModuleResult execute(ModuleInvocation call, ModuleRuntime runtime) {
        var rows = new ArrayList<>(rows(runtime));
        try {
            if (call.actionId().equals("calendar.series.create")) {
                String title = required(call, "title");
                if (title.length() > 200 || title.codePoints().anyMatch(Character::isISOControl))
                    throw new IllegalArgumentException("周期日程标题应在 200 字以内且不含控制字符");
                OffsetDateTime start = OffsetDateTime.parse(required(call, "startAt"));
                OffsetDateTime end = OffsetDateTime.parse(required(call, "endAt"));
                ZoneId zone = ZoneId.of(required(call, "timeZone"));
                checkDuration(start, end);
                if (!zone.getRules().isValidOffset(start.toLocalDateTime(), start.getOffset())
                        || !zone.getRules().isValidOffset(end.toLocalDateTime(), end.getOffset())) {
                    throw new IllegalArgumentException("请核对日程的时区与首场起止时间偏移量");
                }
                int weeks = Integer.parseInt(optional(call, "intervalWeeks", "1"));
                if (weeks < 1 || weeks > 52) throw new IllegalArgumentException("每 1 至 52 周重复");
                String until = optional(call, "untilDate", "");
                if (!until.isEmpty() && LocalDate.parse(until).isBefore(start.toLocalDate()))
                    throw new IllegalArgumentException("截止日期早于首场");
                Map<String, Object> created = new LinkedHashMap<>();
                created.put("id", runtime.newId());
                created.put("title", title);
                created.put("startAt", start.toString());
                created.put("endAt", end.toString());
                created.put("timeZone", zone.getId());
                created.put("intervalWeeks", weeks);
                created.put("untilDate", until);
                created.put("status", "SCHEDULED");
                created.put("revision", runtime.newId());
                created.put("exceptions", Map.of());
                rows.add(Map.copyOf(created));
                runtime.writeItems(SERIES, rows);
                return result("已创建每 " + weeks + " 周重复日程：" + title, created);
            }
            var before = existing(rows, required(call, "seriesId"));
            requireLive(before, required(call, "revision"));
            var after = new LinkedHashMap<>(before);
            String message;
            if (call.actionId().equals("calendar.series.cancel")) {
                if (!"ALL".equals(required(call, "scope"))) throw new IllegalArgumentException("请明确是否取消整个系列");
                after.put("status", "CANCELLED");
                message = "已取消整个系列";
            } else if (call.actionId().equals("calendar.series.exception")) {
                var date = LocalDate.parse(required(call, "occurrenceDate"));
                var first = first(before);
                long days = ChronoUnit.DAYS.between(first.toLocalDate(), date);
                if (days < 0 || days % intervalDays(before) != 0 || pastEnd(before, date))
                    throw new IllegalArgumentException("该日期不是原系列中的有效场次");
                var changes = new LinkedHashMap<>(exceptions(before));
                String op = required(call, "operation");
                if ("CANCEL".equals(op)) {
                    if (!optional(call, "newStartAt", "").isEmpty() || !optional(call, "newEndAt", "").isEmpty())
                        throw new IllegalArgumentException("取消单次时不要传入新时间");
                    changes.put(date.toString(), Map.of("status", "CANCELLED"));
                    message = "已取消该场，其他场次保持不变";
                } else if ("MOVE".equals(op)) {
                    OffsetDateTime start = OffsetDateTime.parse(required(call, "newStartAt"));
                    OffsetDateTime end = OffsetDateTime.parse(required(call, "newEndAt"));
                    checkDuration(start, end);
                    changes.put(date.toString(), Map.of("status", "MOVED", "startAt", start.toString(), "endAt", end.toString()));
                    message = "已单独调整该场时间";
                } else throw new IllegalArgumentException("请选择单次改期或取消");
                if (changes.size() > 1024) throw new IllegalArgumentException("例外过多，请拆分系列");
                after.put("exceptions", Map.copyOf(changes));
            } else throw new IllegalArgumentException("不支持的周期变更");
            after.put("revision", runtime.newId());
            rows.set(rows.indexOf(before), Map.copyOf(after));
            runtime.writeItems(SERIES, rows);
            return result(message, after);
        } catch (DateTimeException | NumberFormatException invalid) {
            throw new IllegalArgumentException("请核对日期、带偏移的时间、时区和周间隔");
        }
    }

    @SuppressWarnings("unchecked")
    static ModuleResult undo(Map<String, Object> snapshot, Map<String, Object> output, ModuleRuntime runtime) {
        var rows = new ArrayList<>(rows(runtime));
        var current = rows.stream().filter(row -> row.get("id").equals(output.get("seriesId"))).findFirst();
        var before = (Map<String, Object>) snapshot.get("before");
        if (Objects.equals(current.orElse(null), before)) return ModuleResult.completed("周期变更已回退");
        if (current.isEmpty() || !current.get().get("revision").equals(output.get("revision")))
            throw new IllegalStateException("系列已有后续修改，保留当前版本");
        if (before == null) rows.remove(current.get());
        else rows.set(rows.indexOf(current.get()), before);
        runtime.writeItems(SERIES, rows);
        return ModuleResult.completed("仅回退该系列的本次变更");
    }

    static List<Map<String, Object>> expand(List<Map<String, Object>> rules, String from, String to) {
        if (rules.stream().noneMatch(row -> "SCHEDULED".equals(row.get("status")))) return List.of();
        if (from.isBlank() || to.isBlank()) throw new IllegalArgumentException("有周期日程时请指定不超过 93 天的起止时间");
        OffsetDateTime start = OffsetDateTime.parse(from), end = OffsetDateTime.parse(to);
        if (end.isBefore(start) || Duration.between(start, end).compareTo(Duration.ofDays(93)) > 0)
            throw new IllegalArgumentException("周期日程每次最多展开 93 天，请缩小范围");
        List<Map<String, Object>> result = new ArrayList<>();
        for (var rule : rules) {
            if (!"SCHEDULED".equals(rule.get("status"))) continue;
            var initial = first(rule);
            var duration = Duration.between(initial.toInstant(), OffsetDateTime.parse(str(rule, "endAt")).toInstant());
            var exceptions = exceptions(rule);
            int interval = intervalDays(rule);
            long gap = ChronoUnit.DAYS.between(initial.toLocalDate(), start.atZoneSameInstant(initial.getZone()).toLocalDate());
            long firstIndex = Math.max(0, Math.floorDiv(gap, interval) - 1);
            // 一次从窗口附近开始，日历翻到多年后仍不遍历所有历史；以当地钟点为准，夏令时缺失时顺延。
            for (long n = firstIndex; ; n++) {
                var dateTime = initial.plusDays(Math.multiplyExact(n, interval));
                var date = dateTime.toLocalDate();
                if (dateTime.toInstant().isAfter(end.toInstant()) || pastEnd(rule, date)) break;
                if (!dateTime.toInstant().isBefore(start.toInstant()) && !exceptions.containsKey(date.toString())) {
                    append(result, rule, date.toString(), dateTime.toOffsetDateTime().toString(),
                            dateTime.plus(duration).toOffsetDateTime().toString(), false);
                }
            }
            // 原定日期可在窗口外，也要包括改期至窗口内的场次。
            for (var pair : exceptions.entrySet()) {
                var change = pair.getValue();
                if (!"MOVED".equals(change.get("status"))) continue;
                var at = OffsetDateTime.parse(change.get("startAt"));
                if (!at.isBefore(start) && !at.isAfter(end)) {
                    append(result, rule, pair.getKey(), change.get("startAt"), change.get("endAt"), true);
                }
            }
        }
        result.sort(Comparator.comparing(row -> OffsetDateTime.parse(str(row, "startAt")).toInstant()));
        return result;
    }

    private static void append(List<Map<String, Object>> items, Map<String, Object> rule,
                               String date, String start, String end, boolean moved) {
        if (items.size() >= MAX_OCCURRENCES) throw new IllegalArgumentException("场次超过 512 条，请缩小范围");
        items.add(Map.of("id", rule.get("id") + "_" + date, "seriesId", rule.get("id"),
                "occurrenceDate", date, "startAt", start, "endAt", end, "title", rule.get("title"),
                "status", "SCHEDULED", "moved", moved, "revision", rule.get("revision"), "timeZone", rule.get("timeZone")));
    }

    private static ModuleResult result(String message, Map<String, Object> row) {
        return new ModuleResult(message, Map.of("seriesId", row.get("id"), "revision", row.get("revision")));
    }

    private static void requireLive(Map<String, Object> row, String revision) {
        if (!row.get("revision").equals(revision) || !"SCHEDULED".equals(row.get("status")))
            throw new IllegalArgumentException("系列已变化或已取消，请重新查询");
    }

    private static Map<String, Object> existing(List<Map<String, Object>> rows, String id) {
        return rows.stream().filter(row -> id.equals(row.get("id"))).findFirst()
                .orElseThrow(() -> new IllegalArgumentException("未找到该日程系列"));
    }

    private static void checkDuration(OffsetDateTime start, OffsetDateTime end) {
        if (!end.isAfter(start) || Duration.between(start, end).compareTo(Duration.ofDays(7)) > 0)
            throw new IllegalArgumentException("单场结束须晚于开始且时长不超过七天");
    }

    private static ZonedDateTime first(Map<String, Object> row) {
        return OffsetDateTime.parse(str(row, "startAt")).atZoneSameInstant(ZoneId.of(str(row, "timeZone")));
    }

    private static boolean pastEnd(Map<String, Object> row, LocalDate date) {
        String end = str(row, "untilDate");
        return !end.isBlank() && date.isAfter(LocalDate.parse(end));
    }

    private static int intervalDays(Map<String, Object> row) {
        return ((Number) row.get("intervalWeeks")).intValue() * 7;
    }

    @SuppressWarnings("unchecked")
    private static Map<String, Map<String, String>> exceptions(Map<String, Object> row) {
        return (Map<String, Map<String, String>>) row.get("exceptions");
    }

    private static String str(Map<String, Object> row, String key) { return row.get(key).toString(); }
    private static String optional(ModuleInvocation call, String key, String fallback) {
        String value = Objects.toString(call.arguments().get(key), "").trim();
        return value.isEmpty() ? fallback : value;
    }
    private static String required(ModuleInvocation call, String key) {
        String value = optional(call, key, "");
        if (value.isBlank()) throw new IllegalArgumentException("缺少参数：" + key);
        return value;
    }
}
