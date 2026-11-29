package com.orderly.host.runtime;

import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PostConstruct;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.Objects;
import java.util.regex.Pattern;

/** Persists only the last opaque volume identity and relative folder path. */
@Component
public class FileBrowserLocationService {

    private static final Pattern VOLUME_ID = Pattern.compile(
            "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"
    );

    private final Path stateFile;
    private final ObjectMapper objectMapper;
    private FileBrowserLocation location = FileBrowserLocation.empty();

    public FileBrowserLocationService(
            @Value("${orderly.data-dir:.orderly-data}") String dataDirectory,
            ObjectMapper objectMapper
    ) {
        this.stateFile = Path.of(dataDirectory).toAbsolutePath().normalize()
                .resolve("file-browser-location.json");
        this.objectMapper = objectMapper;
    }

    @PostConstruct
    public synchronized void initialize() {
        if (!Files.exists(stateFile)) {
            return;
        }
        try {
            FileBrowserLocation loaded = objectMapper.readValue(stateFile.toFile(), FileBrowserLocation.class);
            this.location = normalize(loaded);
        } catch (IOException | RuntimeException exception) {
            throw new IllegalStateException("读取文件浏览器上次位置失败", exception);
        }
    }

    public synchronized FileBrowserLocation current() {
        return location;
    }

    public synchronized FileBrowserLocation save(FileBrowserLocation value) {
        FileBrowserLocation normalized = normalize(value);
        try {
            Files.createDirectories(stateFile.getParent());
            Path temporary = stateFile.resolveSibling(stateFile.getFileName() + ".tmp");
            objectMapper.writerWithDefaultPrettyPrinter().writeValue(temporary.toFile(), normalized);
            try {
                Files.move(temporary, stateFile, StandardCopyOption.REPLACE_EXISTING,
                        StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException exception) {
                Files.move(temporary, stateFile, StandardCopyOption.REPLACE_EXISTING);
            }
            this.location = normalized;
            return normalized;
        } catch (IOException exception) {
            throw new IllegalStateException("保存文件浏览器位置失败", exception);
        }
    }

    public synchronized void clear() {
        save(FileBrowserLocation.empty());
    }

    private FileBrowserLocation normalize(FileBrowserLocation value) {
        if (value == null) {
            return FileBrowserLocation.empty();
        }
        String volumeId = Objects.requireNonNullElse(value.volumeId(), "").trim().toLowerCase();
        String relativePath = Objects.requireNonNullElse(value.path(), "").trim()
                .replace('\\', '/')
                .replaceAll("/+", "/");
        while (relativePath.startsWith("/")) {
            relativePath = relativePath.substring(1);
        }
        if (volumeId.isEmpty() && relativePath.isEmpty()) {
            return FileBrowserLocation.empty();
        }
        if (!VOLUME_ID.matcher(volumeId).matches()) {
            throw new IllegalArgumentException("上次位置包含无效卷标识");
        }
        boolean unsafeSegment = java.util.Arrays.stream(relativePath.split("/"))
                .anyMatch(segment -> segment.equals(".") || segment.equals(".."));
        if (relativePath.length() > 2048 || relativePath.contains("\u0000")
                || relativePath.matches("(?i)^[a-z]:.*") || unsafeSegment) {
            throw new IllegalArgumentException("上次位置必须是不越界的根内相对路径");
        }
        return new FileBrowserLocation(volumeId, relativePath);
    }

    public record FileBrowserLocation(String volumeId, String path) {
        public static FileBrowserLocation empty() {
            return new FileBrowserLocation("", "");
        }
    }
}
