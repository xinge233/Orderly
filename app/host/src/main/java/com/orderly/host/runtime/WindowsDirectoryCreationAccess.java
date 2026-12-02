package com.orderly.host.runtime;

import com.sun.jna.platform.win32.Kernel32;
import com.sun.jna.platform.win32.WinBase;
import com.sun.jna.platform.win32.WinError;
import com.sun.jna.platform.win32.WinNT;

import java.nio.file.Path;

final class WindowsDirectoryCreationAccess {
    private WindowsDirectoryCreationAccess() {}

    static void check(Path directory, boolean folder) {
        Kernel32 windows = Kernel32.INSTANCE;
        // On directories, FILE_WRITE_DATA is FILE_ADD_FILE and FILE_APPEND_DATA is FILE_ADD_SUBDIRECTORY.
        int access = folder ? WinNT.FILE_APPEND_DATA : WinNT.FILE_WRITE_DATA;
        WinNT.HANDLE handle = windows.CreateFile(directory.toString(), access,
                WinNT.FILE_SHARE_READ | WinNT.FILE_SHARE_WRITE | WinNT.FILE_SHARE_DELETE, null,
                WinNT.OPEN_EXISTING, WinNT.FILE_FLAG_BACKUP_SEMANTICS | WinNT.FILE_FLAG_OPEN_REPARSE_POINT, null);
        if (!WinBase.INVALID_HANDLE_VALUE.equals(handle)) {
            windows.CloseHandle(handle);
            return;
        }
        int error = windows.GetLastError();
        throw new IllegalArgumentException(switch (error) {
            case WinError.ERROR_ELEVATION_REQUIRED -> "当前目录需要管理员权限才能新建项目";
            case WinError.ERROR_ACCESS_DENIED -> "当前账户没有在此目录新建项目的权限";
            case WinError.ERROR_WRITE_PROTECT -> "当前磁盘为只读，无法新建项目";
            default -> "无法检查当前目录的新建权限（Windows 错误 " + error + "）";
        });
    }
}
