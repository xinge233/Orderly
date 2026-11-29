import "./calendar-layout.css";

function mount(workspace) {
    const find = selector => workspace.querySelector(selector);
    const schedule = find(".calendar-schedule-panel");
    if (!schedule || workspace.classList.contains("calendar-concept")) return;
    workspace.classList.add("calendar-concept");
    const rail = document.createElement("div");
    rail.className = "calendar-concept-rail";
    rail.append(find(".calendar-mini"), find(".calendar-space"), find(".calendar-todo-panel"));
    const extras = document.createElement("details");
    const summary = document.createElement("summary");
    summary.textContent = "时钟、天气与顶部文本";
    extras.append(summary, find(".calendar-date-line"), find(".calendar-focus-title"));
    rail.append(extras);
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
    agenda.before(sectionTitle);
    function refresh() {
        heading.textContent = find(".calendar-day.is-selected")?.getAttribute("aria-label") || "日程管理";
        const rows = [...agenda.querySelectorAll(".calendar-agenda-item")];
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
        if (!workspace.isConnected) { observer.disconnect(); return; }
        if (!agenda.querySelector(".calendar-concept-slot")) refresh();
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
