package com.orderly.host.ai;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.LinkedHashMap;
import java.util.Map;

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
        assertThat(Files.readString(directory.resolve("memory/preferences.md"))).contains("- 资料分类：会议=会议");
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

    @Test
    void savesExplicitStrengthOnlyAfterConfirmationAndKeepsContextIsolated() {
        var memory = memory();
        assertThat(memory.propose("今天有什么安排", null, "chat", "chat-scope")).isNull();
        var card = memory.propose("请记住，会议资料归入会议", null, "chat", "chat-scope");
        assertThat(card.level()).isEqualTo("short");
        assertThat(card.expiresAt()).isEqualTo(clock.instant().plus(Duration.ofDays(14)));
        assertThat(memory.view().shortTerm()).isEmpty();
        assertThat(memory.confirmProposal(card.id(), "short", null))
                .isEqualTo(memory.confirmProposal(card.id(), "short", null));
        assertThat(memory.view().shortTerm()).containsKey("资料分类:会议");
        assertThat(memory.view().upgrade()).isFalse();

        var local = memory.propose("这次对话里记住刚才那个", "以后归档未来 9 天的日程", "chat", "chat-scope");
        assertThat(local.level()).isEqualTo("temporary");
        memory.confirmProposal(local.id(), "temporary", null);
        assertThat(memory.chatPreferences("chat-scope")).containsEntry("日程范围", "9");
        assertThat(memory.chatPreferences("other-scope")).isEmpty();
        assertThat(memory.snapshot("归档日程", "chat-scope").effective()).isEmpty();
        assertThat(memory().chatPreferences("chat-scope")).isEmpty();
    }

    @Test
    void enforcesPermanentLimitAndKeepsMultipleCategoryRulesAndPriority() {
        var memory = memory();
        memory.settings(true, false, false);
        memory.putPreference("日程范围", "7");
        memory.putShortPreference("日程范围", "14");
        var permanent = memory.propose("请永久记住，日程范围：21", null, "task", "task-scope");
        memory.confirmProposal(permanent.id(), permanent.level(), null);
        for (int index = 1; index <= 14; index++) {
            memory.putPermanent("资料分类:关键词" + index, "关键词" + index + "=分类" + index, null);
        }
        assertThat(memory.view().permanent()).hasSize(15);
        assertThatThrownBy(() -> memory.putPermanent("资料分类:关键词15", "关键词15=分类15", null))
                .hasMessageContaining("已满");
        memory.putPermanent("资料分类:关键词15", "关键词15=分类15", "资料分类:关键词1");
        assertThat(memory().view().permanent()).hasSize(15).doesNotContainKey("资料分类:关键词1");
        assertThat(memory.snapshot("归档日程").effective()).containsEntry("日程范围", "21");
        assertThat(memory.snapshot("归档日程").effective().get("资料分类"))
                .contains("关键词2=分类2", "关键词15=分类15");
    }

    @Test
    void proposesPermanentOnlyAfterStableUseAndRemovesProposalWhenEvidenceIsRolledBack() {
        var memory = memory();
        memory.settings(true, true, true);
        memory.putPreference("日程范围", "7");
        clock.advanceDays(76);
        var applied = memory.snapshot("归档日程").longRules();
        for (int day = 0; day < 15; day++) {
            if (day == 14) {
                memory.maintain();
                assertThat(memory.view().permanentProposals()).isEmpty();
            }
            memory.used(Map.of(), applied, Map.of(), "archive-" + day + "-a", "session-" + day);
            memory.used(Map.of(), applied, Map.of(), "archive-" + day + "-b", "session-" + day);
            if (day < 14) clock.advanceDays(1);
        }
        memory.maintain();
        var proposed = memory.view().permanentProposals().get("日程范围");
        assertThat(proposed.uses()).isEqualTo(30);
        assertThat(proposed.days()).isEqualTo(15);
        assertThat(proposed.sessions()).isEqualTo(15);
        assertThat(memory.view().permanent()).isEmpty();

        memory.undoUse("archive-14-b");
        assertThat(memory.view().permanentProposals()).isEmpty();
        memory.used(Map.of(), applied, Map.of(), "archive-replacement", "session-14");
        memory.maintain();
        memory.reviewPermanent("日程范围", "7", null, true);
        assertThat(memory().view().permanent()).containsEntry("日程范围", "7");
        assertThat(memory.view().preferences()).doesNotContainKey("日程范围");
    }

    @Test
    void migratesLegacyBodyAndRecoversInterruptedMarkdownReplacement() throws Exception {
        var legacy = new AiMemoryService.State();
        var expires = clock.instant().plus(Duration.ofDays(3));
        legacy.shortTerm.put("日程范围", new AiMemoryService.ShortRule("8", expires, new LinkedHashMap<>()));
        legacy.candidates.put("同名文件", new AiMemoryService.Candidate("禁止覆盖",
                new LinkedHashMap<>(Map.of("conversation", clock.instant()))));
        var files = new LinkedHashMap<String, byte[]>();
        files.put("memory.json", mapper.writeValueAsBytes(legacy));
        var io = new AiMemoryMarkdownStore.IO() {
            private boolean interrupted;

            @Override public byte[] read(String name) { return files.get(name); }

            @Override public void write(String name, byte[] bytes) throws IOException {
                if (!interrupted && "short-term-preferences.md".equals(name)) {
                    interrupted = true;
                    throw new IOException("模拟迁移中断");
                }
                files.put(name, bytes);
            }
        };
        var store = new AiMemoryMarkdownStore(mapper, io);
        assertThatThrownBy(store::load).hasMessageContaining("模拟迁移中断");
        var recovered = store.load();
        assertThat(recovered.shortTerm.get("日程范围").expiresAt()).isEqualTo(expires);
        assertThat(recovered.candidates.get("同名文件").sessions()).containsKey("conversation");
        assertThat(mapper.readTree(files.get("memory.json")).has("candidates")).isFalse();
        assertThat(mapper.readTree(files.get("memory.json")).has("shortTerm")).isFalse();
        assertThat(files).containsKeys("short-term-preferences.md", "memory-candidates.md");
        assertThat(store.load().shortTerm).isEqualTo(recovered.shortTerm);
    }

    @Test
    void startupCreatesOnlyFourEmptyMarkdownFilesAndClearingKeepsThemEmpty() throws Exception {
        var memory = memory();
        memory.start();
        try {
            Path files = directory.resolve("memory");
            try (var entries = Files.list(files)) {
                assertThat(entries.map(p -> p.getFileName().toString()).toList())
                        .containsExactlyInAnyOrderElementsOf(AiMemoryMarkdownStore.MARKDOWN_FILES);
            }
            for (String name : AiMemoryMarkdownStore.MARKDOWN_FILES) {
                assertThat(Files.size(files.resolve(name))).isZero();
            }
            memory.putPermanent("同名文件", "禁止覆盖", null);
            Path permanent = files.resolve("permanent-preferences.md");
            assertThat(Files.readString(permanent)).contains("禁止覆盖");
            memory.putPermanent("同名文件", null, null);
            assertThat(Files.size(permanent)).isZero();
            assertThat(Files.size(files.resolve("short-term-preferences.md"))).isZero();
            assertThat(Files.size(files.resolve("memory-candidates.md"))).isZero();
        } finally {
            memory.stop();
        }
    }

    @Test
    void validatesAndMigratesOldStateAndPreferencesWithoutChangingSource() throws Exception {
        var legacy = new AiMemoryService.State();
        var expires = clock.instant().plus(Duration.ofDays(3));
        legacy.shortTerm.put("日程范围", new AiMemoryService.ShortRule("8", expires, new LinkedHashMap<>()));
        legacy.candidates.put("资料分类", new AiMemoryService.Candidate("会议=会议",
                new LinkedHashMap<>(Map.of("conversation", clock.instant()))));
        var oldState = directory.resolve("memory.json");
        byte[] original = mapper.writeValueAsBytes(legacy);
        Files.write(oldState, original);
        var oldLong = directory.resolve("preferences.md");
        Files.writeString(oldLong, "# AI 长期偏好\n- 同名文件：禁止覆盖\n");

        var memory = memory();
        memory.start();
        try {
            Path files = directory.resolve("memory");
            assertThat(Files.readAllBytes(oldState)).isEqualTo(original);
            assertThat(Files.readString(files.resolve("preferences.md"))).isEqualTo(Files.readString(oldLong));
            assertThat(Files.readString(files.resolve("short-term-preferences.md"))).contains("日程范围");
            assertThat(Files.readString(files.resolve("memory-candidates.md"))).contains("会议=会议");
            assertThat(Files.size(files.resolve("permanent-preferences.md"))).isZero();
            memory.putPermanent("同名文件", "禁止覆盖", null);
            assertThat(memory().view().permanent()).containsEntry("同名文件", "禁止覆盖");
            assertThat(Files.exists(directory.resolve("permanent-preferences.md"))).isFalse();
        } finally {
            memory.stop();
        }
    }

    @Test
    void malformedOldMemoryIsNotReplacedWithEmptyFiles() throws Exception {
        var oldFile = directory.resolve("memory.json");
        String corrupt = "{ broken";
        Files.writeString(oldFile, corrupt);
        assertThatThrownBy(() -> memory().view()).hasMessageContaining("本地 AI 记忆无法读取或保存");
        assertThat(Files.exists(directory.resolve("memory"))).isFalse();
        assertThat(Files.readString(oldFile)).isEqualTo(corrupt);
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
