package com.orderly.kernel;

import java.util.Objects;

/**
 * 模块为一次本地原件传递声明的只读约束；不作为模型参数、日志或执行凭据。
 * managedSource 是导出时经模块记录解析的自有相对路径；导入不接受任意来源路径。
 */
public record OriginalTransfer(
        Direction direction, String rootId, String path, String managedSource, String revision,
        String label, String peerModule, String peerInterface
) {
    public enum Direction { IMPORT, EXPORT }

    public OriginalTransfer {
        Objects.requireNonNull(direction);
        if (rootId == null || rootId.isBlank() || path == null || path.isBlank()
                || label == null || label.isBlank() || peerModule == null || peerModule.isBlank()
                || peerInterface == null || peerInterface.isBlank()) {
            throw new IllegalArgumentException("原件传递缺少明确的来源、目标或协作接口");
        }
        managedSource = Objects.requireNonNullElse(managedSource, "");
        revision = Objects.requireNonNullElse(revision, "");
        if ((direction == Direction.EXPORT) == managedSource.isBlank()) {
            throw new IllegalArgumentException("原件传递方向与资料来源不一致");
        }
    }

    public boolean exporting() {
        return direction == Direction.EXPORT;
    }
}
