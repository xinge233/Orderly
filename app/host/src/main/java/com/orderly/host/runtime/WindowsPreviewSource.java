package com.orderly.host.runtime;

import com.sun.jna.platform.win32.Kernel32;
import com.sun.jna.platform.win32.WinBase;
import com.sun.jna.platform.win32.WinDef;
import com.sun.jna.platform.win32.WinNT;

import java.io.IOException;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

/** 在 Windows 复制期间保留从卷根到源文件的句柄，阻止路径被替换或改成重解析点。 */
final class WindowsPreviewSource implements AutoCloseable {
    private final List<WinNT.HANDLE> handles = new ArrayList<>();

    static WindowsPreviewSource lock(Path source) throws IOException {
        return lock(source, WinNT.FILE_SHARE_READ);
    }

    static WindowsPreviewSource lockDirectory(Path directory) throws IOException {
        return lock(directory, WinNT.FILE_SHARE_READ | WinNT.FILE_SHARE_WRITE);
    }

    private static WindowsPreviewSource lock(Path source, int shareMode) throws IOException {
        WindowsPreviewSource locked = new WindowsPreviewSource();
        try {
            Path component = source.getRoot();
            locked.open(component, shareMode);
            for (Path name : source) {
                component = component.resolve(name);
                locked.open(component, shareMode);
            }
            return locked;
        } catch (IOException | RuntimeException exception) {
            locked.close();
            throw exception;
        }
    }

    private void open(Path path, int shareMode) throws IOException {
        Kernel32 windows = Kernel32.INSTANCE;
        WinNT.HANDLE handle = windows.CreateFile(
                path.toString(), WinNT.FILE_READ_DATA | WinNT.FILE_READ_ATTRIBUTES, shareMode, null,
                WinNT.OPEN_EXISTING, WinNT.FILE_FLAG_BACKUP_SEMANTICS | WinNT.FILE_FLAG_OPEN_REPARSE_POINT, null
        );
        if (WinBase.INVALID_HANDLE_VALUE.equals(handle)) {
            throw new IOException("无法锁定源文件路径（Windows 错误 " + windows.GetLastError() + "）");
        }
        handles.add(handle);
        var attributes = new WinBase.FILE_ATTRIBUTE_TAG_INFO();
        if (!windows.GetFileInformationByHandleEx(handle, WinBase.FileAttributeTagInfo,
                attributes.getPointer(), new WinDef.DWORD(attributes.size()))) {
            throw new IOException("无法检查源文件路径（Windows 错误 " + windows.GetLastError() + "）");
        }
        attributes.read();
        if ((attributes.FileAttributes & WinNT.FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
            throw new IOException("源文件路径包含重解析点");
        }
    }

    /** JDK 在 Windows 可不提供 BasicFileAttributes.fileKey；用已锁定句柄获取卷号和文件 ID。 */
    String objectKey() throws IOException {
        var id = new WinBase.FILE_ID_INFO();
        if (!Kernel32.INSTANCE.GetFileInformationByHandleEx(handles.getLast(), WinBase.FileIdInfo,
                id.getPointer(), new WinDef.DWORD(id.size()))) {
            throw new IOException("无法核对本机文件身份");
        }
        return java.util.HexFormat.of().formatHex(id.getPointer().getByteArray(0, id.size()));
    }

    @Override
    public void close() {
        for (WinNT.HANDLE handle : handles.reversed()) {
            Kernel32.INSTANCE.CloseHandle(handle);
        }
    }
}
