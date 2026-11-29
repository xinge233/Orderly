package com.orderly.host.reminder;

import com.orderly.host.event.ExecutionJournal;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

/**
 * 将提醒到点写入统一审计事件流。
 *
 * <p>提醒标题只用于本地通知与本地审计，不进入远端服务。审计消息不下发文件路径或
 * 其他模块数据。</p>
 */
@Component
public class ReminderAuditListener {

    private final ExecutionJournal journal;

    public ReminderAuditListener(ExecutionJournal journal) {
        this.journal = journal;
    }

    @EventListener
    public void reminderDue(ReminderScheduler.DueEvent event) {
        ReminderScheduler.Notification notification = event.notification();
        journal.append(
                "REMINDER_DUE",
                "SYSTEM",
                null,
                notification.reminderId(),
                notification.moduleId(),
                "reminder",
                "DUE",
                "提醒已到点：" + notification.title()
        );
    }
    @EventListener
    public void reminderPresented(ReminderScheduler.PresentationEvent event) {
        ReminderScheduler.Notification notification = event.notification();
        journal.append(
                "REMINDER_" + event.status(),
                "DESKTOP",
                null,
                notification.reminderId(),
                notification.moduleId(),
                "reminder",
                event.status(),
                "提醒呈现状态：" + notification.title()
        );
    }

}
