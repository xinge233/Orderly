import "./calendar-layout.css";

function mount(workspace) {
    const find = selector => workspace.querySelector(selector);
    const schedule = find(".calendar-schedule-panel");
    if (!schedule || workspace.classList.contains("calendar-concept")) return;
    workspace.classList.add("calendar-concept");
    const rail = document.createElement("div");
    rail.className = "calendar-concept-rail";
    rail.append(find(".calendar-mini"), find(".calendar-todo-panel"));
    const now = document.createElement("div");
    now.className = "calendar-concept-now";
    now.append(find(".calendar-clock"), find(".calendar-weather"));
    schedule.querySelector("header").append(now);
    workspace.prepend(rail, schedule);
    find(".calendar-hero").remove();
    find(".calendar-grid").remove();
    const heading = schedule.querySelector("h2");
    const add = schedule.querySelector(".calendar-icon-button");
    add.append("新增日程");
    const agenda = find(".calendar-agenda");
    const strip = find(".calendar-date-strip");
    const sectionTitle = document.createElement("h3");
    sectionTitle.textContent = "日程表";
    const bar = document.createElement("header");
    const status = document.createElement("small");
    bar.className = "calendar-concept-agenda-head";
    bar.append(sectionTitle, status, add);
    agenda.before(bar);
    let scheduled = false;
    function refresh() {
        heading.textContent = find(".calendar-day.is-selected")?.getAttribute("aria-label") || "日程管理";
        const weekday = strip.querySelector(".is-active span")?.textContent;
        if (weekday) heading.append(" · 星期" + weekday);
        const empty = agenda.querySelector(".calendar-empty");
        status.textContent = empty?.textContent || "";
        const rows = [...agenda.querySelectorAll(".calendar-agenda-item")];
        agenda.replaceChildren();
        const byHour = Map.groupBy(rows, row => Number(row.querySelector("time").textContent.split(":")[0]));
        const first = Math.min(8, ...byHour.keys());
        const last = Math.max(18, ...byHour.keys());
        for (let hour = first; hour <= last; hour++) {
            const slot = document.createElement("div");
            slot.className = "calendar-concept-slot";
            const time = document.createElement("time");
            time.textContent = String(hour).padStart(2, "0") + ":00";
            const events = document.createElement("div");
            events.append(...(byHour.get(hour) || []));
            slot.append(time, events);
            agenda.append(slot);
        }
    }
    refresh();
    const observer = new MutationObserver(() => {
        if (!workspace.isConnected) {
            observer.disconnect();
            return;
        }
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(() => {
            scheduled = false;
            if (!workspace.isConnected) return;
            refresh();
            observer.takeRecords();
        });
    });
    observer.observe(agenda, {childList:true});
    observer.observe(strip, {childList:true});
}
new MutationObserver(records => {
    for (const record of records) for (const node of record.addedNodes) {
        if (!(node instanceof Element)) continue;
        const workspace = node.matches(".calendar-workspace") ? node : node.querySelector(".calendar-workspace");
        if (workspace) mount(workspace);
    }
}).observe(document.body, {childList:true, subtree:true});
document.querySelectorAll(".calendar-workspace").forEach(mount);
