package com.orderly.host.runtime;

import com.sun.jna.Platform;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.DigestOutputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.HexFormat;
import java.util.List;
import java.util.function.Predicate;

/** Copies only regular trees and records the published tree for safe rollback. */
final class FileCopyTree {
    private FileCopyTree() {}

    static WindowsPreviewSource lockDirectory(Path directory) throws IOException {
        return lock(directory, true);
    }

    private static WindowsPreviewSource lock(Path path, boolean allowChildWrites) throws IOException {
        if (Platform.isWindows()) {
            return allowChildWrites ? WindowsPreviewSource.lockDirectory(path) : WindowsPreviewSource.lock(path);
        }
        if (!path.equals(path.toRealPath())) {
            throw new IOException("复制路径包含链接");
        }
        return null;
    }

    static void copy(Path source, Path target, Predicate<Path> isProtected) throws IOException {
        if (isProtected.test(source)) {
            throw new IOException("无法复制受保护的内容");
        }
        try (var ignored = lock(source, false)) {
            BasicFileAttributes attributes = attributes(source);
            if (attributes.isDirectory()) {
                Files.createDirectory(target);
                for (Path child : children(source)) {
                    copy(child, target.resolve(child.getFileName()), isProtected);
                }
                return;
            }
            try (InputStream input = Files.newInputStream(source, LinkOption.NOFOLLOW_LINKS);
                 OutputStream output = Files.newOutputStream(target, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE)) {
                input.transferTo(output);
            }
        }
    }

    static void publish(Path stage, Path target) throws IOException {
        Files.move(stage, target);
    }

    static String identity(Path root) throws IOException {
        MessageDigest digest;
        try {
            digest = MessageDigest.getInstance("SHA-256");
        } catch (NoSuchAlgorithmException exception) {
            throw new IllegalStateException(exception);
        }
        try (var output = new DigestOutputStream(OutputStream.nullOutputStream(), digest)) {
            digestTree(root, root, output);
        }
        return HexFormat.of().formatHex(digest.digest());
    }

    private static void digestTree(Path root, Path path, OutputStream output) throws IOException {
        try (var ignored = lock(path, false)) {
            BasicFileAttributes attributes = attributes(path);
            String metadata = "%s\0%s\0%s\0%s\0%s\0%s\0".formatted(root.relativize(path),
                    attributes.fileKey(), attributes.creationTime(), attributes.lastModifiedTime(),
                    attributes.size(), attributes.isDirectory());
            output.write(metadata.getBytes(StandardCharsets.UTF_8));
            if (attributes.isDirectory()) {
                for (Path child : children(path)) {
                    digestTree(root, child, output);
                }
            } else {
                try (InputStream input = Files.newInputStream(path, LinkOption.NOFOLLOW_LINKS)) {
                    input.transferTo(output);
                }
            }
        }
    }

    private static BasicFileAttributes attributes(Path path) throws IOException {
        BasicFileAttributes attributes = Files.readAttributes(path, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS);
        if (!attributes.isDirectory() && !attributes.isRegularFile()) {
            throw new IOException("复制仅支持普通文件或目录");
        }
        return attributes;
    }

    private static List<Path> children(Path directory) throws IOException {
        try (var files = Files.list(directory)) {
            return files.sorted().toList();
        }
    }
}
