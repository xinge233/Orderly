package com.orderly.host.reminder;

import com.fasterxml.jackson.core.type.TypeReference;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.orderly.kernel.ModuleReminder;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

/**
 * 宿主统一的提醒调度与投递记录中心。
 *
 * <p>模块只提交提醒意图；本服务负责触发、去重和短期通知历史。它不执行模块 Action，
 * 也不直接调用 Windows API。桌面壳通过只读 API 拉取通知，再按窗口状态决定展示方式。</p>
 */
@Component
public class ReminderScheduler {

    private static final Logger LOGGER = LoggerFactory.getLogger(ReminderScheduler.class);
    private static final int MAX_REMINDERS_PER_MODULE = 1_000;
    private static final int MAX_NOTIFICATION_HISTORY = 500;
    private static final int MAX_DELIVERY_KEYS = 5_000;
    private static final Duration DELIVERY_GRACE = Duration.ofMinutes(5);
    private static final TypeReference<List<String>> DELIVERY_KEYS_TYPE = new TypeReference<>() {
    };

    private final ObjectMapper objectMapper;
    private final ApplicationEventPublisher eventPublisher;
    private final Path deliveryFile;
    private final Object lock = new Object();
    private final Map<String, RegisteredReminder> reminders = new LinkedHashMap<>();
    private final Map<Long, Notification> notifications = new LinkedHashMap<>();
    private final LinkedHashSet<String> deliveredKeys = new LinkedHashSet<>();
    private final Set<String> disabledModules = ConcurrentHashMap.newKeySet();
    private final AtomicLong notificationSequence = new AtomicLong();
    private final ScheduledExecutorService ticker;
    private volatile boolean closed;

    public ReminderScheduler(
            ObjectMapper objectMapper,
            ApplicationEventPublisher eventPublisher,
            @Value("${orderly.data-dir:.orderly-data}") String dataDirectory
    ) {
        this.objectMapper = objectMapper;
        this.eventPublisher = eventPublisher;
        this.deliveryFile = Path.of(dataDirectory)
                .toAbsolutePath()
                .normalize()
                .resolve("state")
                .resolve("reminder-deliveries.json");
        this.ticker = Executors.newSingleThreadScheduledExecutor(runnable -> {
            Thread thread = new Thread(runnable, "orderly-reminder-scheduler");
            thread.setDaemon(true);
            return thread;
        });
    }

    /** 恢复已投递键，并启动低频扫描；扫描同时处理休眠唤醒和系统时钟变化。 */
    @PostConstruct
    public void start() {
        loadDeliveryKeys();
        ticker.scheduleWithFixedDelay(this::tickSafely, 0, 1, TimeUnit.SECONDS);
    }

    /** 停止后台扫描，不删除提醒定义或投递记录。 */
    @PreDestroy
    public void close() {
        closed = true;
        ticker.shutdownNow();
    }

    /**
     * 原子替换一个模块提交的全部提醒。
     *
     * <p>同一模块的旧提醒先移除，再加入新快照。过去超过宽限期的提醒直接记为已投递，
     * 避免应用重启后补发历史条目；宽限期内的提醒仍可立即触发。</p>
     */
    public void replaceModuleReminders(String moduleId, List<ModuleReminder> moduleReminders) {
        String normalizedModuleId = requireModuleId(moduleId);
        List<ModuleReminder> safeReminders = moduleReminders == null ? List.of() : List.copyOf(moduleReminders);
        if (safeReminders.size() > MAX_REMINDERS_PER_MODULE) {
            throw new IllegalArgumentException("单个模块最多登记 " + MAX_REMINDERS_PER_MODULE + " 条提醒");
        }
        Set<String> ids = new LinkedHashSet<>();
        for (ModuleReminder reminder : safeReminders) {
            if (reminder == null) {
                throw new IllegalArgumentException("提醒不能为空");
            }
            if (!ids.add(reminder.reminderId())) {
                throw new IllegalArgumentException("模块提醒 ID 重复：" + reminder.reminderId());
            }
        }

        Instant now = Instant.now();
        synchronized (lock) {
            reminders.entrySet().removeIf(entry -> entry.getValue().moduleId().equals(normalizedModuleId));
            for (ModuleReminder reminder : safeReminders) {
                if (reminder.remindAt().isBefore(now.minus(DELIVERY_GRACE))) {
                    deliveredKeys.add(deliveryKey(normalizedModuleId, reminder));
                    continue;
                }
                reminders.put(
                        reminderKey(normalizedModuleId, reminder.reminderId()),
                        new RegisteredReminder(normalizedModuleId, reminder)
                );
            }
            trimDeliveryKeys();
            persistDeliveryKeys();
        }
    }

    /** 更新模块启用态；停用期间保留提醒定义但不触发、不进入关闭快照。 */
    public void setModuleEnabled(String moduleId, boolean enabled) {
        String normalizedModuleId = requireModuleId(moduleId);
        if (enabled) {
            disabledModules.remove(normalizedModuleId);
        } else {
            disabledModules.add(normalizedModuleId);
            synchronized (lock) {
                notifications.entrySet().removeIf(
                        entry -> entry.getValue().moduleId().equals(normalizedModuleId)
                );
            }
        }
    }

    /** 取消一个模块的全部提醒；用于模块移除等宿主生命周期操作。 */
    public void cancelModule(String moduleId) {
        String normalizedModuleId = requireModuleId(moduleId);
        synchronized (lock) {
            reminders.entrySet().removeIf(entry -> entry.getValue().moduleId().equals(normalizedModuleId));
        }
    }

    /** 返回指定序号之后的新通知；通知只保留当前进程内的短期历史。 */
    public NotificationBatch notificationsAfter(long afterSequence) {
        synchronized (lock) {
            List<Notification> items = notifications.values().stream()
                    .filter(item -> item.seq() > afterSequence)
                    .sorted(Comparator.comparingLong(Notification::seq))
                    .toList();
            return new NotificationBatch(items);
        }
    }

    /**
     * 确认桌面壳已经处理一条到点通知。
     *
     * <p>成功确认后从当前进程的待消费队列移除，并发布展示审计事件。未知状态或非法序号
     * 被拒绝，重复确认返回 false 而不是伪造成功。</p>
     */
    public boolean acknowledge(long sequence, String status) {
        String normalized = status == null ? "" : status.trim().toUpperCase();
        if (sequence <= 0 || !Set.of("PRESENTED", "SUPPRESSED", "FAILED").contains(normalized)) {
            throw new IllegalArgumentException("提醒确认参数非法");
        }
        Notification notification;
        synchronized (lock) {
            notification = notifications.remove(sequence);
        }
        if (notification == null) {
            return false;
        }
        eventPublisher.publishEvent(new PresentationEvent(notification, normalized));
        return true;
    }

    /**
     * 返回关闭前可交给 Windows 计划任务的最早提醒。
     *
     * <p>测试版限制为未来 30 天内最近 100 条；更远或更多提醒通过 totalCount 如实暴露。</p>
     */
    public PendingBatch pendingForShutdown() {
        Instant now = Instant.now();
        Instant horizon = now.plus(Duration.ofDays(30));
        synchronized (lock) {
            List<Pending> future = reminders.values().stream()
                    .map(entry -> new Pending(
                            entry.moduleId(),
                            entry.reminder().reminderId(),
                            entry.reminder().title(),
                            entry.reminder().remindAt()
                    ))
                    .filter(reminder -> reminder.remindAt().isAfter(now))
                    .filter(reminder -> !disabledModules.contains(reminder.moduleId()))
                    .sorted(Comparator.comparing(Pending::remindAt))
                    .toList();
            List<Pending> items = future.stream()
                    .filter(reminder -> !reminder.remindAt().isAfter(horizon))
                    .limit(100)
                    .toList();
            return new PendingBatch(items, future.size());
        }
    }

    /** 返回下一次提醒时刻，供诊断与测试使用。 */
    public Optional<Instant> nextReminderAt() {
        synchronized (lock) {
            return reminders.values().stream()
                    .map(entry -> entry.reminder().remindAt())
                    .min(Comparator.naturalOrder());
        }
    }

    private void tickSafely() {
        if (closed) {
            return;
        }
        try {
            tick();
        } catch (RuntimeException exception) {
            LOGGER.error("提醒调度扫描失败", exception);
        }
    }

    private void tick() {
        Instant now = Instant.now();
        List<Notification> due = new ArrayList<>();
        synchronized (lock) {
            var iterator = reminders.entrySet().iterator();
            while (iterator.hasNext()) {
                Map.Entry<String, RegisteredReminder> entry = iterator.next();
                RegisteredReminder registered = entry.getValue();
                ModuleReminder reminder = registered.reminder();
                if (disabledModules.contains(registered.moduleId())) {
                    continue;
                }
                if (reminder.remindAt().isAfter(now)) {
                    continue;
                }
                String key = deliveryKey(registered.moduleId(), reminder);
                if (!deliveredKeys.add(key)) {
                    iterator.remove();
                    continue;
                }
                iterator.remove();
                if (reminder.remindAt().isBefore(now.minus(DELIVERY_GRACE))) {
                    continue;
                }
                long sequence = notificationSequence.incrementAndGet();
                Notification notification = new Notification(
                        sequence,
                        registered.moduleId(),
                        reminder.reminderId(),
                        reminder.title(),
                        reminder.remindAt(),
                        now
                );
                notifications.put(sequence, notification);
                due.add(notification);
            }
            while (notifications.size() > MAX_NOTIFICATION_HISTORY) {
                notifications.remove(notifications.keySet().iterator().next());
            }
            trimDeliveryKeys();
            if (!due.isEmpty()) {
                persistDeliveryKeys();
            }
        }
        for (Notification notification : due) {
            eventPublisher.publishEvent(new DueEvent(notification));
        }
    }

    private void loadDeliveryKeys() {
        try {
            if (!Files.exists(deliveryFile)) {
                return;
            }
            List<String> keys = objectMapper.readValue(deliveryFile.toFile(), DELIVERY_KEYS_TYPE);
            synchronized (lock) {
                deliveredKeys.addAll(keys);
                trimDeliveryKeys();
            }
        } catch (IOException exception) {
            throw new IllegalStateException("恢复提醒投递记录失败", exception);
        }
    }

    private void persistDeliveryKeys() {
        try {
            Files.createDirectories(deliveryFile.getParent());
            Path temporary = deliveryFile.resolveSibling(deliveryFile.getFileName() + ".tmp");
            objectMapper.writeValue(temporary.toFile(), new ArrayList<>(deliveredKeys));
            try {
                Files.move(
                        temporary,
                        deliveryFile,
                        StandardCopyOption.REPLACE_EXISTING,
                        StandardCopyOption.ATOMIC_MOVE
                );
            } catch (AtomicMoveNotSupportedException exception) {
                Files.move(temporary, deliveryFile, StandardCopyOption.REPLACE_EXISTING);
            }
        } catch (IOException exception) {
            throw new IllegalStateException("保存提醒投递记录失败", exception);
        }
    }

    private void trimDeliveryKeys() {
        while (deliveredKeys.size() > MAX_DELIVERY_KEYS) {
            deliveredKeys.remove(deliveredKeys.iterator().next());
        }
    }

    private String deliveryKey(String moduleId, ModuleReminder reminder) {
        return moduleId + "\n" + reminder.reminderId() + "\n" + reminder.remindAt();
    }

    private String reminderKey(String moduleId, String reminderId) {
        return moduleId + "\n" + reminderId;
    }

    private String requireModuleId(String moduleId) {
        String normalized = moduleId == null ? "" : moduleId.trim();
        if (!normalized.matches("[A-Za-z0-9_-]{1,128}")) {
            throw new IllegalArgumentException("提醒模块标识非法");
        }
        return normalized;
    }

    private record RegisteredReminder(String moduleId, ModuleReminder reminder) {
    }

    /** 一条已经到点、等待桌面壳消费的安全通知。 */
    public record Notification(
            long seq,
            String moduleId,
            String reminderId,
            String title,
            Instant remindAt,
            Instant firedAt
    ) {
    }

    /** 关闭前可注册到 Windows 的提醒快照。 */
    public record Pending(String moduleId, String reminderId, String title, Instant remindAt) {
    }

    /** 通知增量查询结果。 */
    public record NotificationBatch(List<Notification> items) {
    }

    /** 关闭前提醒快照；totalCount 表示当前全部未来提醒数量。 */
    public record PendingBatch(List<Pending> items, int totalCount) {
    }

    /** 便于审计监听器接收的领域事件。 */
    public record DueEvent(Notification notification) {
    }

    /** 桌面壳确认通知展示、抑制或失败后的审计事件。 */
    public record PresentationEvent(Notification notification, String status) {
    }
}
