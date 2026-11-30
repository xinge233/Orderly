package com.orderly.host.ai;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class AiMemoryServiceTest {
    @TempDir
    Path directory;

    private final MutableClock clock = new MutableClock();
    private final ObjectMapper mapper = new ObjectMapper().findAndRegisterModules();

    @Test
    void promotesDistinctSessionsAndCompletedArchivesThenRequiresApproval() throws Exception {
        var memory = memory();
        memory.settings(true, true, true);
        memory.observe("以后资料分类：会议=会议", "a");
        memory.observe("以后资料分类：会议=会议", "a");
        memory.observe("查询结果：以后资料分类：会议=其他", "b");
        memory.observe("以后资料分类：会议=会议", "b");
        memory.maintain();
        assertThat(memory.view().candidates().get("资料分类").evidenceCount()).isEqualTo(2);
        assertThat(memory.view().shortTerm()).isEmpty();

        memory.observe("以后会议资料归入「会议」。", "c");
        var reopened = memory();
        reopened.maintain();
        assertThat(reopened.snapshot("按老规矩归档日程").effective()).containsEntry("资料分类", "会议=会议");
        assertThat(reopened.snapshot("查询天气").effective()).isEmpty();
        assertThat(reopened.view().shortTerm().get("资料分类").expiresAt())
                .isEqualTo(clock.instant().plus(Duration.ofDays(14)));

        var greeting = reopened.greeting();
        assertThat(greeting.latest().kind()).isEqualTo("short");
        reopened.acknowledge(greeting.latest().id());
        assertThat(memory().greeting().count()).isZero();

        var used = reopened.snapshot("按老规矩归档日程").shortRules();
        reopened.used(used, "execution-a");
        reopened.used(used, "execution-a");
        reopened.used(used, "execution-b");
        clock.advanceDays(1);
        reopened.used(used, "execution-c");
        reopened.used(used, "execution-d");
        reopened.maintain();
        assertThat(reopened.view().proposals()).isEmpty();

        clock.advanceDays(1);
        reopened.used(used, "execution-e");
        reopened.maintain();
        assertThat(reopened.view().proposals()).containsEntry("资料分类", "会议=会议");
        assertThat(reopened.view().preferences()).isEmpty();
        reopened.undoUse("execution-e");
        assertThat(reopened.view().proposals()).isEmpty();

        reopened.used(used, "execution-f");
        reopened.maintain();
        reopened.accept("资料分类", "会议=会议");
        assertThat(Files.readString(directory.resolve("preferences.md"))).contains("- 资料分类：会议=会议");
        assertThat(memory().view().preferences()).containsEntry("资料分类", "会议=会议");
        assertThat(reopened.view().shortTerm()).isEmpty();
    }

    @Test
    void keepsCandidatesAfterSwitchOffAndExpiresWithoutUsingThem() {
        var memory = memory();
        memory.settings(true, true, false);
        memory.observe("以后日程范围：7", "one");
        memory.observe("以后日程范围：7", "two");
        memory.settings(true, false, false);
        memory.observe("以后日程范围：7", "three");
        memory.maintain();
        assertThat(memory.view().candidates().get("日程范围").evidenceCount()).isEqualTo(2);
        assertThat(memory.snapshot("归档日程").effective()).isEmpty();
        assertThat(memory.greeting().count()).isZero();

        clock.advanceDays(30);
        assertThat(memory.view().candidates()).isEmpty();
        memory.settings(true, true, false);
        memory.observe("以后日程范围：7", "four");
        memory.observe("以后日程范围：7", "five");
        memory.observe("以后日程范围：7", "six");
        memory.maintain();
        assertThat(memory.view().shortTerm()).containsKey("日程范围");
        clock.advanceDays(14);
        assertThat(memory.snapshot("归档日程").effective()).isEmpty();
    }

    @Test
    void rejectsRawPathsAndOnlyAppliesValidatedPreferencesAfterOptIn() {
        var memory = memory();
        memory.putPreference("总笔记目录", "D 盘根目录");
        assertThat(memory.snapshot("归档日程").effective()).isEmpty();
        memory.settings(true, false, true);
        assertThat(memory.snapshot("归档日程").effective()).containsEntry("总笔记目录", "D 盘根目录");
        assertThatThrownBy(() -> memory.putPreference("总笔记目录", "D:/用户文件"))
                .hasMessageContaining("偏好值格式不受支持");
    }

    private AiMemoryService memory() {
        return new AiMemoryService(mapper, directory, clock);
    }

    private static final class MutableClock extends Clock {
        private Instant now = Instant.parse("2026-11-30T03:00:00Z");

        void advanceDays(int days) {
            now = now.plus(Duration.ofDays(days));
        }

        @Override public ZoneId getZone() { return ZoneOffset.UTC; }
        @Override public Clock withZone(ZoneId zone) { return Clock.fixed(now, zone); }
        @Override public Instant instant() { return now; }
    }
}
