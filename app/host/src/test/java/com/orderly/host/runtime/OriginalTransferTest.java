package com.orderly.host.runtime;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.orderly.kernel.ModuleInvocation;
import com.orderly.kernel.ModuleRuntime;
import com.orderly.kernel.OriginalTransfer;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.time.Instant;
import java.util.Map;
import java.util.function.Supplier;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class OriginalTransferTest {
    @TempDir Path temp;
    private WorkspaceRuntime runtime;
    private ModuleRuntime bound;
    private Path files;
    private Path item;
    private String root;
    private final Instant now = Instant.parse("2026-01-01T00:00:00Z");

    @BeforeEach
    void setUp() throws Exception {
        runtime = new WorkspaceRuntime(temp.resolve("data").toString(), new ObjectMapper());
        runtime.initialize();
        bound = runtime.bindModule("fixture");
        files = Files.createDirectory(temp.resolve("files"));
        item = Files.createDirectories(runtime.resolveWorkspacePath("modules/fixture/files/id")).resolve("file.txt");
        root = runtime.authorizeFileRoot(files.toString(), "测试根", true, false).id();
    }

    private ModuleInvocation request(OriginalTransfer spec) {
        return new ModuleInvocation("fixture", "fixture.copy", "preview", "a1",
                Map.of("rootId", spec.rootId(), "path", spec.path()));
    }

    private OriginalTransfer spec(boolean export, String path) {
        return new OriginalTransfer(export ? OriginalTransfer.Direction.EXPORT : OriginalTransfer.Direction.IMPORT,
                root, path, export ? "files/id/file.txt" : "", "v1", "测试资源", "peer", "peer.action");
    }

    private OriginalReview review(OriginalTransfer spec) {
        var ticket = OriginalReview.inspect(runtime, request(spec), spec);
        return new OriginalReview("preview", now.plusSeconds(300), Map.of("a1", ticket));
    }

    private <T> T confirm(OriginalReview review, Supplier<T> body) {
        return review.confirmed("preview", now, ticket -> {}, body);
    }

    @Test
    void grantsAreBoundToPlanStepOwnerAndParametersAndCannotBeReplayed() throws Exception {
        Path original = Files.writeString(files.resolve("报价单.txt"), "original");
        var spec = spec(false, "报价单.txt");
        var inv = request(spec);
        var review = review(spec);
        assertThat(Files.notExists(item)).isTrue();
        assertThatThrownBy(() -> bound.copyReviewedOriginal(inv, spec, item)).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> review.confirmed("other", now, ignored -> {}, () -> true))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> review.confirmed("preview", now.plusSeconds(300), ignored -> {}, () -> true))
                .isInstanceOf(IllegalArgumentException.class);
        String identity = confirm(review, () -> {
            assertThatThrownBy(() -> runtime.bindModule("other").requireOriginalReview(inv))
                    .isInstanceOf(IllegalArgumentException.class);
            assertThatThrownBy(() -> bound.requireOriginalReview(request(spec(false, "other.txt"))))
                    .isInstanceOf(IllegalArgumentException.class);
            bound.requireOriginalReview(inv);
            String result = bound.copyReviewedOriginal(inv, spec, item);
            assertThatThrownBy(() -> bound.copyReviewedOriginal(inv, spec, item))
                    .isInstanceOf(IllegalArgumentException.class);
            return result;
        });
        assertThat(identity).startsWith("IN:");
        assertThatThrownBy(() -> confirm(review, () -> true)).isInstanceOf(IllegalArgumentException.class);
        assertThat(Files.readAllBytes(item)).isEqualTo(Files.readAllBytes(original));
        assertThatThrownBy(() -> bound.rollbackOriginal(inv, item.getParent())).isInstanceOf(IllegalArgumentException.class);
        assertThat(runtime.withOriginalRollback(inv, Map.of("originalIdentity", identity),
                () -> bound.rollbackOriginal(inv, item.getParent()))).isPresent();
        assertThat(Files.notExists(item)).isTrue();
        assertThat(Files.readString(original)).isEqualTo("original");
    }

    @Test
    void refusesIdenticalSizeAndTimestampSubstitutionsAndRevocations() throws Exception {
        Path original = Files.writeString(files.resolve("offer.txt"), "old");
        FileTime edited = Files.getLastModifiedTime(original);
        var spec = spec(false, "offer.txt");
        var review = review(spec);
        Files.writeString(original, "new");
        Files.setLastModifiedTime(original, edited);
        assertThatThrownBy(() -> confirm(review, () -> bound.copyReviewedOriginal(request(spec), spec, item)))
                .isInstanceOf(IllegalArgumentException.class);
        var refreshed = review(spec);
        runtime.revokeFileRoot(root);
        assertThatThrownBy(() -> confirm(refreshed, () -> bound.copyReviewedOriginal(request(spec), spec, item)))
                .isInstanceOf(IllegalArgumentException.class);
        assertThat(Files.notExists(item)).isTrue();
    }

    @Test
    void revokedThenReauthorizedSamePathDoesNotReviveOriginalTickets() throws Exception {
        Files.writeString(files.resolve("source.txt"), "held");
        Files.writeString(item, "fixture");
        var importer = spec(false, "source.txt");
        var exporter = spec(true, "new.txt");
        var in = review(importer);
        var out = review(exporter);
        runtime.revokeFileRoot(root);
        assertThat(runtime.authorizeFileRoot(files.toString(), "测试根", true, false).id()).isEqualTo(root);
        var incoming = item.resolveSibling("incoming.txt");
        assertThatThrownBy(() -> confirm(in, () -> bound.copyReviewedOriginal(request(importer), importer, incoming)))
                .isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> confirm(out, () -> bound.copyReviewedOriginal(request(exporter), exporter, item)))
                .isInstanceOf(IllegalArgumentException.class);
        assertThat(Files.notExists(incoming)).isTrue();
        assertThat(Files.notExists(files.resolve("new.txt"))).isTrue();
        assertThat(confirm(review(exporter), () -> bound.copyReviewedOriginal(request(exporter), exporter, item)))
                .startsWith("OUT:");
    }

    @Test
    void exportSameNameAfterUndoAndRejectByteIdenticalReplacement() throws Exception {
        Files.writeString(item, "fixture");
        var spec = spec(true, "same.txt");
        var action = request(spec);
        Path output = files.resolve("same.txt");
        for (int i = 0; i < 2; i++) {
            String identity = confirm(review(spec), () -> bound.copyReviewedOriginal(action, spec, item));
            assertThat(runtime.withOriginalRollback(action, Map.of("originalIdentity", identity),
                    () -> bound.rollbackOriginal(action, null))).isPresent();
            assertThat(Files.notExists(output)).isTrue();
        }
        String identity = confirm(review(spec), () -> bound.copyReviewedOriginal(action, spec, item));
        var time = Files.getLastModifiedTime(output);
        Files.move(output, files.resolve("preserved.txt"));
        Files.writeString(output, "fixture");
        Files.setLastModifiedTime(output, time);
        assertThatThrownBy(() -> runtime.withOriginalRollback(action, Map.of("originalIdentity", identity),
                () -> bound.rollbackOriginal(action, null))).isInstanceOf(RuntimeException.class);
        assertThat(Files.readString(output)).isEqualTo("fixture");
    }

    @Test
    void preservesExistingFilesModifiedCopiesAndReadOnlyGrants() throws Exception {
        Files.writeString(item, "fixture");
        var spec = spec(true, "copy.txt");
        var inv = request(spec);
        var review = review(spec);
        Path destination = files.resolve("copy.txt");
        Files.writeString(destination, "keep");
        assertThatThrownBy(() -> confirm(review, () -> bound.copyReviewedOriginal(inv, spec, item)))
                .isInstanceOf(IllegalArgumentException.class);
        assertThat(Files.readString(destination)).isEqualTo("keep");
        var next = spec(true, "new.txt");
        var action = request(next);
        String identity = confirm(review(next), () -> bound.copyReviewedOriginal(action, next, item));
        Path output = files.resolve("new.txt");
        assertThat(Files.readString(output)).isEqualTo("fixture");
        Files.writeString(output, "modified");
        assertThatThrownBy(() -> runtime.withOriginalRollback(action, Map.of("originalIdentity", identity),
                () -> bound.rollbackOriginal(action, null))).isInstanceOf(RuntimeException.class);
        assertThat(Files.readString(output)).isEqualTo("modified");
        assertThat(Files.readString(item)).isEqualTo("fixture");
        root = runtime.authorizeFileRoot(Files.createDirectory(temp.resolve("readonly")).toString(),
                "只读根", false, false).id();
        assertThatThrownBy(() -> review(spec(true, "copy.txt"))).isInstanceOf(IllegalArgumentException.class);
    }

    @Test
    void rejectsEscapesNonRegularSourcesUnsupportedHeadersAndForgedTargets() throws Exception {
        Files.writeString(files.resolve("forged.pdf"), "not a pdf");
        var spec = spec(false, "forged.pdf");
        var review = review(spec);
        assertThatThrownBy(() -> confirm(review, () -> bound.copyReviewedOriginal(request(spec), spec, item)))
                .isInstanceOf(RuntimeException.class);
        assertThat(Files.notExists(item)).isTrue();
        Files.createDirectory(files.resolve("folder"));
        for (String path : new String[]{"../offer.txt", "folder", "other:secret", "CON.txt", "/absolute", "a//b"}) {
            assertThatThrownBy(() -> review(spec(false, path))).isInstanceOf(IllegalArgumentException.class);
        }
        assertThatThrownBy(() -> OriginalReview.inspect(runtime, request(spec(false, "other.txt")), spec))
                .isInstanceOf(IllegalArgumentException.class);
    }
}
