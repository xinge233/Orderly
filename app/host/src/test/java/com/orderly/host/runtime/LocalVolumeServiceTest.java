package com.orderly.host.runtime;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Path;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.junit.jupiter.api.Assumptions.assumeTrue;

class LocalVolumeServiceTest {

    @TempDir
    Path temporaryDirectory;

    @Test
    void listsLocalVolumesWithoutMountPathsAndPersistsReadOnlyAuthorization() throws Exception {
        assumeTrue(LocalVolumeIdentity.isWindows());
        ObjectMapper mapper = new ObjectMapper();
        String data = temporaryDirectory.resolve("data").toString();
        WorkspaceRuntime runtime = new WorkspaceRuntime(data, mapper);
        runtime.initialize();
        LocalVolumeService service = new LocalVolumeService(runtime);

        List<LocalVolumeService.LocalVolume> volumes = service.list();
        assumeTrue(!volumes.isEmpty());
        LocalVolumeService.LocalVolume volume = volumes.getFirst();
        String json = mapper.writeValueAsString(volumes);

        assertThat(volume.id()).matches("^[0-9a-f-]{36}$");
        assertThat(volume.driveLetter()).matches("^[A-Z]:$");
        assertThat(json).doesNotContain("path", volume.driveLetter() + "\\\\");

        var root = service.authorizeReadOnly(volume.id());
        assertThat(root.read()).isTrue();
        assertThat(root.write()).isFalse();
        assertThat(root.delete()).isFalse();

        WorkspaceRuntime restored = new WorkspaceRuntime(data, mapper);
        restored.initialize();
        assertThat(restored.listFileRoots())
                .extracting(entry -> entry.id())
                .contains(root.id());
    }

    @Test
    void sessionOpenDoesNotPersistUntilRemembered() throws Exception {
        assumeTrue(LocalVolumeIdentity.isWindows());
        ObjectMapper mapper = new ObjectMapper();
        String data = temporaryDirectory.resolve("session-data").toString();
        WorkspaceRuntime runtime = new WorkspaceRuntime(data, mapper);
        runtime.initialize();
        LocalVolumeService service = new LocalVolumeService(runtime);

        List<LocalVolumeService.LocalVolume> volumes = service.list();
        assumeTrue(!volumes.isEmpty());
        LocalVolumeService.LocalVolume volume = volumes.getFirst();

        var root = service.authorizeSessionReadOnly(volume.id());
        assertThat(root.read()).isTrue();
        assertThat(root.write()).isFalse();
        assertThat(root.delete()).isFalse();
        assertThat(service.persistent(root.id())).isFalse();
        assertThat(mapper.readTree(
                java.nio.file.Files.readString(
                        Path.of(data).resolve("file-roots.json")
                )
        ).isEmpty()).isTrue();

        service.persistReadOnly(root.id());
        assertThat(service.persistent(root.id())).isTrue();

        WorkspaceRuntime restored = new WorkspaceRuntime(data, mapper);
        restored.initialize();
        assertThat(restored.listFileRoots())
                .extracting(entry -> entry.id())
                .contains(root.id());
    }
}
