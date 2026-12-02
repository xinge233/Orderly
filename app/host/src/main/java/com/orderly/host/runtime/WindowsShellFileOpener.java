package com.orderly.host.runtime;

import com.sun.jna.platform.win32.Shell32;
import com.sun.jna.platform.win32.WinDef;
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
 * {@link Desktop#isDesktopSupported()}。这里直接调用 ShellExecuteW，让 Windows
 * 使用用户配置的文件关联；文件路径仍由调用方先行完成授权和边界校验。</p>
 */
@Component
public final class WindowsShellFileOpener implements SystemFileOpener {

    private static final long SHELL_EXECUTE_MIN_SUCCESS = 32L;

    @FunctionalInterface
    interface ShellExecuteInvoker {
        long open(String path);
    }

    private final ShellExecuteInvoker shellExecute;
    private final boolean windows;

    public WindowsShellFileOpener() {
        this(WindowsShellFileOpener::invokeShellExecute, isWindows());
    }

    WindowsShellFileOpener(ShellExecuteInvoker shellExecute, boolean windows) {
        this.shellExecute = shellExecute;
        this.windows = windows;
    }

    @Override
    public void open(Path file) {
        Path normalized = file.toAbsolutePath().normalize();
        if (windows) {
            openWithWindowsShell(normalized);
            return;
        }
        openWithDesktop(normalized);
    }

    private void openWithWindowsShell(Path file) {
        long result;
        try {
            result = shellExecute.open(file.toString());
        } catch (RuntimeException | LinkageError exception) {
            throw new IllegalStateException("Windows ShellExecute 调用失败", exception);
        }
        if (result <= SHELL_EXECUTE_MIN_SUCCESS) {
            throw new IllegalStateException(
                    "Windows 默认应用打开失败（ShellExecute 返回码 "
                            + result
                            + "："
                            + shellError(result)
                            + "）"
            );
        }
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

    private static long invokeShellExecute(String path) {
        WinDef.INT_PTR result = Shell32.INSTANCE.ShellExecute(
                null,
                "open",
                path,
                null,
                null,
                WinUser.SW_SHOWNORMAL
        );
        return result == null ? 0L : result.longValue();
    }

    private static String shellError(long code) {
        return switch ((int) code) {
            case 0 -> "系统资源不足";
            case 2 -> "文件不存在";
            case 3 -> "路径不存在";
            case 5 -> "访问被拒绝";
            case 26 -> "文件共享冲突";
            case 27 -> "文件关联不完整";
            case 28 -> "操作超时";
            case 29 -> "文件关联无效";
            case 30 -> "文件正在使用";
            case 31 -> "没有可用的文件关联";
            case 32 -> "未找到 Shell 动态库";
            default -> "未知 Shell 错误";
        };
    }

    private static boolean isWindows() {
        return System.getProperty("os.name", "")
                .toLowerCase(Locale.ROOT)
                .contains("win");
    }
}
