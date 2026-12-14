package com.orderly.module.calendar;

import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;
import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class CalendarSeriesTest {
    private static Map<String, Object> weekly() {
        return Map.of("id", "demo", "revision", "v1", "title", "周会", "startAt", "2026-03-06T09:00-05:00",
                "endAt", "2026-03-06T10:00-05:00", "timeZone", "America/New_York", "intervalWeeks", 1,
                "untilDate", "2026-03-20", "status", "SCHEDULED", "exceptions", Map.of());
    }

    @Test
    void followsLocalClockAcrossDstAndIncludesFinalDay() {
        var rows = CalendarSeries.expand(List.of(weekly()), "2026-03-01T00:00Z", "2026-04-30T23:59Z");
        assertThat(rows).extracting(row -> row.get("startAt").toString())
                .containsExactly("2026-03-06T09:00-05:00", "2026-03-13T09:00-04:00", "2026-03-20T09:00-04:00");
        assertThat(CalendarSeries.expand(List.of(weekly()), "2026-03-13T13:00Z", "2026-03-13T13:00Z"))
                .singleElement().satisfies(row -> assertThat(row).containsEntry("occurrenceDate", "2026-03-13"));
    }

    @Test
    void preventsUnboundedExpansion() {
        for (String end : List.of("", "2025-01-01T00:00Z", "2026-07-01T00:00Z")) {
            assertThatThrownBy(() -> CalendarSeries.expand(List.of(weekly()), "2026-03-01T00:00Z", end))
                    .isInstanceOf(IllegalArgumentException.class);
        }
        assertThat(CalendarSeries.expand(List.of(), "", "")).isEmpty();
    }
}
