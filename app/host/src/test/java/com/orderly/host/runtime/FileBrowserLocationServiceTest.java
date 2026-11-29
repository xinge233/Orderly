package com.orderly.host.runtime;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Path;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class FileBrowserLocationServiceTest {

    @TempDir
    Path temporaryDirectory;

    @Test
    void persistsOnlyOpaqueVolumeIdAndRelativePath() throws Exception {
        String data = temporaryDirectory.resolve("data").toString();
        String volumeId = "bc23c214-ef67-3eb8-a5eb-c11ec4b9b169";
        FileBrowserLocationService first = new FileBrowserLocationService(data, new ObjectMapper());
        first.initialize();

        first.save(new FileBrowserLocationService.FileBrowserLocation(volumeId, "Users\\example\\Docs"));

        FileBrowserLocationService restored = new FileBrowserLocationService(data, new ObjectMapper());
        restored.initialize();
        assertThat(restored.current().volumeId()).isEqualTo(volumeId);
        assertThat(restored.current().path()).isEqualTo("Users/example/Docs");
    }

    @Test
    void rejectsAbsoluteAndTraversalLocations() throws Exception {
        FileBrowserLocationService service = new FileBrowserLocationService(
                temporaryDirectory.resolve("data").toString(),
                new ObjectMapper()
        );
        service.initialize();
        String volumeId = "bc23c214-ef67-3eb8-a5eb-c11ec4b9b169";

        assertThatThrownBy(() -> service.save(
                new FileBrowserLocationService.FileBrowserLocation(volumeId, "C:/Users")
        )).isInstanceOf(IllegalArgumentException.class);
        assertThatThrownBy(() -> service.save(
                new FileBrowserLocationService.FileBrowserLocation(volumeId, "Users/../Secrets")
        )).isInstanceOf(IllegalArgumentException.class);
    }
}
