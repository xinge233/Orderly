package com.orderly.host.runtime;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicLong;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

class AuthorizedNameSearchTest {
    @TempDir
    Path temporary;

    private final ObjectMapper json = new ObjectMapper();
    private WorkspaceRuntime runtime;
    private Path root;
    private String rootId;

    @BeforeEach
    void initialize() throws IOException {
        root = Files.createDirectory(temporary.resolve("synthetic"));
        runtime = new WorkspaceRuntime(temporary.resolve("data").toString(), json,
                file -> { throw new AssertionError("搜索不得打开文件"); });
        runtime.initialize();
        rootId = runtime.authorizeFileRoot(root.toString(), "只读根", false, false).id();
    }

    @Test
    void returnsOnlyMatchedMetadataRelativeToSelectedRootAndKeepsDuplicates() throws Exception {
        Path left = Files.createDirectories(root.resolve("甲/旧稿")).resolve("蓝鲸.TXT");
        Path right = Files.createDirectories(root.resolve("乙")).resolve("蓝鲸.TXT");
        Files.writeString(left, "synthetic-content");
        Files.writeString(right, "other");
        Files.writeString(root.resolve("无关.txt"), "蓝鲸");
        Files.writeString(temporary.resolve("蓝鲸.txt"), "outside");
        var all = runtime.searchAuthorizedFiles(rootId, "", Map.of("keyword", "蓝鲸", "extension", ".txt"));
        assertThat(all).containsEntry("complete", true).containsEntry("count", 2).containsEntry("scanned", 3);
        var entries = json.valueToTree(all.get("entries"));
        assertThat(entries.findValuesAsText("path")).containsExactly("乙/蓝鲸.TXT", "甲/旧稿/蓝鲸.TXT");
        assertThat(entries.toString()).doesNotContain("synthetic", "content", "无关", "outside");
        var subset = runtime.searchAuthorizedFiles(rootId, "甲", Map.of("keyword", "鲸.txt"));
        assertThat(subset).containsEntry("count", 1).containsEntry("complete", true);
        assertThat(json.valueToTree(subset).findValuesAsText("path")).containsExactly("甲/旧稿/蓝鲸.TXT");
        assertThat(Files.readString(left)).isEqualTo("synthetic-content");
        assertThat(Files.readString(right)).isEqualTo("other");
    }

    @Test
    void matchesInclusiveSizeAndTimeBoundsAtEquivalentInstants() throws Exception {
        Instant instant = Instant.parse("2026-12-14T00:00:00Z");
        Path target = Files.write(root.resolve("Offer.pdf"), new byte[2]);
        Files.setLastModifiedTime(target, FileTime.from(instant));
        Files.setLastModifiedTime(Files.write(root.resolve("offer2.pdf"), new byte[1]), FileTime.from(instant));
        Files.setLastModifiedTime(Files.write(root.resolve("offer3.pdf"), new byte[2]),
                FileTime.from(instant.plusSeconds(1)));
        var dates = Map.of("keyword", "offer", "minBytes", "2", "maxBytes", "2",
                "from", "2026-12-14T08:00:00+08:00", "to", "2026-12-13T16:00:00-08:00");
        assertThat(runtime.searchAuthorizedFiles(rootId, "", dates))
                .containsEntry("entries", List.of(Map.of("name", "Offer.pdf", "path", "Offer.pdf",
                        "size", 2L, "modifiedAt", instant.toString()))).containsEntry("complete", true);
        assertThat(runtime.searchAuthorizedFiles(rootId, "", Map.of("keyword", "absent")))
                .containsEntry("count", 0).containsEntry("complete", true).containsEntry("stopReason", "");
    }

    @Test
    void rejectsUnknownRevokedAbsoluteEscapingAndNestedGrants() throws Exception {
        Path nested = Files.createDirectory(root.resolve("inside"));
        Files.writeString(nested.resolve("secret.txt"), "nested");
        String nestedId = runtime.authorizeFileRoot(nested.toString(), "内层", false, false).id();
        var args = Map.of("keyword", "secret");
        assertThat(runtime.searchAuthorizedFiles(rootId, "", args)).containsEntry("complete", false)
                .containsEntry("count", 0).containsEntry("skipped", 1).containsEntry("stopReason", "skipped");
        assertThat(runtime.searchAuthorizedFiles(nestedId, "", args)).containsEntry("count", 1);
        for (String path : List.of("..", root.toString(), "inside", "missing")) {
            assertThatThrownBy(() -> runtime.searchAuthorizedFiles(rootId, path, args))
                    .isInstanceOf(IllegalArgumentException.class);
        }
        assertThatThrownBy(() -> runtime.searchAuthorizedFiles("missing", "", args))
                .isInstanceOf(IllegalArgumentException.class);
        runtime.revokeFileRoot(rootId);
        assertThatThrownBy(() -> runtime.searchAuthorizedFiles(rootId, "", args))
                .isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void refusesToFollowDirectoryLinksIncludingAsStartingPath() throws Exception {
        Path outside = Files.createDirectories(temporary.resolve("outside/nested"));
        Files.writeString(outside.resolve("secret.txt"), "outside");
        try {
            Files.createSymbolicLink(root.resolve("link"), outside.getParent());
        } catch (IOException | UnsupportedOperationException | SecurityException e) {
            assumeTrue(false, "当前平台不允许创建符号链接");
        }
        var args = Map.of("keyword", "secret");
        assertThat(runtime.searchAuthorizedFiles(rootId, "", args))
                .containsEntry("complete", false).containsEntry("skipped", 1).containsEntry("count", 0);
        assertThatThrownBy(() -> runtime.searchAuthorizedFiles(rootId, "link/nested", args))
                .isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void neverClaimsCompletenessAtDepthVisitResultOrPayloadBounds() throws Exception {
        Path nested = Files.createDirectory(root.resolve("nested"));
        for (int i = 0; i < 25; i++) {
            Files.write(nested.resolve("蓝鲸" + "长".repeat(70) + i + ".txt"), new byte[0]);
        }
        var depth = runtime.searchAuthorizedFiles(rootId, "", Map.of("keyword", "蓝鲸", "maxDepth", "0"));
        assertThat(depth).containsEntry("complete", false).containsEntry("stopReason", "depth").containsEntry("count", 0);
        var visits = runtime.searchAuthorizedFiles(rootId, "", Map.of("keyword", "蓝鲸", "maxEntries", "1"));
        assertThat(visits).containsEntry("complete", false).containsEntry("stopReason", "entries").containsEntry("count", 0);
        var limited = runtime.searchAuthorizedFiles(rootId, "", Map.of("keyword", "蓝鲸", "limit", "1"));
        assertThat(limited).containsEntry("complete", false).containsEntry("stopReason", "results").containsEntry("count", 1);
        var bounded = runtime.searchAuthorizedFiles(rootId, "", Map.of("keyword", "蓝鲸", "limit", "30"));
        assertThat(bounded).containsEntry("complete", false).containsEntry("stopReason", "bytes");
        assertThat((int) bounded.get("count")).isBetween(1, 24);
        assertThat(json.writeValueAsBytes(bounded).length).isLessThan(16 * 1024);
    }

    @Test
    void reachingExactVisitAndMatchCountsWithoutExtraEntriesIsComplete() throws Exception {
        Files.write(root.resolve("only.txt"), new byte[1]);
        var result = runtime.searchAuthorizedFiles(rootId, "",
                Map.of("keyword", "only", "maxEntries", "2", "limit", "1"));
        assertThat(result).containsEntry("complete", true).containsEntry("count", 1)
                .containsEntry("skipped", 0).containsEntry("stopReason", "");
    }

    @Test
    void cancellationDeadlineAndRevocationDoNotReturnFalseNegatives() throws Exception {
        Files.write(root.resolve("target.txt"), new byte[1]);
        var args = Map.of("keyword", "target");
        var clock = new AtomicLong();
        var cancelled = new AuthorizedNameSearch(root, root, p -> true, p -> false, args, clock::get);
        cancelled.cancel();
        assertThat(cancelled.run()).containsEntry("stopReason", "cancelled")
                .containsEntry("complete", false).containsEntry("scanned", 0);
        var expired = new AuthorizedNameSearch(root, root, p -> true, p -> false, args, clock::get);
        clock.set(4_000_000_000L);
        assertThat(expired.run()).containsEntry("stopReason", "time")
                .containsEntry("complete", false).containsEntry("scanned", 0);
        var active = new AtomicBoolean(true);
        var revoked = new AuthorizedNameSearch(root, root, p -> active.get(), p -> {
            if (!p.equals(root)) active.set(false);
            return false;
        }, args, clock::get);
        assertThatThrownBy(revoked::run).isInstanceOf(IllegalArgumentException.class).hasMessageContaining("撤销");
    }

    @Test
    void scanIdentifiersAreReleasedAfterSuccessAndFailure() throws Exception {
        UUID scanId = UUID.randomUUID();
        var args = Map.of("keyword", "test", "scanId", scanId.toString());
        Files.write(root.resolve("file.txt"), new byte[1]);
        assertThatThrownBy(() -> runtime.searchAuthorizedFiles(rootId, "file.txt", args))
                .isInstanceOf(IllegalArgumentException.class);
        assertThat(runtime.cancelFileScan(scanId)).isFalse();
        assertThat(runtime.searchAuthorizedFiles(rootId, "", args)).containsEntry("complete", true);
        assertThat(runtime.cancelFileScan(scanId)).isFalse();
        assertThat(runtime.findLargestAuthorizedFiles(rootId, "", scanId.toString())).containsEntry("complete", true);
    }

    @Test
    void rejectsInvalidOrUnboundedCriteria() {
        for (var option : List.of(Map.of("keyword", " "), Map.of("keyword", "../"),
                Map.of("keyword", "a", "extension", "dir\\file"), Map.of("keyword", "a", "maxDepth", "33"),
                Map.of("keyword", "a", "limit", "31"), Map.of("keyword", "a", "maxEntries", "20001"),
                Map.of("keyword", "a", "minBytes", "-1"), Map.of("keyword", "a", "minBytes", "5", "maxBytes", "4"),
                Map.of("keyword", "a", "from", "2026-01-01"), Map.of("keyword", "a", "scanId", "not-a-uuid"))) {
            assertThatThrownBy(() -> runtime.searchAuthorizedFiles(rootId, "", option))
                    .isInstanceOf(IllegalArgumentException.class);
        }
    }
}
