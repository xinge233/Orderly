/**
 * 历史记录视图的纯数据投影。
 *
 * 职责：统一事件和执行记录的筛选、排序、日期分组与时间展示，不访问 DOM 或网络。
 * 安全边界：这里只处理宿主快照的展示字段，不推断授权或回滚资格。
 */

export const HISTORY_STATUS_FILTERS = Object.freeze([
    { value: "ALL", label: "全部状态" },
    { value: "SUCCESS", label: "成功" },
    { value: "ATTENTION", label: "需要关注" },
    { value: "FAILED", label: "失败" },
    { value: "RUNNING", label: "进行中" },
    { value: "NEUTRAL", label: "其他" }
]);

const SUCCESS_STATUSES = new Set(["COMPLETED", "SUCCESS", "SUCCEEDED", "OK", "READY"]);
const FAILED_STATUSES = new Set([
    "FAILED",
    "REJECTED",
    "ROLLBACK_FAILED",
    "FAILED_ROLLED_BACK",
    "FAILED_PARTIALLY_ROLLED_BACK"
]);
const RUNNING_STATUSES = new Set([
    "RUNNING",
    "EXECUTING",
    "ROLLBACK",
    "STOPPING",
    "PENDING",
    "WAITING"
]);
const ATTENTION_STATUSES = new Set([
    "PARTIAL",
    "PARTIALLY_ROLLED_BACK",
    "ROLLED_BACK",
    "STOPPED",
    "CANCELLED",
    "PENDING_RESTART",
    "TRUNCATED"
]);

/** 将宿主状态压缩为稳定的筛选家族。 */
export function historyStatusGroup(status) {
    const normalized = String(status ?? "").trim().toUpperCase();
    if (SUCCESS_STATUSES.has(normalized)) return "SUCCESS";
    if (FAILED_STATUSES.has(normalized)) return "FAILED";
    if (RUNNING_STATUSES.has(normalized)) return "RUNNING";
    if (ATTENTION_STATUSES.has(normalized)) return "ATTENTION";
    return "NEUTRAL";
}

/** 规范化历史筛选条件。 */
export function normalizeHistoryFilters(input = {}) {
    const source = input && typeof input === "object" ? input : {};
    const origin = String(source.origin ?? "ALL").trim().toUpperCase().replace(/[\s-]+/g, "_") || "ALL";
    const status = String(source.status ?? "ALL").trim().toUpperCase().replace(/[\s-]+/g, "_") || "ALL";
    return {
        query: String(source.query ?? "").trim(),
        origin,
        status
    };
}

/** 判断当前是否启用了任一筛选条件。 */
export function hasActiveHistoryFilters(input = {}) {
    const filters = normalizeHistoryFilters(input);
    return Boolean(filters.query) || filters.origin !== "ALL" || filters.status !== "ALL";
}

/** 根据来源、状态和关键词筛选事件，并按最新事件优先排序。 */
export function filterHistoryEvents(events, input = {}) {
    const filters = normalizeHistoryFilters(input);
    const query = filters.query.toLocaleLowerCase("zh-CN");
    return sortHistoryEvents((Array.isArray(events) ? events : []).filter((event) => {
        if (filters.origin !== "ALL"
            && String(event?.origin ?? "").toUpperCase() !== filters.origin) {
            return false;
        }
        if (filters.status !== "ALL"
            && historyStatusGroup(event?.status) !== filters.status) {
            return false;
        }
        return !query || eventSearchText(event).includes(query);
    }));
}

/** 按时间倒序排列事件；同一时刻使用单调序号倒序保证结果稳定。 */
export function sortHistoryEvents(events) {
    return [...(Array.isArray(events) ? events : [])].sort((left, right) => {
        const timeDifference = eventTimeValue(right) - eventTimeValue(left);
        if (timeDifference) return timeDifference;
        return sequenceValue(right) - sequenceValue(left);
    });
}

/** 将事件按本地自然日分组。 */
export function groupHistoryEventsByDay(events, now = new Date()) {
    const groups = new Map();
    for (const event of Array.isArray(events) ? events : []) {
        const date = eventDate(event);
        const key = date ? localDateKey(date) : "unknown";
        if (!groups.has(key)) {
            groups.set(key, {
                key,
                label: date ? historyDayLabel(date, now) : "时间未知",
                events: []
            });
        }
        groups.get(key).events.push(event);
    }
    return [...groups.values()];
}

/** 返回事件的用户可读标题。 */
export function historyEventTitle(event) {
    const candidates = [event?.message, event?.title, event?.actionId, event?.type];
    return candidates
        .map((value) => typeof value === "string" ? value.trim() : "")
        .find(Boolean) || "本地事件";
}

/** 按来源、状态和关键词筛选执行记录，并按最近更新时间排序。 */
export function filterHistoryRuns(runs, input = {}) {
    const filters = normalizeHistoryFilters(input);
    const query = filters.query.toLocaleLowerCase("zh-CN");
    return [...(Array.isArray(runs) ? runs : [])]
        .filter((run) => {
            if (filters.origin !== "ALL"
                && String(run?.origin ?? "").toUpperCase() !== filters.origin) {
                return false;
            }
            if (filters.status !== "ALL"
                && historyStatusGroup(run?.status) !== filters.status) {
                return false;
            }
            return !query || runSearchText(run).includes(query);
        })
        .sort((left, right) => runTimeValue(right) - runTimeValue(left));
}

/** 格式化执行耗时；任一时间无效时返回空字符串。 */
export function executionDurationLabel(startedAt, completedAt) {
    const start = Date.parse(String(startedAt ?? ""));
    const end = Date.parse(String(completedAt ?? ""));
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
        return "";
    }
    const totalSeconds = Math.max(0, Math.round((end - start) / 1000));
    if (totalSeconds < 60) return "不足 1 分钟";
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    if (hours) return `${hours} 小时 ${minutes} 分钟`;
    return seconds ? `${minutes} 分 ${seconds} 秒` : `${minutes} 分钟`;
}

/** 返回事件时刻的本地时钟文本。 */
export function historyClockLabel(input) {
    const date = input && typeof input === "object" ? eventDate(input) : toDate(input);
    if (!date) return "时间未知";
    return new Intl.DateTimeFormat("zh-CN", {
        hour: "2-digit",
        minute: "2-digit"
    }).format(date);
}

function eventSearchText(event) {
    return [
        event?.title,
        event?.message,
        event?.type,
        event?.origin,
        event?.moduleId,
        event?.actionId,
        event?.planId,
        event?.stepId,
        event?.status
    ]
        .filter((value) => typeof value === "string" && value)
        .join(" ")
        .toLocaleLowerCase("zh-CN");
}

function runSearchText(run) {
    return [
        run?.goal,
        run?.message,
        run?.origin,
        run?.status,
        run?.displayId,
        run?.planId
    ]
        .filter((value) => typeof value === "string" && value)
        .join(" ")
        .toLocaleLowerCase("zh-CN");
}

function eventTimeValue(event) {
    if (Number.isFinite(event?.timeValue)) return event.timeValue;
    return Date.parse(String(event?.timestamp ?? "")) || 0;
}

function sequenceValue(event) {
    const value = Number(event?.sequence);
    return Number.isFinite(value) ? value : -1;
}

function runTimeValue(run) {
    return Date.parse(String(
        run?.updatedAt ?? run?.completedAt ?? run?.startedAt ?? run?.createdAt ?? ""
    )) || 0;
}

function eventDate(event) {
    if (Number.isFinite(event?.timeValue)) return new Date(event.timeValue);
    return toDate(event?.timestamp);
}

function toDate(input) {
    if (input instanceof Date) return Number.isNaN(input.getTime()) ? null : input;
    const date = new Date(input ?? "");
    return Number.isNaN(date.getTime()) ? null : date;
}

function localDateKey(date) {
    return [
        date.getFullYear(),
        String(date.getMonth() + 1).padStart(2, "0"),
        String(date.getDate()).padStart(2, "0")
    ].join("-");
}

function historyDayLabel(date, nowInput) {
    const now = toDate(nowInput) ?? new Date();
    const current = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const target = new Date(date.getFullYear(), date.getMonth(), date.getDate());
    const dayDifference = Math.round((current.getTime() - target.getTime()) / 86_400_000);
    if (dayDifference === 0) return "今天";
    if (dayDifference === 1) return "昨天";
    const includeYear = date.getFullYear() !== now.getFullYear();
    return new Intl.DateTimeFormat("zh-CN", includeYear
        ? { year: "numeric", month: "long", day: "numeric" }
        : { month: "long", day: "numeric" }
    ).format(date);
}
