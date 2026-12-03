package com.orderly.host.runtime;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.orderly.host.contract.OutputSchemaValidator;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.io.ClassPathResource;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.util.ArrayList;
import java.util.List;

/** Persists file browser references without resolving paths or checking active grants. */
@Component
public class FileBrowserShortcutsService {

    private final Path stateFile;
    private final ObjectMapper objectMapper;
    private final JsonNode contract;

    public FileBrowserShortcutsService(
            @Value("${orderly.data-dir:.orderly-data}") String dataDirectory,
            ObjectMapper objectMapper
    ) throws IOException {
        this.stateFile = Path.of(dataDirectory).toAbsolutePath().normalize()
                .resolve("file-browser-shortcuts.json");
        this.objectMapper = objectMapper;
        try (var input = new ClassPathResource("contracts/file-browser-shortcuts.schema.json").getInputStream()) {
            this.contract = objectMapper.readTree(input);
        }
    }

    public synchronized Shortcuts current() {
        if (Files.notExists(stateFile)) {
            return new Shortcuts(List.of());
        }
        try {
            return parse(objectMapper.readTree(stateFile.toFile()));
        } catch (IOException | IllegalArgumentException exception) {
            throw new IllegalStateException("读取文件浏览器快捷项失败", exception);
        }
    }

    public synchronized Shortcuts save(JsonNode request) {
        Shortcuts replacement = parse(request);
        try {
            Files.createDirectories(stateFile.getParent());
            Path temporary = stateFile.resolveSibling(stateFile.getFileName() + ".tmp");
            objectMapper.writerWithDefaultPrettyPrinter().writeValue(temporary.toFile(), replacement);
            try {
                Files.move(temporary, stateFile, StandardCopyOption.REPLACE_EXISTING,
                        StandardCopyOption.ATOMIC_MOVE);
            } catch (AtomicMoveNotSupportedException exception) {
                Files.move(temporary, stateFile, StandardCopyOption.REPLACE_EXISTING);
            }
            return replacement;
        } catch (IOException exception) {
            throw new IllegalStateException("保存文件浏览器快捷项失败", exception);
        }
    }

    private Shortcuts parse(JsonNode value) {
        OutputSchemaValidator.validateHostPayload(contract, value);
        List<Shortcut> shortcuts = new ArrayList<>();
        for (JsonNode entry : value.get("shortcuts")) {
            shortcuts.add(new Shortcut(
                    entry.get("rootId").textValue(),
                    entry.get("path").textValue().replace('\\', '/'),
                    entry.get("name").textValue(),
                    entry.get("directory").booleanValue(),
                    entry.get("side").textValue()
            ));
        }
        return new Shortcuts(List.copyOf(shortcuts));
    }

    public record Shortcuts(List<Shortcut> shortcuts) {
    }

    public record Shortcut(String rootId, String path, String name, boolean directory, String side) {
    }
}
