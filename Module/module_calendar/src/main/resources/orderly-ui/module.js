/**
 * 日历工作区视图。
 *
 * 职责：展示模块自有日程和日历待办，并把用户明确发起的变更交给宿主执行。
 * 依赖：orderly-ui/module.json 提供显示设置；
 * 查询依赖 calendar.list、calendar.todo.list、calendar.space.list；
 * 宿主 mount context 提供 settings、element、icon、query、executeAction、moduleDataUrl、toast 等能力。
 * 隔离：查询或动作失败只降级当前日历视图；订阅宿主终态事件合并刷新，视图移除时停止
 * 定时器、取消订阅并断开生命周期观察器。
 * 天气缓存仅是当前视图的本地辅助 UI 状态，不写入模块业务集合。
 */

const WEATHER_CACHE_KEY = "orderly.calendar.weather.v1";
const WEATHER_TTL = 15 * 60 * 1000;
const CALENDAR_EVENT_REFRESH_DELAY = 180;
const CLOCK_BOUNDARY_OFFSET = 4;

/**
 * 按真实时刻排序；相同时保留原序，待办面板仍把未定时间的条目放在末尾。
 * Date.parse 只保留毫秒，毫秒相同时再比较 ISO 字段中剩余的小数秒。
 */
export function compareCalendarTimes(left, right) {
    const a = Date.parse(left);
    const b = Date.parse(right);
    if (!Number.isFinite(a) || !Number.isFinite(b)) {
        return Number(!Number.isFinite(a)) - Number(!Number.isFinite(b));
    }
    if (a !== b) return a - b;
    const tail = (value) => Number((String(value).match(/\.(\d{1,9})/)?.[1] ?? "").padEnd(9, "0").slice(3));
    return tail(left) - tail(right);
}

/**
 * 计算距离下一个整秒并留出少量调度余量所需的时间。
 *
 * @param {number} now 当前毫秒时间戳
 * @returns {number} 下一次时钟刷新延迟
 */
export function clockDelayUntilNextSecond(now = Date.now()) {
    const current = Number(now);
    if (!Number.isFinite(current)) {
        return 1000 + CLOCK_BOUNDARY_OFFSET;
    }
    const nextSecond = (Math.floor(current / 1000) + 1) * 1000;
    return Math.max(1, nextSecond - current + CLOCK_BOUNDARY_OFFSET);
}

/**
 * 判断宿主执行事件是否可能改变日程模块数据。
 *
 * @param {object} event 宿主执行事件
 * @param {string} moduleId 当前模块 ID
 * @returns {boolean} 需要重新读取权威数据时返回 true
 */
export function calendarDataEvent(event, moduleId) {
    if (!event || event.moduleId !== moduleId) {
        return false;
    }
    const type = String(event.type ?? "").toUpperCase();
    const status = String(event.status ?? "").toUpperCase();
    if (type === "STEP") {
        return status === "COMPLETED" || status === "FAILED";
    }
    if (type === "ROLLBACK_STEP") {
        return status === "ROLLED_BACK" || status === "FAILED";
    }
    return false;
}

const WEATHER_LABELS = new Map([
    [0, "晴朗"],
    [1, "大部晴朗"],
    [2, "多云"],
    [3, "阴天"],
    [45, "有雾"],
    [48, "雾凇"],
    [51, "小毛毛雨"],
    [53, "毛毛雨"],
    [55, "强毛毛雨"],
    [61, "小雨"],
    [63, "中雨"],
    [65, "大雨"],
    [71, "小雪"],
    [73, "中雪"],
    [75, "大雪"],
    [80, "阵雨"],
    [81, "较强阵雨"],
    [82, "强阵雨"],
    [95, "雷雨"],
    [96, "雷雨伴冰雹"],
    [99, "强雷雨伴冰雹"]
]);

/**
 * 挂载日历工作区。
 *
 * @param {HTMLElement} root 框架分配的模块视图根容器；脚本只替换其子节点。
 * @param {object} context 宿主 mount context，所有模块数据访问和动作执行都由此注入。
 * @returns {Promise<void>} 首次查询与局部渲染完成后结束，后续交互由监听器处理。
 */
export function calendarSeriesWindow(selected) {
    const y = selected.getFullYear();
    const m = selected.getMonth();
    return { from: new Date(y, m, -6).toISOString(), to: new Date(y, m + 1, 8, 23, 59, 59, 999).toISOString() };
}

export function calendarLocalOffset(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) throw new Error("时间无效");
    const local = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 19);
    if (typeof value === "string" && value !== local && value !== local.slice(0, 16)) {
        throw new Error("本地时区不存在这个钟点，请核对夏令时。");
    }
    const minutes = -date.getTimezoneOffset();
    const pad = (number) => String(Math.abs(number)).padStart(2, "0");
    return local + (minutes >= 0 ? "+" : "-") + pad(Math.trunc(minutes / 60)) + ":" + pad(minutes % 60);
}

export async function openLinkedMaterial(context, eventId, selected) {
    const latest = await context.query("calendar.material.links", { eventId });
    const link = latest.items?.find((item) => item.id === selected.id && item.available
        && item.eventId === eventId && item.materialId === selected.materialId);
    if (!link) throw new Error("关联资料已不可用，请重新查看日程。");
    await context.openReference("module_materials", link.materialId);
}

export default async function mount(root, context) {
    const make = context.element;
    const settings = context.settings ?? {};
    const hourFormat = settings.hourFormat === "12" ? "12" : "24";
    const showEndTime = settings.showEndTime !== false;
    const configuredReminderMinutes = Number(settings.defaultReminderMinutes);
    const defaultReminderMinutes = Number.isFinite(configuredReminderMinutes)
        ? clamp(configuredReminderMinutes, 0, 10_080)
        : 10;
    // 视图状态只保存当前渲染所需的只读快照、选择位置、天气缓存和轮播暂停时刻。
    const state = {
        events: [],
        todos: [],
        selectedDate: new Date(),
        weather: readWeatherCache()
    };
    let dataRefreshTimer = null;
    let dataRefreshInFlight = null;
    let dataRefreshRequested = false;
    let lastCalendarEventSeq = 0;
    let unsubscribeEvents = null;
    let clockTimer = null;
    let clockVisibilityHandler = null;

    const workspace = make("section", "calendar-workspace calendar-concept");
    workspace.dataset.moduleLayout = "viewport";
    const rail = make("div", "calendar-concept-rail");
    const miniCalendar = make("section", "calendar-mini");
    const todoPanel = make("section", "calendar-panel calendar-todo-panel");
    const schedulePanel = make("section", "calendar-panel calendar-schedule-panel");
    rail.append(miniCalendar, todoPanel);
    workspace.append(rail, schedulePanel);
    root.replaceChildren(workspace);

    const calendarTitle = make("strong", "calendar-mini-title");
    const calendarGrid = make("div", "calendar-mini-grid");
    const calendarHead = make("header", "calendar-mini-head");
    const previousMonth = iconButton(context, "arrow", "上个月", "calendar-mini-prev");
    previousMonth.querySelector("svg")?.setAttribute("transform", "rotate(180)");
    const nextMonth = iconButton(context, "arrow", "下个月", "calendar-mini-next");
    calendarHead.append(previousMonth, calendarTitle, nextMonth);
    miniCalendar.append(calendarHead, calendarGrid);

    const clock = make("div", "calendar-clock");
    const weatherLine = make("div", "calendar-weather");
    const weatherText = make("span", "calendar-weather-text", "正在读取天气…");
    const weatherForm = make("form", "calendar-weather-form");
    const weatherInput = make("input", "calendar-weather-input");
    weatherInput.type = "search";
    weatherInput.placeholder = "城市";
    weatherInput.setAttribute("aria-label", "手动选择天气城市");
    const weatherSubmit = iconButton(context, "refresh", "查询城市天气", "");
    weatherSubmit.type = "submit";
    weatherForm.append(weatherInput, weatherSubmit);
    weatherLine.append(weatherText, weatherForm);

    const todoHead = make("header", "calendar-panel-head");
    const todoTitle = make("h2", "calendar-panel-title", "待办事项");
    const todoCount = make("span", "calendar-panel-count");
    todoTitle.append(todoCount);
    const addTodoButton = iconButton(context, "check", "新增待办", "");
    todoHead.append(todoTitle, addTodoButton);
    const todoList = make("div", "calendar-list");
    todoPanel.append(todoHead, todoList);

    const now = make("div", "calendar-concept-now");
    now.append(clock, weatherLine);
    const scheduleHead = make("header", "calendar-panel-head");
    const scheduleTitle = make("h1", "calendar-panel-title");
    const addEventButton = iconButton(context, "calendar", "新增日程", "");
    scheduleHead.append(scheduleTitle, addEventButton, now);
    const dateStrip = make("div", "calendar-date-strip");
    const agenda = make("div", "calendar-list calendar-agenda");
    const agendaHead = make("header", "calendar-concept-agenda-head");
    const agendaTitle = make("h2", "", "日程表");
    const agendaStatus = make("small");
    const rulesButton = make("button", "calendar-secondary-button", "联动规则");
    rulesButton.type = "button";
    rulesButton.addEventListener("click", () => void openLocalRules().catch(showError));
    agendaHead.append(agendaTitle, agendaStatus, rulesButton);
    schedulePanel.append(scheduleHead, dateStrip, agendaHead, agenda);

    const todoDialog = createTodoDialog();
    const eventDialog = createEventDialog();
    workspace.append(todoDialog.dialog, eventDialog.dialog);

    previousMonth.addEventListener("click", () => changeMonth(-1));
    nextMonth.addEventListener("click", () => changeMonth(1));
    addTodoButton.addEventListener("click", () => openTodoDialog());
    addEventButton.addEventListener("click", () => openEventDialog());
    weatherForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        const city = weatherInput.value.trim();
        if (city) {
            await loadWeatherByCity(city);
        }
    });

    renderCalendar();
    startClock();
    renderDateStrip();
    renderTodos();
    renderAgenda();
    void loadWeather();

    // 时钟可能长期运行；容器离开文档后必须停止并清理订阅，避免闭包泄漏。
    const disconnectObserver = new MutationObserver(() => {
        if (!workspace.isConnected) {
            stopClock();
            cleanupDataRefresh();
            disconnectObserver.disconnect();
        }
    });
    disconnectObserver.observe(document.body, { childList: true, subtree: true });

    if (typeof context.subscribeEvents === "function") {
        try {
            unsubscribeEvents = context.subscribeEvents(handleFrameworkEvent);
        } catch (error) {
            showError(error);
        }
    }

    await refreshData();
    void refreshRuleNotice();

    async function refreshRuleNotice() {
        try {
            const payload = await context.localRules();
            if (!workspace.isConnected) return;
            const pending = payload.items.filter((row) => row.plan).length;
            const blocked = payload.items.filter((row) => row.status === "BLOCKED").length;
            rulesButton.textContent = pending ? "待确认 " + pending : blocked ? "联动需检查 " + blocked : "联动规则";
        } catch {
            rulesButton.textContent = "检查联动规则";
        }
    }

    async function openLocalRules() {
        const dialog = make("dialog", "calendar-dialog calendar-local-rules");
        const body = make("section", "calendar-dialog-form");
        const records = make("div", "calendar-rule-list");
        const status = make("small");
        status.setAttribute("role", "status");
        const actions = make("div", "calendar-dialog-footer");
        const close = make("button", "calendar-secondary-button", "关闭");
        const refresh = make("button", "calendar-secondary-button", "刷新");
        close.type = refresh.type = "button";
        actions.append(refresh, close);
        body.append(make("h2", "calendar-dialog-title", "联动规则"),
            make("p", "", "规则初始关闭，仅应用运行时检查。退出后须重新启用。每次写入单独预览确认，不会自动覆盖冲突。"),
            status, records, actions);
        dialog.append(body);
        workspace.append(dialog);
        dialog.addEventListener("close", () => dialog.remove(), { once: true });
        close.addEventListener("click", () => dialog.close());
        refresh.addEventListener("click", () => void reload());
        let busy = false;
        function add(footer, rule, operation, label, prompt) {
            const button = make("button", operation === "confirm" ? "calendar-primary-button" : "calendar-secondary-button", label);
            button.type = "button";
            button.addEventListener("click", async () => {
                if (busy || (prompt && !window.confirm(prompt))) return;
                busy = true;
                status.textContent = "正在处理…";
                let note = "";
                try {
                    const result = await context.localRules(rule.id, operation, rule.plan?.id);
                    if (result.execution) {
                        note = result.execution.status === "COMPLETED" ? "本次已执行，可在历史中撤销。" :
                            "本次未全部成功，请核对执行与回滚记录。";
                        await refreshData();
                    }
                } catch (error) {
                    note = error?.message || "操作未完成，请核对计划。";
                } finally {
                    busy = false;
                    await reload(note);
                    void refreshRuleNotice();
                }
            });
            footer.append(button);
        }
        async function reload(note = "") {
            if (busy || !dialog.open) return;
            busy = true;
            try {
                const { items } = await context.localRules();
                if (!dialog.open) return;
                records.replaceChildren();
                status.textContent = note || (items.length ? "共 " + items.length + " 条规则" :
                    "还没有规则。可让助手先登记，核对后在此启用。");
                for (const rule of items) {
                    const card = make("section", "calendar-rule-card");
                    const footer = make("div", "calendar-dialog-footer");
                    card.append(make("strong", "", rule.summary), make("p", "", rule.note));
                    if (rule.plan) {
                        const preview = rule.plan.summary + " · 有效至 " + new Date(rule.plan.expiresAt).toLocaleTimeString();
                        card.append(make("p", "", preview));
                        add(footer, rule, "confirm", "确认这次", "仅执行以下计划？\n" + preview);
                        add(footer, rule, "skip", "跳过这次", "跳过本次变更，保留现状？");
                    }
                    if (rule.enabled) {
                        add(footer, rule, "check", "立即检查", "");
                        add(footer, rule, "pause", "暂停", "暂停此规则并作废当前计划？");
                    } else {
                        add(footer, rule, "enable", "启用", "本次运行期间开启观测，后续仍逐次确认。\n" + rule.summary);
                    }
                    add(footer, rule, "revoke", "撤销规则", "撤销规则并清除待确认计划？已执行的更改需在历史中单独撤销。");
                    const details = make("details");
                    details.append(make("summary", "", "最近记录"));
                    if (rule.executionId) details.append(make("p", "", "最近执行：" + rule.executionId + "，可在历史记录中核对和撤销。"));
                    for (const entry of [...rule.audit].reverse()) {
                        details.append(make("p", "", new Date(entry.at).toLocaleString() + " · " + entry.note));
                    }
                    card.append(footer, details);
                    records.append(card);
                }
            } catch (error) {
                status.textContent = error.message || "规则读取失败。";
            } finally { busy = false; }
        }
        dialog.showModal();
        await reload();
    }

    function handleFrameworkEvent(event) {
        if (event?.type === "LOCAL_RULE" && event.moduleId === context.module.moduleId) void refreshRuleNotice();
        if (!workspace.isConnected) {
            cleanupDataRefresh();
            return;
        }
        if (!calendarDataEvent(event, context.module.moduleId)) {
            return;
        }
        const sequence = Number(event.seq);
        if (Number.isFinite(sequence)) {
            if (sequence <= lastCalendarEventSeq) {
                return;
            }
            lastCalendarEventSeq = sequence;
        }
        scheduleDataRefresh();
    }

    function scheduleDataRefresh() {
        if (!workspace.isConnected) {
            return;
        }
        if (dataRefreshTimer !== null) {
            window.clearTimeout(dataRefreshTimer);
        }
        dataRefreshTimer = window.setTimeout(() => {
            dataRefreshTimer = null;
            if (!workspace.isConnected) {
                cleanupDataRefresh();
                return;
            }
            void refreshData();
        }, CALENDAR_EVENT_REFRESH_DELAY);
    }

    async function refreshData() {
        if (dataRefreshInFlight) {
            dataRefreshRequested = true;
            await dataRefreshInFlight;
            return;
        }
        dataRefreshInFlight = reloadData();
        try {
            await dataRefreshInFlight;
        } finally {
            dataRefreshInFlight = null;
            if (dataRefreshRequested && workspace.isConnected) {
                dataRefreshRequested = false;
                scheduleDataRefresh();
            }
        }
    }

    function cleanupDataRefresh() {
        if (dataRefreshTimer !== null) {
            window.clearTimeout(dataRefreshTimer);
            dataRefreshTimer = null;
        }
        dataRefreshRequested = false;
        unsubscribeEvents?.();
        unsubscribeEvents = null;
    }

    async function reloadData() {
        // 三类集合共同组成一个视图快照；全部成功后再替换，避免局部成功造成跨代数据混排。
        try {
            const selected = calendarSeriesWindow(state.selectedDate);
            const [events, occurrences, todos, spaces] = await Promise.all([
                context.query("calendar.list"),
                context.query("calendar.series.occurrences", selected),
                context.query("calendar.todo.list"),
                context.query("calendar.space.list")
            ]);
            if (!workspace.isConnected) {
                return;
            }
            if (selected.from !== calendarSeriesWindow(state.selectedDate).from) {
                dataRefreshRequested = true;
                return;
            }
            state.events = [...(events?.items || []), ...(occurrences?.items || [])];
            state.todos = Array.isArray(todos?.items) ? todos.items : [];
            renderTodos();
            renderAgenda();
            renderCalendar();
        } catch (error) {
            showError(error);
        }
    }

    function renderCalendar() {
        const selected = state.selectedDate;
        calendarTitle.textContent = `${selected.getFullYear()} 年 ${selected.getMonth() + 1} 月`;
        calendarGrid.replaceChildren();
        ["一", "二", "三", "四", "五", "六", "日"].forEach((label) => {
            calendarGrid.append(make("span", "calendar-weekday", label));
        });
        const first = new Date(selected.getFullYear(), selected.getMonth(), 1);
        const offset = (first.getDay() + 6) % 7;
        const start = new Date(first);
        start.setDate(1 - offset);
        const todayKey = dateKey(new Date());
        const selectedKey = dateKey(selected);
        // 固定 42 格并按周一对齐，保证六周月份也稳定布局；日期 key 驱动今天、选中和内容标记。
        for (let index = 0; index < 42; index += 1) {
            const date = new Date(start);
            date.setDate(start.getDate() + index);
            const button = make("button", "calendar-day", String(date.getDate()));
            button.type = "button";
            button.dataset.date = dateKey(date);
            button.setAttribute("aria-label", fullDate(date));
            if (date.getMonth() !== selected.getMonth()) {
                button.classList.add("is-muted");
            }
            if (dateKey(date) === todayKey) {
                button.classList.add("is-today");
                button.setAttribute("aria-current", "date");
            }
            if (dateKey(date) === selectedKey) {
                button.classList.add("is-selected");
            }
            if (hasAgendaItem(date)) {
                button.classList.add("has-item");
            }
            button.addEventListener("click", () => {
                const otherMonth = date.getMonth() !== state.selectedDate.getMonth();
                state.selectedDate = date;
                if (otherMonth) void refreshData();
                renderCalendar();
                renderDateStrip();
                renderAgenda();
            });
            calendarGrid.append(button);
        }
    }

    function changeMonth(offset) {
        state.selectedDate = new Date(
            state.selectedDate.getFullYear(),
            state.selectedDate.getMonth() + offset,
            1
        );
        renderCalendar();
        renderDateStrip();
        renderAgenda();
        void refreshData();
    }

    function startClock() {
        renderClock();
        scheduleClockTick();
        clockVisibilityHandler = handleClockVisibilityChange;
        document.addEventListener("visibilitychange", clockVisibilityHandler);
    }

    function scheduleClockTick() {
        clockTimer = window.setTimeout(tickClock, clockDelayUntilNextSecond());
    }

    function tickClock() {
        clockTimer = null;
        if (!workspace.isConnected || document.hidden) {
            return;
        }
        renderClock();
        scheduleClockTick();
    }

    function handleClockVisibilityChange() {
        window.clearTimeout(clockTimer);
        clockTimer = null;
        if (document.hidden || !workspace.isConnected) {
            return;
        }
        tickClock();
    }

    function stopClock() {
        window.clearTimeout(clockTimer);
        clockTimer = null;
        if (clockVisibilityHandler) {
            document.removeEventListener("visibilitychange", clockVisibilityHandler);
            clockVisibilityHandler = null;
        }
    }

    function renderClock(now = new Date()) {
        clock.textContent = formatTime(now, true);
    }

    function renderDateStrip() {
        dateStrip.replaceChildren();
        const selected = state.selectedDate;
        const day = selected.getDay();
        const mondayOffset = day === 0 ? -6 : 1 - day;
        const monday = new Date(selected);
        monday.setDate(selected.getDate() + mondayOffset);
        for (let index = 0; index < 7; index += 1) {
            const date = new Date(monday);
            date.setDate(monday.getDate() + index);
            const button = make("button", "calendar-date-chip");
            button.type = "button";
            button.append(
                make("span", "", "一二三四五六日"[index]),
                make("strong", "", String(date.getDate()))
            );
            if (dateKey(date) === dateKey(selected)) {
                button.classList.add("is-active");
            }
            button.addEventListener("click", () => {
                const otherMonth = date.getMonth() !== state.selectedDate.getMonth();
                state.selectedDate = date;
                if (otherMonth) void refreshData();
                renderCalendar();
                renderDateStrip();
                renderAgenda();
            });
            dateStrip.append(button);
        }
    }

    function renderTodos() {
        todoList.replaceChildren();
        const open = state.todos.filter((item) => item.status !== "COMPLETED");
        todoCount.textContent = `${open.length} 项未完成`;
        if (!state.todos.length) {
            todoList.append(make("p", "calendar-empty", "还没有日历待办。"));
            return;
        }
        [...state.todos]
            .sort((left, right) => compareCalendarTimes(left.dueAt, right.dueAt))
            .forEach((todo) => {
                const row = make("article", "calendar-todo");
                const checkbox = make("input", "calendar-check");
                checkbox.type = "checkbox";
                checkbox.checked = todo.status === "COMPLETED";
                checkbox.setAttribute("aria-label", checkbox.checked ? "重开待办" : "完成待办");
                checkbox.addEventListener("change", async () => {
                    // 动作失败时恢复复选框视觉状态，成功或失败都等待宿主结果后再刷新权威快照。
                    try {
                        const actionId = checkbox.checked
                            ? "calendar.todo.complete"
                            : "calendar.todo.reopen";
                        await runAction(actionId, { id: todo.id });
                        await refreshData();
                    } catch (error) {
                        showError(error);
                        checkbox.checked = !checkbox.checked;
                    }
                });
                const copy = make("button", "calendar-todo-copy");
                copy.type = "button";
                copy.addEventListener("click", () => openTodoDialog(todo));
                const title = make("strong", "calendar-todo-title", todo.title || "未命名待办");
                if (todo.status === "COMPLETED") {
                    title.classList.add("is-completed");
                }
                const meta = [
                    todo.dueAt ? formatDateTime(todo.dueAt) : "未设置截止时间",
                    todo.category || "未分类",
                    reminderSummary(todo)
                ].filter(Boolean).join(" · ");
                copy.append(title, make("span", "calendar-todo-meta", meta));
                if (todo.annotation) {
                    copy.append(make("span", "calendar-todo-note", todo.annotation));
                }
                row.append(checkbox, copy);
                todoList.append(row);
            });
    }

    function renderAgenda() {
        agenda.replaceChildren();
        scheduleTitle.textContent = fullDate(state.selectedDate);
        const selectedWeekday = dateStrip.querySelector(".is-active span")?.textContent;
        if (selectedWeekday) {
            scheduleTitle.append(` · 星期${selectedWeekday}`);
        }
        const selectedKey = dateKey(state.selectedDate);
        const items = [];
        state.events
            .filter((event) => event.status !== "CANCELLED" && dateKey(new Date(event.startAt)) === selectedKey)
            .forEach((event) => items.push({ kind: "event", at: event.startAt, data: event }));
        state.todos
            .filter((todo) => todo.dueAt && todo.status !== "COMPLETED"
                && dateKey(new Date(todo.dueAt)) === selectedKey)
            .forEach((todo) => items.push({ kind: "todo", at: todo.dueAt, data: todo }));
        items.sort((left, right) => compareCalendarTimes(left.at, right.at));
        if (!items.length) {
            agendaStatus.textContent = "这一天没有日程或待办。";
            appendAgendaSlots(new Map());
            return;
        }
        agendaStatus.textContent = "";
        const byHour = new Map();
        items.forEach((item) => {
            const row = make("button", `calendar-agenda-item is-${item.kind}`);
            row.type = "button";
            const time = make("time", "calendar-agenda-time", formatTime(new Date(item.at), hasSubMinutePrecision(item.at)));
            const copy = make("span", "calendar-agenda-copy");
            copy.append(
                make("strong", "", item.data.title || (item.kind === "todo" ? "未命名待办" : "未命名日程")),
                make("span", "", item.kind === "todo"
                    ? `待办 · ${item.data.category || "未分类"}`
                    : (item.data.seriesId ? (item.data.moved ? "周期 · 已改期 · " : "周期 · ") : "") + agendaEventMeta(item.data))
            );
            const reminder = reminderSummary(item.data);
            if (reminder) {
                copy.append(make("span", "calendar-reminder-chip", reminder));
            }
            row.append(time, copy);
            if (item.kind === "event") {
                row.addEventListener("click", () => openEventDialog(item.data));
            } else {
                row.addEventListener("click", () => openTodoDialog(item.data));
            }
            const hour = new Date(item.at).getHours();
            if (!byHour.has(hour)) byHour.set(hour, []);
            byHour.get(hour).push(row);
        });
        appendAgendaSlots(byHour);
    }

    function appendAgendaSlots(byHour) {
        const first = Math.min(8, ...byHour.keys());
        const last = Math.max(18, ...byHour.keys());
        for (let hour = first; hour <= last; hour += 1) {
            const slot = make("div", "calendar-concept-slot");
            const time = make("time", "", `${String(hour).padStart(2, "0")}:00`);
            const events = make("div");
            events.append(...(byHour.get(hour) ?? []));
            slot.append(time, events);
            agenda.append(slot);
        }
    }

    function agendaEventMeta(event) {
        const start = formatTime(new Date(event.startAt), hasSubMinutePrecision(event.startAt));
        const end = showEndTime && event.endAt ? ` - ${formatTime(new Date(event.endAt), hasSubMinutePrecision(event.endAt))}` : "";
        return `日程 · ${start}${end}`;
    }

    function hasAgendaItem(date) {
        const key = dateKey(date);
        return state.events.some((event) => event.status !== "CANCELLED"
                && dateKey(new Date(event.startAt)) === key)
            || state.todos.some((todo) => todo.dueAt && todo.status !== "COMPLETED"
                && dateKey(new Date(todo.dueAt)) === key);
    }

    function openTodoDialog(todo = null) {
        todoDialog.dialog.dataset.id = todo?.id || "";
        todoDialog.heading.textContent = todo ? "编辑待办" : "新增待办";
        todoDialog.title.value = todo?.title || "";
        todoDialog.dueAt.value = todo?.dueAt ? toDateTimeLocal(todo.dueAt, true) : "";
        todoDialog.category.value = todo?.category || "";
        todoDialog.annotation.value = todo?.annotation || "";
        todoDialog.reminder.setValues(todo);
        todoDialog.dialog.showModal();
    }

    async function renderLinkedMaterials(eventId) {
        const { dialog, links } = eventDialog;
        links.replaceChildren();
        if (!eventId) return;
        const result = await context.query("calendar.material.links", { eventId });
        if (!dialog.open || dialog.dataset.id !== eventId) return;
        if (!result.items?.length) return;
        links.append(make("strong", "", "关联资料"));
        for (const link of result.items) {
            const row = make("div", "calendar-dialog-footer");
            const open = make("button", "calendar-secondary-button", link.title);
            open.type = "button";
            open.disabled = !link.available;
            open.addEventListener("click", () => void openLinkedMaterial(context, eventId, link).catch(showError));
            const remove = make("button", "calendar-secondary-button", "解除关联");
            remove.type = "button";
            remove.addEventListener("click", async () => {
                if (!window.confirm("解除与「" + link.title + "」的关联？不会删除资料。")) return;
                remove.disabled = true;
                try {
                    await runAction("calendar.material.unlink", { id: link.id });
                    if (dialog.open && dialog.dataset.id === eventId) await renderLinkedMaterials(eventId);
                } catch (error) {
                    remove.disabled = false;
                    showError(error);
                }
            });
            row.append(open, remove);
            links.append(row);
        }
    }

    function openEventDialog(event = null) {
        eventDialog.dialog.dataset.id = event?.id || "";
        eventDialog.heading.textContent = event?.seriesId ? "编辑本次 · " + event.timeZone : event ? "编辑日程" : "新增日程";
        eventDialog.configureSeries(event);
        eventDialog.title.value = event?.title || "";
        eventDialog.title.disabled = Boolean(event);
        eventDialog.startAt.value = event?.startAt ? toDateTimeLocal(event.startAt, true) : toDateTimeLocal(new Date());
        eventDialog.endAt.value = event?.endAt ? toDateTimeLocal(event.endAt, true) : "";
        eventDialog.reminder.setValues(event);
        eventDialog.cancel.hidden = !event;
        eventDialog.dialog.showModal();
        void renderLinkedMaterials(event?.seriesId ? "" : event?.id).catch(showError);
    }

    function createTodoDialog() {
        const dialog = make("dialog", "calendar-dialog");
        const form = make("form", "calendar-dialog-form");
        form.method = "dialog";
        const heading = make("h2", "calendar-dialog-title", "新增待办");
        const title = field("标题", "input").control;
        title.required = true;
        const dueAt = field("截止时间", "input").control;
        dueAt.type = "datetime-local";
        dueAt.step = "1";
        const category = field("分类", "input").control;
        const annotation = field("批注", "textarea").control;
        annotation.maxLength = 500;
        const reminder = createReminderControl();
        const footer = make("footer", "calendar-dialog-footer");
        const cancel = make("button", "calendar-secondary-button", "取消");
        cancel.type = "button";
        const submit = make("button", "calendar-primary-button", "保存");
        submit.type = "submit";
        footer.append(cancel, submit);
        form.append(
            heading,
            labeled("标题", title),
            labeled("截止时间", dueAt),
            labeled("分类", category),
            labeled("批注", annotation),
            reminder.container,
            footer
        );
        dialog.append(form);
        cancel.addEventListener("click", () => dialog.close());
        form.addEventListener("submit", async (event) => {
            event.preventDefault();
            submit.disabled = true;
            try {
                const id = dialog.dataset.id;
                const argumentsValue = {
                    title: title.value.trim(),
                    dueAt: dueAt.value ? new Date(dueAt.value).toISOString() : "",
                    category: category.value.trim(),
                    annotation: annotation.value.trim(),
                    reminderEnabled: reminder.enabled.checked,
                    reminderOffsetMinutes: Number(reminder.offset.value)
                };
                if (id) {
                    await runAction("calendar.todo.update", { id, ...argumentsValue });
                } else {
                    await runAction("calendar.todo.create", argumentsValue);
                }
                dialog.close();
                await refreshData();
            } catch (error) {
                showError(error);
            } finally {
                submit.disabled = false;
            }
        });
        return { dialog, heading, title, dueAt, category, annotation, reminder };
    }

    function createEventDialog() {
        const dialog = make("dialog", "calendar-dialog");
        const form = make("form", "calendar-dialog-form");
        form.method = "dialog";
        const heading = make("h2", "calendar-dialog-title", "新增日程");
        const title = field("标题", "input").control;
        title.required = true;
        const startAt = field("开始时间", "input").control;
        startAt.type = "datetime-local";
        startAt.step = "1";
        startAt.required = true;
        const endAt = field("结束时间", "input").control;
        endAt.type = "datetime-local";
        endAt.step = "1";
        const reminder = createReminderControl();
        const footer = make("footer", "calendar-dialog-footer");
        const links = make("section", "calendar-linked-materials");
        let occurrence = null;
        const weekly = make("input");
        weekly.type = "checkbox";
        const repeat = labeled("每周同一时间重复", weekly);
        const until = field("截止日期（留空表示长期，不带提醒）", "input");
        until.control.type = "date";
        const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const zoneInfo = make("small", "", "按当地钟点重复 · " + zone);
        function updateSeries() {
            reminder.container.hidden = Boolean(occurrence) || weekly.checked;
            endAt.required = Boolean(occurrence) || weekly.checked;
            until.field.hidden = zoneInfo.hidden = !weekly.checked;
        }
        weekly.addEventListener("change", updateSeries);
        const cancelSeries = make("button", "calendar-danger-button", "取消整个系列");
        cancelSeries.type = "button";
        const cancelEvent = make("button", "calendar-danger-button", "取消日程");
        cancelEvent.type = "button";
        const cancel = make("button", "calendar-secondary-button", "关闭");
        cancel.type = "button";
        const submit = make("button", "calendar-primary-button", "保存");
        submit.type = "submit";
        function configureSeries(event) {
            occurrence = event?.seriesId ? event : null;
            weekly.checked = false;
            repeat.hidden = Boolean(event);
            until.control.value = "";
            cancelSeries.hidden = !occurrence;
            cancelEvent.textContent = occurrence ? "取消本次" : "取消日程";
            submit.textContent = occurrence ? "仅改本次" : "保存";
            updateSeries();
        }
        cancelSeries.addEventListener("click", async () => {
            if (!occurrence || !window.confirm("取消「" + occurrence.title + "」整个系列（含全部场次）？")) return;
            try {
                await runAction("calendar.series.cancel", { scope: "ALL",
                    seriesId: occurrence.seriesId, revision: occurrence.revision });
                dialog.close();
                await refreshData();
            } catch (error) { showError(error); }
        });
        footer.append(cancelEvent, cancel, submit);
        form.append(
            heading,
            labeled("标题", title),
            labeled("开始时间", startAt),
            labeled("结束时间", endAt),
            repeat, until.field, zoneInfo, cancelSeries,
            reminder.container,
            links,
            footer
        );
        dialog.append(form);
        cancel.addEventListener("click", () => dialog.close());
        cancelEvent.addEventListener("click", async () => {
            const id = dialog.dataset.id;
            if (!id || !window.confirm(occurrence ? "只取消这一次？其他场次不变。" : "取消这条日程？")) {
                return;
            }
            try {
                if (occurrence) {
                    await runAction("calendar.series.exception", {
                        seriesId: occurrence.seriesId, revision: occurrence.revision,
                        occurrenceDate: occurrence.occurrenceDate, operation: "CANCEL"
                    });
                } else await runAction("calendar.event.cancel", { eventId: id });
                dialog.close();
                await refreshData();
            } catch (error) {
                showError(error);
            }
        });
        form.addEventListener("submit", async (event) => {
            event.preventDefault();
            submit.disabled = true;
            try {
                const id = dialog.dataset.id;
                if (occurrence) {
                    if (!window.confirm("仅改期当前这一场，其他场次不变？")) return;
                    await runAction("calendar.series.exception", {
                        seriesId: occurrence.seriesId, revision: occurrence.revision,
                        occurrenceDate: occurrence.occurrenceDate, operation: "MOVE",
                        newStartAt: calendarLocalOffset(startAt.value), newEndAt: calendarLocalOffset(endAt.value)
                    });
                } else if (!id && weekly.checked) {
                    const args = { title: title.value.trim(), timeZone: zone,
                        startAt: calendarLocalOffset(startAt.value), endAt: calendarLocalOffset(endAt.value),
                        ...(until.control.value ? { untilDate: until.control.value } : {}) };
                    const ending = args.untilDate ? "至 " + args.untilDate : "长期重复";
                    if (!window.confirm("从 " + args.startAt + " 起每周重复「" + args.title + "」，" + ending + "，确定创建？")) return;
                    await runAction("calendar.series.create", args);
                } else if (id) {
                    await runAction("calendar.event.reschedule", {
                        eventId: id,
                        newStartAt: new Date(startAt.value).toISOString(),
                        ...(endAt.value ? { newEndAt: new Date(endAt.value).toISOString() } : {}),
                        reminderEnabled: reminder.enabled.checked,
                        reminderOffsetMinutes: Number(reminder.offset.value)
                    });
                } else {
                    await runAction("calendar.event.create", {
                        title: title.value.trim(),
                        startAt: new Date(startAt.value).toISOString(),
                        ...(endAt.value ? { endAt: new Date(endAt.value).toISOString() } : {}),
                        reminderEnabled: reminder.enabled.checked,
                        reminderOffsetMinutes: Number(reminder.offset.value)
                    });
                }
                dialog.close();
                await refreshData();
            } catch (error) {
                showError(error);
            } finally {
                submit.disabled = false;
            }
        });
        return { dialog, heading, title, startAt, endAt, reminder, links, configureSeries, cancel: cancelEvent };
    }

    async function loadWeather() {
        // 新鲜缓存优先；定位不可用或拒绝时保留上次天气，并始终开放手动城市查询作为降级路径。
        if (state.weather && Date.now() - state.weather.savedAt < WEATHER_TTL) {
            renderWeather(state.weather);
            return;
        }
        if (!navigator.geolocation) {
            renderWeatherStatus(state.weather ? "定位不可用，显示上次天气" : "定位不可用，可手动输入城市");
            return;
        }
        renderWeatherStatus("正在获取位置…");
        navigator.geolocation.getCurrentPosition(
            async (position) => {
                try {
                    await fetchWeather(
                        position.coords.latitude,
                        position.coords.longitude,
                        "当前位置"
                    );
                } catch (error) {
                    renderWeatherStatus("天气读取失败，可手动输入城市");
                }
            },
            () => renderWeatherStatus(state.weather
                ? "定位未授权，显示上次天气"
                : "定位未授权，可手动输入城市"),
            { enableHighAccuracy: false, timeout: 8000, maximumAge: 15 * 60 * 1000 }
        );
    }

    async function loadWeatherByCity(city) {
        renderWeatherStatus(`正在查询 ${city}…`);
        try {
            const response = await fetch(
                `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(city)}&count=1&language=zh&format=json`
            );
            if (!response.ok) {
                throw new Error("城市查询失败");
            }
            const payload = await response.json();
            const result = payload?.results?.[0];
            if (!result) {
                throw new Error("未找到城市");
            }
            await fetchWeather(result.latitude, result.longitude, result.name || city);
        } catch (error) {
            renderWeatherStatus(error?.message || "城市天气读取失败");
        }
    }

    async function fetchWeather(latitude, longitude, label) {
        const response = await fetch(
            `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}&current=temperature_2m,weather_code&timezone=auto`
        );
        if (!response.ok) {
            throw new Error("天气服务不可用");
        }
        const payload = await response.json();
        const current = payload?.current;
        if (!current) {
            throw new Error("天气数据为空");
        }
        const weather = {
            label,
            temperature: Math.round(Number(current.temperature_2m)),
            code: Number(current.weather_code),
            savedAt: Date.now()
        };
        state.weather = weather;
        try {
            localStorage.setItem(WEATHER_CACHE_KEY, JSON.stringify(weather));
        } catch {
            // 缓存失败不影响当前天气显示。
        }
        renderWeather(weather);
    }

    function renderWeather(weather) {
        const label = WEATHER_LABELS.get(Number(weather.code)) || "天气";
        weatherText.textContent = `${weather.label} · ${label} ${weather.temperature}°C`;
        weatherText.title = `更新于 ${formatTime(new Date(weather.savedAt))}`;
    }

    function renderWeatherStatus(message) {
        weatherText.textContent = message;
    }

    function readWeatherCache() {
        try {
            const value = JSON.parse(localStorage.getItem(WEATHER_CACHE_KEY) || "null");
            return value && Number.isFinite(Number(value.savedAt)) ? value : null;
        } catch {
            return null;
        }
    }

    async function runAction(actionId, argumentsValue) {
        // UI 不自行判定授权，只把动作交给宿主；非完成状态转换为当前视图可展示的错误消息。
        const result = await context.executeAction(actionId, argumentsValue, true);
        if (result?.status && !String(result.status).startsWith("COMPLETED")) {
            throw new Error(result.steps?.at(-1)?.message || "动作执行失败");
        }
        return result;
    }

    function showError(error) {
        context.toast(error?.message || "日历操作失败", { error: true });
    }

    function formatTime(value, includeSeconds = false, includeMilliseconds = false) {
        const date = value instanceof Date ? value : new Date(value);
        if (Number.isNaN(date.getTime())) {
            return "—";
        }
        const minutes = String(date.getMinutes()).padStart(2, "0");
        const seconds = String(date.getSeconds()).padStart(2, "0");
        const fractional = includeMilliseconds && date.getMilliseconds() !== 0
            ? `.${String(date.getMilliseconds()).padStart(3, "0")}`
            : "";
        if (hourFormat === "12") {
            const suffix = date.getHours() >= 12 ? "下午" : "上午";
            const hour = date.getHours() % 12 || 12;
            return `${suffix} ${hour}:${minutes}${includeSeconds ? `:${seconds}${fractional}` : ""}`;
        }
        return `${String(date.getHours()).padStart(2, "0")}:${minutes}`
            + (includeSeconds ? `:${seconds}${fractional}` : "");
    }

    function formatDateTime(value, includeSeconds = false) {
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) {
            return "时间未设置";
        }
        const includePrecision = includeSeconds || hasSubMinutePrecision(date);
        return `${date.getMonth() + 1} 月 ${date.getDate()} 日 ${formatTime(
            date,
            includePrecision,
            date.getMilliseconds() !== 0
        )}`;
    }

    function hasSubMinutePrecision(value) {
        const date = value instanceof Date ? value : new Date(value);
        return !Number.isNaN(date.getTime())
            && (date.getSeconds() !== 0 || date.getMilliseconds() !== 0);
    }

    function fullDate(date) {
        return `${date.getFullYear()} 年 ${date.getMonth() + 1} 月 ${date.getDate()} 日`;
    }

    function toDateTimeLocal(value, includeSeconds = false) {
        const date = value instanceof Date ? value : new Date(value);
        if (Number.isNaN(date.getTime())) {
            return "";
        }
        const local = new Date(date.getTime() - date.getTimezoneOffset() * 60_000);
        return local.toISOString().slice(0, includeSeconds ? 19 : 16);
    }

    function dateKey(date) {
        return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
    }

    function iconButton(context, iconName, label, id) {
        const button = make("button", "calendar-icon-button");
        button.type = "button";
        button.setAttribute("aria-label", label);
        button.title = label;
        if (id) {
            button.id = id;
        }
        button.innerHTML = context.icon(iconName, 18);
        return button;
    }

    /** 创建日程和待办共用的提醒开关与提前量选择。 */
    function createReminderControl() {
        const enabled = make("input", "calendar-check");
        enabled.type = "checkbox";
        const offset = make("select", "calendar-field");
        [0, 5, 10, 15, 30, 60, 120, 1440].forEach((minutes) => {
            const option = make("option", "", minutes === 0 ? "到点提醒" : `提前 ${minutes} 分钟`);
            option.value = String(minutes);
            offset.append(option);
        });
        const toggle = make("label", "calendar-reminder-toggle");
        toggle.append(enabled, make("span", "", "提醒我"));
        const offsetField = labeled("提前时间", offset);
        const container = make("div", "calendar-reminder-settings");
        const note = make(
            "p",
            "calendar-reminder-note",
            "测试版：窗口完整可见时的自定义弹窗尚未接入；最小化或被遮挡时使用 Windows 通知。"
        );
        container.append(toggle, offsetField, note);
        const update = () => {
            offsetField.hidden = !enabled.checked;
            offset.disabled = !enabled.checked;
        };
        enabled.addEventListener("change", update);
        return {
            container,
            enabled,
            offset,
            setValues(item = null) {
                enabled.checked = item?.reminderEnabled === true;
                const minutes = clamp(
                    Number(item?.reminderOffsetMinutes ?? defaultReminderMinutes),
                    0,
                    10_080
                );
                if (![...offset.options].some((option) => option.value === String(minutes))) {
                    const option = make("option", "", `提前 ${minutes} 分钟`);
                    option.value = String(minutes);
                    offset.append(option);
                }
                offset.value = String(minutes);
                update();
            }
        };
    }

    function reminderSummary(item) {
        return item?.reminderEnabled && item.remindAt
            ? `提醒 ${formatDateTime(item.remindAt, true)}`
            : "";
    }

    function labeled(label, control) {
        const wrapper = make("label", "calendar-field-label");
        wrapper.append(make("span", "", label), control);
        return wrapper;
    }

    function field(label, tag) {
        const control = make(tag, "calendar-field");
        const wrapper = labeled(label, control);
        return { field: wrapper, control };
    }
}

function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
}
