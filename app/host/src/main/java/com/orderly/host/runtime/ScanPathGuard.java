package com.orderly.host.runtime;

import com.sun.jna.platform.win32.Kernel32;
import com.sun.jna.platform.win32.WinNT;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

/** 递归扫描共享的链接检查：重解析点或无法确认的位置均不跟随。 */
final class ScanPathGuard {
    private ScanPathGuard() {}

    static boolean isRedirected(Path path) throws IOException {
        if (LocalVolumeIdentity.isWindows()) {
            int attributes = Kernel32.INSTANCE.GetFileAttributes(path.toString());
            if (attributes == -1 || (attributes & WinNT.FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
                return true;
            }
        }
        return Files.isSymbolicLink(path) || !path.toRealPath().equals(path.toAbsolutePath().normalize());
    }
}
