package com.orderly.host.runtime;

import java.nio.file.Path;

/**
 * 打开宿主已校验过的本地文件。
 *
 * <p>实现只负责调用操作系统关联程序，不重复判断文件根授权、路径越界或普通文件类型；
 * 这些安全边界必须由 {@link WorkspaceRuntime} 在调用前完成。</p>
 */
@FunctionalInterface
public interface SystemFileOpener {

    /** 使用当前操作系统的默认程序打开文件。 */
    void open(Path file);

    /** 没有默认关联时，请求系统显示打开方式选择器。 */
    default void openOrChooseApplication(Path file) {
        open(file);
    }
}
