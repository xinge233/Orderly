package com.orderly.host.moduledata;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ModuleUploadServiceTest {

    @TempDir
    Path temp;

    private ModuleDataService moduleData;
    private ObjectMapper objectMapper;
    private Path stateFile;

    @BeforeEach
    void setUp() {
        moduleData = mock(ModuleDataService.class);
        objectMapper = new ObjectMapper();
        stateFile = temp.resolve("module-uploads.json");
        when(moduleData.stage(anyString(), anyString(), anyString(), any(byte[].class)))
                .thenAnswer(invocation -> new ModuleDataService.ModuleDataAsset(
                        invocation.getArgument(1, String.class),
                        invocation.getArgument(2, String.class),
                        invocation.getArgument(3, byte[].class).length,
                        temp.resolve("staged")
                ));
        when(moduleData.resolve(anyString(), anyString())).thenAnswer(invocation ->
                temp.resolve("workspace").resolve(invocation.getArgument(1, String.class)).normalize()
        );
    }

    @Test
    void stagedUploadIsCancelledWithoutExecutingBusinessAction() throws Exception {
        MutableClock clock = new MutableClock(Instant.parse("2026-11-28T10:00:00Z"));
        ModuleUploadService service = service(clock);
        ModuleUploadService.StagedUpload staged = service.stage(
                "module_materials",
                "uploads/material.md",
                "text/markdown",
                "# 资料".getBytes(StandardCharsets.UTF_8)
        );

        assertThat(staged.expiresAt()).isEqualTo("2026-11-28T10:10:00Z");
        assertThat(Files.readString(stateFile)).contains("uploads/material.md");

        service.cleanup(
                "module_materials",
                "uploads/material.md",
                "module-upload-cancelled",
                "cleanup"
        );

        verify(moduleData).cleanup(
                "module_materials",
                "uploads/material.md",
                "module-upload-cancelled",
                "cleanup"
        );
        assertThat(Files.readString(stateFile)).doesNotContain("uploads/material.md");
    }

    @Test
    void successfulActionConsumptionClearsRegistrationWithoutCleanup() throws Exception {
        ModuleUploadService service = service(
                new MutableClock(Instant.parse("2026-11-28T10:00:00Z"))
        );
        service.stage(
                "module_materials",
                "uploads/material.md",
                "text/markdown",
                "# 资料".getBytes(StandardCharsets.UTF_8)
        );

        service.complete("module_materials", "uploads/material.md");

        verify(moduleData, never()).cleanup(anyString(), anyString(), anyString(), anyString());
        assertThat(Files.readString(stateFile)).doesNotContain("uploads/material.md");
    }

    @Test
    void expiredUploadsAreMovedToTrashAfterRestart() throws Exception {
        MutableClock firstRun = new MutableClock(Instant.parse("2026-11-28T10:00:00Z"));
        service(firstRun).stage(
                "module_materials",
                "uploads/material.md",
                "text/markdown",
                "# 资料".getBytes(StandardCharsets.UTF_8)
        );

        MutableClock secondRun = new MutableClock(Instant.parse("2026-11-28T10:11:00Z"));
        ModuleUploadService restarted = service(secondRun);
        restarted.initialize();

        assertThat(restarted.cleanupExpired()).isEqualTo(1);
        verify(moduleData).cleanup(
                "module_materials",
                "uploads/material.md",
                "module-upload-expired",
                "expiry"
        );
        assertThat(Files.readString(stateFile)).doesNotContain("uploads/material.md");
    }

    @Test
    void corruptedStateStopsStartup() throws Exception {
        Files.writeString(stateFile, """
                {
                  "version": 1,
                  "uploads": [
                    {
                      "moduleId": "module_materials",
                      "uploadPath": "../outside.md",
                      "expiresAt": "2026-11-28T10:10:00Z"
                    }
                  ]
                }
                """);
        ModuleUploadService service = service(
                new MutableClock(Instant.parse("2026-11-28T10:00:00Z"))
        );

        assertThatThrownBy(service::initialize)
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("模块暂存条目字段非法");
    }

    private ModuleUploadService service(Clock clock) {
        return new ModuleUploadService(
                moduleData,
                objectMapper,
                stateFile,
                clock,
                false
        );
    }

    private static final class MutableClock extends Clock {

        private final AtomicReference<Instant> instant;

        private MutableClock(Instant instant) {
            this.instant = new AtomicReference<>(instant);
        }

        @Override
        public ZoneOffset getZone() {
            return ZoneOffset.UTC;
        }

        @Override
        public Clock withZone(java.time.ZoneId zone) {
            return this;
        }

        @Override
        public Instant instant() {
            return instant.get();
        }
    }
}
