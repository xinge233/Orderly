package com.orderly.kernel;

import java.time.Instant;
import java.util.Objects;

/**
 * 模块提交给宿主的单条提醒意图。
 *
 * <p>模块只描述标题、稳定提醒 ID 和绝对提醒时刻；实际定时、去重、通知投递与
 * 系统集成全部由宿主负责。提醒 ID 必须在所属模块内稳定且唯一。</p>
 *
 * @param reminderId 模块内稳定的提醒标识
 * @param title 面向用户的安全短标题
 * @param remindAt 带绝对时刻的提醒时间
 */
public record ModuleReminder(String reminderId, String title, Instant remindAt) {

    public ModuleReminder {
        reminderId = requireText(reminderId, "reminderId", 160);
        title = requireText(title, "title", 200);
        Objects.requireNonNull(remindAt, "remindAt");
    }

    private static String requireText(String value, String field, int maxLength) {
        String normalized = value == null ? "" : value.trim();
        if (normalized.isBlank()) {
            throw new IllegalArgumentException(field + " 不能为空");
        }
        if (normalized.length() > maxLength) {
            throw new IllegalArgumentException(field + " 不能超过 " + maxLength + " 字符");
        }
        return normalized;
    }
}
