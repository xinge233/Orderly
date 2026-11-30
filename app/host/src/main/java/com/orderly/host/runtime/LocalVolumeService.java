package com.orderly.host.runtime;

import com.orderly.kernel.AuthorizedFileRoot;
import com.sun.jna.platform.win32.WinBase;
import org.springframework.stereotype.Component;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.Optional;
import java.util.UUID;

/** Lists local Windows drives and grants persistent read-only roots by volume identity. */
@Component
public class LocalVolumeService {

    private final WorkspaceRuntime runtime;

    public LocalVolumeService(WorkspaceRuntime runtime) {
        this.runtime = runtime;
    }

    public List<LocalVolume> list() {
        if (!LocalVolumeIdentity.isWindows()) {
            return List.of();
        }
        return Arrays.stream(File.listRoots())
                .map(File::toPath)
                .filter(LocalVolumeIdentity::isDriveRoot)
                .filter(this::isSupportedDrive)
                .map(this::volume)
                .flatMap(java.util.Optional::stream)
                .sorted(Comparator.comparing(LocalVolume::driveLetter))
                .toList();
    }

    /**
     * 仅为当前宿主进程授权只读访问；重启后不会保留。
     */
    public AuthorizedFileRoot authorizeSessionReadOnly(String volumeId) {
        LocalVolume volume = requireVolume(volumeId);
        Path root = Path.of(volume.driveLetter() + "\\");
        String identity = LocalVolumeIdentity.identityFor(root)
                .orElseThrow(() -> new IllegalStateException("无法读取本地磁盘卷标识"));
        return runtime.authorizeSessionFileVolume(root.toString(), volume.displayName(), identity);
    }

    /**
     * 持久记住一个本地磁盘的只读授权。
     */
    public AuthorizedFileRoot authorizeReadOnly(String volumeId) {
        LocalVolume volume = requireVolume(volumeId);
        Path root = Path.of(volume.driveLetter() + "\\");
        String identity = LocalVolumeIdentity.identityFor(root)
                .orElseThrow(() -> new IllegalStateException("无法读取本地磁盘卷标识"));
        return runtime.authorizeFileVolume(root.toString(), volume.displayName(), identity, false, false);
    }

    /** 把当前会话中的磁盘根提升为持久只读授权。 */
    public AuthorizedFileRoot persistReadOnly(String rootId) {
        return runtime.persistSessionFileRoot(rootId);
    }

    /** 判断文件根是否已写入持久授权清单。 */
    public boolean persistent(String rootId) {
        return runtime.isPersistentFileRoot(rootId);
    }

    private LocalVolume requireVolume(String volumeId) {
        LocalVolume volume = list().stream()
                .filter(candidate -> candidate.id().equals(volumeId))
                .findFirst()
                .orElseThrow(() -> new IllegalArgumentException("本地磁盘不存在、已断开或不属于支持类型"));
        return volume;
    }

    public String volumeIdForIdentity(String identity) {
        String value = Objects.requireNonNullElse(identity, "").trim();
        if (value.isEmpty()) return "";
        return UUID.nameUUIDFromBytes(value.getBytes(StandardCharsets.UTF_8)).toString();
    }

    private boolean isSupportedDrive(Path root) {
        int type = LocalVolumeIdentity.driveType(root);
        return type == WinBase.DRIVE_FIXED || type == WinBase.DRIVE_REMOVABLE;
    }

    private java.util.Optional<LocalVolume> volume(Path root) {
        String driveLetter = root.toString().substring(0, 2).toUpperCase(Locale.ROOT);
        try {
            if (!Files.isDirectory(root) || !Files.isReadable(root)) {
                return java.util.Optional.empty();
            }
            String identity = LocalVolumeIdentity.identityFor(root).orElse("");
            if (identity.isEmpty()) {
                return java.util.Optional.empty();
            }
            String volumeId = UUID.nameUUIDFromBytes(
                    identity.getBytes(StandardCharsets.UTF_8)
            ).toString();
            var store = Files.getFileStore(root);
            String label = Objects.requireNonNullElse(store.name(), "").trim();
            boolean removable = LocalVolumeIdentity.driveType(root) == WinBase.DRIVE_REMOVABLE;
            boolean systemVolume = driveLetter.equalsIgnoreCase(
                    Objects.requireNonNullElse(System.getenv("SystemDrive"), "")
            );
            String typeLabel = systemVolume ? "系统磁盘" : removable ? "可移动磁盘" : "本地磁盘";
            String displayName = (label.isEmpty() ? typeLabel : label) + " (" + driveLetter + ")";
            AuthorizedFileRoot authorized = runtime.findFileRootForVolume(identity).orElse(null);
            boolean persistent = authorized != null
                    && runtime.volumeIdentityForRoot(authorized.id()).isPresent();
            return Optional.of(new LocalVolume(
                    volumeId,
                    label,
                    driveLetter,
                    displayName,
                    removable,
                    systemVolume,
                    store.type(),
                    store.getTotalSpace(),
                    store.getUsableSpace(),
                    authorized != null,
                    authorized == null ? "" : authorized.id(),
                    persistent
            ));
        } catch (IOException | RuntimeException exception) {
            return Optional.empty();
        }
    }

    /** Safe volume metadata returned to local UI; mount paths never leave the host. */
    public record LocalVolume(
            String id,
            String label,
            String driveLetter,
            String displayName,
            boolean removable,
            boolean systemVolume,
            String fileSystem,
            long totalSpace,
            long usableSpace,
            boolean authorized,
            String rootId,
            boolean persistent
    ) {
    }
}
