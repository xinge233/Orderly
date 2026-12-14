package com.orderly.kernel;

/** 只用于本机导航与版本核对。不得携带内部路径、文件内容或可执行指令。 */
public record ResourceReference(String id, String title, String revision) {
    public ResourceReference {
        if (id == null || !id.matches("[a-zA-Z0-9_-]{1,128}") || title == null || title.isBlank()
                || title.length() > 200 || revision == null || revision.isBlank() || revision.length() > 100) {
            throw new IllegalArgumentException("资源标识、名称或版本不合法");
        }
    }
}
