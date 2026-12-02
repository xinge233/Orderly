package com.orderly.host.runtime;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class WindowsShellFileOpenerTest {

    @TempDir
    Path temporaryDirectory;

    @Test
    void windowsOpenPassesTheValidatedFileAsOneShellArgument() {
        List<String> invokedPaths = new ArrayList<>();
        WindowsShellFileOpener opener = new WindowsShellFileOpener(path -> {
            invokedPaths.add(path);
            return 42L;
        }, true);
        Path file = temporaryDirectory.resolve("note.txt").toAbsolutePath().normalize();

        opener.open(file);

        assertThat(invokedPaths).containsExactly(file.toString());
    }

    @Test
    void windowsShellFailureReturnsTheRealErrorInsteadOfClaimingSuccess() {
        WindowsShellFileOpener opener = new WindowsShellFileOpener(path -> 5L, true);

        assertThatThrownBy(() -> opener.open(temporaryDirectory.resolve("denied.txt")))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("ShellExecute 返回码 5")
                .hasMessageContaining("访问被拒绝");
    }

    @Test
    void shellInvocationErrorsAreNotReportedAsSuccessfulOpen() {
        WindowsShellFileOpener opener = new WindowsShellFileOpener(path -> {
            throw new IllegalStateException("native failure");
        }, true);

        assertThatThrownBy(() -> opener.open(temporaryDirectory.resolve("missing.txt")))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("ShellExecute 调用失败")
                .hasCauseInstanceOf(IllegalStateException.class);
    }
}
