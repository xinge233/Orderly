package com.orderly.host.runtime;

import com.sun.jna.platform.win32.Kernel32;
import com.sun.jna.platform.win32.WinNT;

import java.io.IOException;
import java.nio.file.DirectoryIteratorException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.time.Duration;
import java.util.Comparator;
import java.util.Map;
import java.util.PriorityQueue;
import java.util.function.Predicate;

/** Bounded, metadata-only traversal of a single authorized tree. */
final class LargestFileScan {
    private static final int TOP_COUNT = 10;
    private static final int ENTRY_LIMIT = 100_000;
    private static final int DEPTH_LIMIT = 64;
    private static final Duration TIME_LIMIT = Duration.ofSeconds(5);
    private static final Comparator<Result> ORDER = Comparator.comparingLong(Result::size)
            .reversed().thenComparing(Result::path);

    private final Path root;
    private final Path start;
    private final Predicate<Path> readable;
    private final Predicate<Path> excluded;
    private final PriorityQueue<Result> largest = new PriorityQueue<>(TOP_COUNT, ORDER.reversed());
    private final long deadline = System.nanoTime() + TIME_LIMIT.toNanos();
    private int visited;
    private int scanned;
    private int skipped;
    private String stopReason = "";
    private volatile boolean cancelled;

    LargestFileScan(Path root, Path start, Predicate<Path> readable, Predicate<Path> excluded) {
        this.root = root;
        this.start = start;
        this.readable = readable;
        this.excluded = excluded;
    }

    void cancel() {
        cancelled = true;
    }

    Map<String, Object> run() {
        if (!Files.isDirectory(start, LinkOption.NOFOLLOW_LINKS)) {
            throw new IllegalArgumentException("目标不是目录");
        }
        visit(start, 0);
        // Authorization may have changed after the final entry was read.
        if (!readable.test(start)) {
            throw new IllegalArgumentException("文件根读取授权已撤销");
        }
        var ranked = largest.stream().sorted(ORDER).toList();
        return Map.of("entries", ranked.stream()
                        .map(entry -> Map.of("path", entry.path(), "size", entry.size())).toList(),
                "sizes", ranked.stream().map(Result::size).toList(),
                "scanned", scanned, "skipped", skipped,
                "complete", stopReason.isEmpty() && skipped == 0, "stopReason", stopReason);
    }

    private void visit(Path path, int depth) {
        if (!stopReason.isEmpty()) return;
        if (cancelled || Thread.currentThread().isInterrupted()) {
            stopReason = "cancelled";
            return;
        }
        if (visited >= ENTRY_LIMIT || System.nanoTime() - deadline >= 0) {
            stopReason = "limit";
            return;
        }
        visited++;
        try {
            if (!readable.test(start)) {
                stopReason = "revoked";
                return;
            }
            if (excluded.test(path) || !readable.test(path)
                    || isRedirected(path)) {
                skipped++;
                return;
            }
            var attributes = Files.readAttributes(path, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
            if (attributes.isDirectory() && depth < DEPTH_LIMIT) {
                try (var children = Files.newDirectoryStream(path)) {
                    if (isRedirected(path)) {
                        skipped++;
                        return;
                    }
                    for (Path child : children) {
                        visit(child, depth + 1);
                        if (!stopReason.isEmpty()) break;
                    }
                }
            } else if (attributes.isRegularFile()) {
                scanned++;
                Result entry = new Result(root.relativize(path).toString().replace('\\', '/'), attributes.size());
                if (largest.size() < TOP_COUNT || ORDER.compare(entry, largest.peek()) < 0) {
                    if (largest.size() == TOP_COUNT) largest.remove();
                    largest.add(entry);
                }
            } else {
                skipped++;
            }
        } catch (IOException | DirectoryIteratorException | IllegalArgumentException | SecurityException failure) {
            skipped++;
        }
    }

    private boolean isRedirected(Path path) throws IOException {
        if (LocalVolumeIdentity.isWindows()) {
            int attributes = Kernel32.INSTANCE.GetFileAttributes(path.toString());
            if (attributes == -1 || (attributes & WinNT.FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
                return true;
            }
        }
        return Files.isSymbolicLink(path) || !path.toRealPath().equals(path.toAbsolutePath().normalize());
    }

    private record Result(String path, long size) {}
}
