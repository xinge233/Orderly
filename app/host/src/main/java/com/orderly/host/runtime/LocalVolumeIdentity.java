package com.orderly.host.runtime;

import com.sun.jna.platform.win32.Kernel32;
import com.sun.jna.platform.win32.WinBase;
import com.sun.jna.ptr.IntByReference;

import java.nio.file.Path;
import java.util.Locale;
import java.util.Optional;

/** Resolves stable identity and type information for mounted Windows drives. */
public final class LocalVolumeIdentity {

    private static final int MAX_VOLUME_PATH = 261;

    private LocalVolumeIdentity() {
    }

    public static boolean isWindows() {
        return System.getProperty("os.name", "").toLowerCase(Locale.ROOT).contains("win");
    }

    public static boolean isDriveRoot(Path path) {
        if (path == null) {
            return false;
        }
        String value = path.toAbsolutePath().normalize().toString();
        return value.length() == 3
                && Character.isLetter(value.charAt(0))
                && value.charAt(1) == ':'
                && (value.charAt(2) == '\\' || value.charAt(2) == '/');
    }

    public static int driveType(Path root) {
        if (!isWindows() || !isDriveRoot(root)) {
            return WinBase.DRIVE_UNKNOWN;
        }
        return Kernel32.INSTANCE.GetDriveType(root.toAbsolutePath().normalize().toString());
    }

    public static Optional<String> identityFor(Path root) {
        if (!isWindows() || !isDriveRoot(root)) {
            return Optional.empty();
        }
        String mountPoint = root.toAbsolutePath().normalize().toString();
        char[] volumeName = new char[MAX_VOLUME_PATH];
        if (Kernel32.INSTANCE.GetVolumeNameForVolumeMountPoint(
                mountPoint,
                volumeName,
                volumeName.length
        )) {
            String value = new String(volumeName).replace("\u0000", "").trim();
            if (!value.isEmpty()) {
                return Optional.of("guid:" + value.toLowerCase(Locale.ROOT));
            }
        }
        IntByReference serial = new IntByReference();
        boolean available = Kernel32.INSTANCE.GetVolumeInformation(
                mountPoint,
                null,
                0,
                serial,
                null,
                null,
                null,
                0
        );
        if (available) {
            long unsignedSerial = Integer.toUnsignedLong(serial.getValue());
            return Optional.of(String.format(Locale.ROOT, "serial:%08x", unsignedSerial));
        }
        return Optional.empty();
    }
}
