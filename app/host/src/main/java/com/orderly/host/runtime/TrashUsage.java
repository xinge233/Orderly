package com.orderly.host.runtime;

import java.util.List;

/** Local read-only usage of the project recycle bin. */
public record TrashUsage(List<Volume> volumes, List<Entry> entries) {
    public static long defaultThreshold(long totalBytes) {
        return Math.min(totalBytes / 20, 20L * 1024 * 1024 * 1024);
    }

    public record Volume(String id, String label, Long thresholdBytes, long measuredBytes, boolean complete) {}

    public record Entry(String id, String volumeId, String name, String removedAt, Long bytes, boolean directory) {}
}
