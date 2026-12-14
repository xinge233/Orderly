package com.orderly.module.materials;

import com.orderly.kernel.ModuleRuntime;
import org.junit.jupiter.api.Test;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.IntStream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;
import static org.mockito.Mockito.verify;

class MaterialSearchTest {
    private static Map<String, Object> item(int n) {
        var row = new LinkedHashMap<String, Object>();
        row.put("id", "m%04d".formatted(n));
        row.put("status", "ACTIVE");
        row.put("title", "调研底稿");
        row.put("category", "项目复盘");
        row.put("fileName", "Notes-" + n + ".pdf");
        row.put("format", "PDF");
        row.put("tags", List.of("复盘", "v2"));
        row.put("description", "说明关键词");
        row.put("storagePath", "内部路径");
        row.put("sizeBytes", n);
        row.put("updatedAt", "2026-01-01T00:00:00Z");
        return row;
    }

    @SuppressWarnings("unchecked")
    private static List<Map<String, Object>> rows(Map<String, Object> page) {
        return (List<Map<String, Object>>) page.get("items");
    }

    @Test
    void oneThousandSameNamesPageInStableOrderWithoutProjectionLeaksOrWrites() {
        var source = new ArrayList<>(IntStream.range(0, 1000).mapToObj(MaterialSearchTest::item).toList());
        Collections.reverse(source);
        var trashed = item(1001);
        trashed.put("status", "TRASHED");
        source.add(trashed);
        var runtime = mock(ModuleRuntime.class);
        when(runtime.readItems(MaterialsModule.ITEMS)).thenReturn(source);
        var ids = new ArrayList<String>();
        var module = new MaterialsModule();
        String cursor = "";
        int pages = 0;
        do {
            var page = module.query("materials.search", Map.of("title", "调研底稿", "format", "pdf",
                    "tag", "V2", "category", "项目复盘", "cursor", cursor, "pageSize", "30"), runtime);
            assertThat(page).containsEntry("total", 1000).containsEntry("offset", ids.size());
            assertThat(rows(page)).isNotEmpty().hasSizeLessThanOrEqualTo(30);
            for (var row : rows(page)) {
                assertThat(row).doesNotContainKeys("description", "storagePath");
                ids.add((String) row.get("id"));
            }
            cursor = (String) page.get("nextCursor");
            assertThat(page.get("hasMore")).isEqualTo(!cursor.isEmpty());
            assertThat(++pages).isLessThan(100);
        } while (!cursor.isEmpty());
        assertThat(ids).containsExactlyElementsOf(IntStream.range(0, 1000)
                .mapToObj(i -> "m%04d".formatted(i)).toList());
        verify(runtime, org.mockito.Mockito.times(pages)).readItems(MaterialsModule.ITEMS);
        verifyNoMoreInteractions(runtime);
        assertThat(source.getFirst().get("id")).isEqualTo("m0999");
    }

    @Test
    void exactFiltersAndSubstringCanBeCombinedAndMissingIsNotFailure() {
        var other = item(2);
        other.put("title", "调研底稿附件");
        other.put("category", "其他");
        var source = List.of(item(1), other);
        var result = MaterialSearch.search(source, Map.of("keyword", "NOTES-", "title", "调研底稿"));
        assertThat(result).containsEntry("total", 1).containsEntry("hasMore", false);
        assertThat(MaterialSearch.search(source, Map.of("keyword", "说明关键词", "category", "项目复盘")))
                .containsEntry("count", 1);
        assertThat(MaterialSearch.search(source, Map.of("keyword", "不存在")))
                .containsEntry("total", 0).containsEntry("nextCursor", "").containsEntry("items", List.of());
        assertThat(MaterialSearch.search(source, Map.of("tag", "复"))).containsEntry("count", 0);
        assertThat(rows(MaterialSearch.search(source, Map.of("sort", "size-desc"))).getFirst())
                .containsEntry("id", "m0002");
        assertThat(rows(MaterialSearch.search(source, Map.of("sort", "title-asc"))).getFirst())
                .containsEntry("id", "m0001");
    }

    @Test
    void changingDataOrFiltersInvalidatesCursorAndInvalidParametersFailClosed() {
        var source = List.of(item(1), item(2));
        var page = MaterialSearch.search(source, Map.of("pageSize", "1"));
        String cursor = (String) page.get("nextCursor");
        for (var bad : List.of(Map.of("pageSize", "0"), Map.of("pageSize", "31"),
                Map.of("pageSize", "-1"), Map.of("sort", "bogus"), Map.of("cursor", "123"),
                Map.of("keyword", "中".repeat(256)), Map.of("cursor", cursor, "pageSize", "1", "tag", "复盘"))) {
            assertThatThrownBy(() -> MaterialSearch.search(source, bad)).isInstanceOf(IllegalArgumentException.class);
        }
        source.getLast().put("updatedAt", "2026-01-02T00:00:00Z");
        assertThatThrownBy(() -> MaterialSearch.search(source, Map.of("cursor", cursor, "pageSize", "1")))
                .hasMessageContaining("第一页");
    }

    @Test
    void unicodeAndEscapesShrinkRatherThanDropPages() {
        var source = IntStream.range(0, 30).mapToObj(MaterialSearchTest::item).toList();
        source.forEach(row -> {
            row.put("title", "🚀".repeat(100));
            row.put("fileName", "报价".repeat(120));
            row.put("tags", Collections.nCopies(12, "\"\\".repeat(20)));
        });
        var result = MaterialSearch.search(source, Map.of("pageSize", "30"));
        assertThat(result).containsEntry("total", 30).containsEntry("byteLimited", true)
                .containsEntry("hasMore", true);
        assertThat(rows(result)).isNotEmpty().hasSizeLessThan(30);
    }
}
