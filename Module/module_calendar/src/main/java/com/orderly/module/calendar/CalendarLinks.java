package com.orderly.module.calendar;

import com.orderly.kernel.ModuleInvocation;
import com.orderly.kernel.ModuleResult;
import com.orderly.kernel.ModuleRuntime;
import com.orderly.kernel.ResourceReference;
import java.time.OffsetDateTime;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;

/** 日程自有的稳定引用。只保留标识，显示时经宿主重新核对，绝不缓存资料内容。 */
final class CalendarLinks {
    static final String PEER = "module_materials";
    static final String QUERY = "materials.search";
    private static final String LINKS = "module_calendar_material_links";
    private static final int LIMIT = 12;
    private CalendarLinks() {}

    static List<Map<String, Object>> links(ModuleRuntime runtime) {
        return runtime.hasItems(LINKS) ? runtime.readItems(LINKS) : List.of();
    }

    static Map<String, Object> listing(String eventId, List<Map<String, Object>> events, ModuleRuntime runtime) {
        if (eventId == null || eventId.isBlank()) throw new IllegalArgumentException("请指定日程");
        boolean scheduled = events.stream().anyMatch(event -> eventId.equals(event.get("id"))
                && "SCHEDULED".equals(event.get("status")));
        List<Map<String, Object>> items = new ArrayList<>();
        for (var row : links(runtime)) {
            if (!eventId.equals(row.get("eventId"))) continue;
            String materialId = row.get("materialId").toString();
            var target = scheduled ? runtime.resolveReference(PEER, QUERY, materialId) : java.util.Optional.<ResourceReference>empty();
            items.add(Map.of("id", row.get("id"), "eventId", eventId, "materialId", materialId,
                    "available", target.isPresent(), "title", target.map(ResourceReference::title).orElse("关联不可用")));
        }
        return Map.of("items", items, "count", items.size());
    }

    static ModuleResult execute(ModuleInvocation call, List<Map<String, Object>> events, ModuleRuntime runtime) {
        var links = new ArrayList<>(links(runtime));
        if (call.actionId().equals("calendar.material.unlink")) {
            String linkId = value(call, "id");
            var old = links.stream().filter(row -> linkId.equals(row.get("id"))).findFirst()
                    .orElseThrow(() -> new IllegalArgumentException("未找到该关联"));
            links.remove(old);
            runtime.writeItems(LINKS, links);
            return result("已解除关联，保留日程和资料", old, true);
        }
        String eventId = value(call, "eventId");
        String materialId = value(call, "materialId");
        var event = events.stream().filter(e -> eventId.equals(e.get("id")) && "SCHEDULED".equals(e.get("status")))
                .findFirst().orElseThrow(() -> new IllegalArgumentException("请重新选择有效日程"));
        if (!OffsetDateTime.parse(value(call, "startAt")).isEqual(OffsetDateTime.parse(event.get("startAt").toString()))) {
            throw new IllegalArgumentException("日程已改期，请重新选择");
        }
        ResourceReference target = runtime.resolveReference(PEER, QUERY, materialId)
                .orElseThrow(() -> new IllegalArgumentException("资料不可用，请检查资料状态和查询权限"));
        if (!target.revision().equals(value(call, "materialRevision")) || !target.title().equals(value(call, "materialTitle"))) {
            throw new IllegalArgumentException("资料已变化，请重新选择");
        }
        var sameEvent = links.stream().filter(row -> eventId.equals(row.get("eventId"))).toList();
        for (var row : sameEvent) {
            if (materialId.equals(row.get("materialId"))) return result("已有关联，未重复创建", row, false);
        }
        if (sameEvent.size() >= LIMIT) throw new IllegalArgumentException("每个日程最多关联 12 份资料");
        Map<String, Object> row = Map.of("id", runtime.newId(), "eventId", eventId, "materialId", materialId);
        links.add(row);
        runtime.writeItems(LINKS, links);
        return result("已关联：" + target.title(), row, true);
    }

    static ModuleResult undo(ModuleInvocation call, Map<String, Object> output, ModuleRuntime runtime) {
        if (!Boolean.TRUE.equals(output.get("changed"))) return ModuleResult.completed("无需回退已有的关联");
        var links = new ArrayList<>(links(runtime));
        Map<String, Object> row = Map.of("id", output.get("id"), "eventId", output.get("eventId"),
                "materialId", output.get("materialId"));
        if (call.actionId().equals("calendar.material.link")) {
            if (links.remove(row)) runtime.writeItems(LINKS, links);
        } else if (!links.contains(row)) {
            var matches = links.stream().filter(e -> e.get("eventId").equals(row.get("eventId"))).toList();
            if (matches.size() >= LIMIT || matches.stream().anyMatch(e -> e.get("materialId").equals(row.get("materialId")))) {
                throw new IllegalStateException("已有关联或超出上限，保留当前关系");
            }
            links.add(row);
            runtime.writeItems(LINKS, links);
        }
        return ModuleResult.completed("已回退该条关联，不影响原件");
    }

    private static ModuleResult result(String message, Map<String, Object> row, boolean changed) {
        return new ModuleResult(message, Map.of("id", row.get("id"), "eventId", row.get("eventId"),
                "materialId", row.get("materialId"), "changed", changed));
    }

    private static String value(ModuleInvocation call, String key) {
        String value = Objects.toString(call.arguments().get(key), "").trim();
        if (value.isEmpty()) throw new IllegalArgumentException("缺少参数：" + key);
        return value;
    }
}
