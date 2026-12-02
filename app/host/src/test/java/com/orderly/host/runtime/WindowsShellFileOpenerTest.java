package com.orderly.host.runtime;

import com.sun.jna.platform.win32.WinError;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.io.IOException;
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
        List<String> paths = new ArrayList<>();
        WindowsShellFileOpener opener = new WindowsShellFileOpener(path -> {
            paths.add(path);
            return WinError.ERROR_SUCCESS;
        }, this::unexpectedChooser, true);
        Path file = temporaryDirectory.resolve("note.txt").toAbsolutePath().normalize();

        opener.openOrChooseApplication(file);

        assertThat(paths).containsExactly(file.toString());
    }

    @Test
    void windowsShellFailureReturnsTheRealErrorInsteadOfClaimingSuccess() {
        WindowsShellFileOpener opener = new WindowsShellFileOpener(
                path -> WinError.ERROR_ACCESS_DENIED, this::unexpectedChooser, true);

        assertThatThrownBy(() -> opener.openOrChooseApplication(temporaryDirectory.resolve("denied.txt")))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("错误 5")
                .hasMessageContaining("访问被拒绝");
    }

    @ParameterizedTest
    @ValueSource(ints = {WinError.ERROR_NO_ASSOCIATION, WinError.CO_E_APPNOTFOUND})
    void missingAssociationOpensChooserForTheSameFile(int missingAssociation) {
        List<String> defaultPaths = new ArrayList<>();
        List<Path> chooserPaths = new ArrayList<>();
        WindowsShellFileOpener opener = new WindowsShellFileOpener(path -> {
            defaultPaths.add(path);
            return missingAssociation;
        }, chooserPaths::add, true);
        Path copy = temporaryDirectory.resolve("只读 副本.pdf");

        opener.openOrChooseApplication(copy);

        assertThat(defaultPaths).containsExactly(copy.toString());
        assertThat(chooserPaths).containsExactly(copy);
    }

    @Test
    void defaultOnlyOpenStillReportsMissingAssociationWithoutPrompting() {
        WindowsShellFileOpener opener = new WindowsShellFileOpener(
                path -> WinError.ERROR_NO_ASSOCIATION, this::unexpectedChooser, true);

        assertThatThrownBy(() -> opener.open(temporaryDirectory.resolve("copy.pdf")))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("没有可用的文件关联");
    }

    @Test
    void chooserFailureIsReported() {
        WindowsShellFileOpener opener = new WindowsShellFileOpener(path -> WinError.ERROR_NO_ASSOCIATION, file -> {
            throw new IOException("chooser unavailable");
        }, true);

        assertThatThrownBy(() -> opener.openOrChooseApplication(temporaryDirectory.resolve("copy.pdf")))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("打开方式选择器请求失败")
                .hasCauseInstanceOf(IOException.class);
    }

    @Test
    void shellInvocationErrorsAreNotReportedAsSuccessfulOpen() {
        WindowsShellFileOpener opener = new WindowsShellFileOpener(path -> {
            throw new IllegalStateException("native failure");
        }, this::unexpectedChooser, true);

        assertThatThrownBy(() -> opener.open(temporaryDirectory.resolve("missing.txt")))
                .isInstanceOf(IllegalStateException.class)
                .hasMessageContaining("ShellExecuteEx 调用失败")
                .hasCauseInstanceOf(IllegalStateException.class);
    }

    private void unexpectedChooser(Path file) {
        throw new AssertionError("不应打开应用选择器：" + file);
    }
}
