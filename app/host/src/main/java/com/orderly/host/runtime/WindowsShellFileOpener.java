package com.orderly.host.runtime;

import com.sun.jna.platform.win32.Kernel32;
import com.sun.jna.platform.win32.Shell32;
import com.sun.jna.platform.win32.ShellAPI;
import com.sun.jna.platform.win32.WinError;
import com.sun.jna.platform.win32.WinUser;
import org.springframework.stereotype.Component;

import java.awt.Desktop;
import java.io.IOException;
import java.nio.file.Path;
import java.util.Locale;

/**
 * 使用 Windows Shell 打开文件，非 Windows 环境回退到 AWT Desktop。
 *
 * <p>Spring Boot 默认把宿主进程设为 headless，因此 Windows 主路径不能依赖
 * {@link Desktop#isDesktopSupported()}。这里调用 ShellExecuteEx，让 Windows
 * 使用用户配置的文件关联；文件路径仍由调用方先行完成授权和边界校验。</p>
 */
@Component
public final class WindowsShellFileOpener implements SystemFileOpener {

    private static final int SEE_MASK_FLAG_NO_UI = 0x00000400;

    @FunctionalInterface
    interface ShellExecuteInvoker {
        int open(String path);
    }

    @FunctionalInterface
    interface ApplicationChooser {
        void show(Path file) throws IOException;
    }

    private final ShellExecuteInvoker shellExecute;
    private final ApplicationChooser applicationChooser;
    private final boolean windows;

    public WindowsShellFileOpener() {
        this(WindowsShellFileOpener::invokeShellExecute, WindowsShellFileOpener::requestApplicationChooser, isWindows());
    }

    WindowsShellFileOpener(ShellExecuteInvoker shellExecute, ApplicationChooser applicationChooser, boolean windows) {
        this.shellExecute = shellExecute;
        this.applicationChooser = applicationChooser;
        this.windows = windows;
    }

    @Override
    public void open(Path file) {
        open(file, false);
    }

    @Override
    public void openOrChooseApplication(Path file) {
        open(file, true);
    }

    private void open(Path file, boolean chooseIfUnassociated) {
        Path normalized = file.toAbsolutePath().normalize();
        if (!windows) {
            openWithDesktop(normalized);
            return;
        }
        int result = execute(normalized);
        boolean noAssociation = result == WinError.ERROR_NO_ASSOCIATION || result == WinError.CO_E_APPNOTFOUND;
        if (chooseIfUnassociated && noAssociation) {
            try {
                applicationChooser.show(normalized);
            } catch (IOException exception) {
                throw new IllegalStateException("打开方式选择器请求失败", exception);
            }
            return;
        }
        if (result != WinError.ERROR_SUCCESS) {
            throw new IllegalStateException(
                    "Windows 默认应用请求失败（错误 " + result + "：" + shellError(result) + "）");
        }
    }

    private int execute(Path file) {
        try {
            return shellExecute.open(file.toString());
        } catch (RuntimeException | LinkageError exception) {
            throw new IllegalStateException("Windows ShellExecuteEx 调用失败", exception);
        }
    }

    static void requestApplicationChooser(Path file) throws IOException {
        String systemRoot = System.getenv("SystemRoot");
        if (systemRoot == null || systemRoot.isBlank()) {
            throw new IOException("找不到 Windows 系统目录");
        }
        Path launcher = Path.of(systemRoot, "System32", "rundll32.exe");
        new ProcessBuilder(launcher.toString(), "shell32.dll,OpenAs_RunDLL", file.toString()).start();
    }

    private void openWithDesktop(Path file) {
        if (!Desktop.isDesktopSupported()) {
            throw new IllegalStateException("当前系统不支持桌面默认应用打开");
        }
        try {
            Desktop.getDesktop().open(file.toFile());
        } catch (IOException | UnsupportedOperationException exception) {
            throw new IllegalStateException("默认应用打开文件失败", exception);
        }
    }

    private static int invokeShellExecute(String path) {
        Shell32 shell = Shell32.INSTANCE;
        Kernel32 kernel = Kernel32.INSTANCE;
        var request = new ShellAPI.SHELLEXECUTEINFO();
        request.fMask = SEE_MASK_FLAG_NO_UI;
        request.lpVerb = "open";
        request.lpFile = path;
        request.nShow = WinUser.SW_SHOWNORMAL;
        if (shell.ShellExecuteEx(request)) {
            return WinError.ERROR_SUCCESS;
        }
        int error = kernel.GetLastError();
        return error == WinError.ERROR_SUCCESS ? WinError.ERROR_GEN_FAILURE : error;
    }

    private static String shellError(int code) {
        return switch (code) {
            case WinError.ERROR_FILE_NOT_FOUND -> "文件不存在";
            case WinError.ERROR_PATH_NOT_FOUND -> "路径不存在";
            case WinError.ERROR_ACCESS_DENIED -> "访问被拒绝";
            case WinError.ERROR_SHARING_VIOLATION -> "文件共享冲突";
            case WinError.ERROR_NO_ASSOCIATION, WinError.CO_E_APPNOTFOUND -> "没有可用的文件关联";
            case WinError.ERROR_CANCELLED -> "用户已取消操作";
            default -> "系统无法打开此文件";
        };
    }

    private static boolean isWindows() {
        return System.getProperty("os.name", "")
                .toLowerCase(Locale.ROOT)
                .contains("win");
    }
}
