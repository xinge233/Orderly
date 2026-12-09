const VISIBLE_DISKS = 3;
const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });
const percentFormat = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1, style: "percent" });

function capacity(bytes) {
    if (bytes == null) return "未知";
    const units = ["B", "KiB", "MiB", "GiB", "TiB"];
    const unit = Math.min(Math.floor(Math.log(Math.max(bytes, 1)) / Math.log(1024)), units.length - 1);
    return `${Number((bytes / 1024 ** unit).toFixed(1))} ${units[unit]}`;
}

export function renderRecycleBin(container, state, actions, make) {
    const page = make("div", "history-recycle");
    container.append(page);
    const button = (label, listener) => {
        const control = make("button", "history-recycle__action", label);
        control.type = "button";
        control.disabled = !listener;
        if (listener) control.addEventListener("click", listener);
        return control;
    };
    if (state.error) {
        const message = make("p", "", state.error);
        message.setAttribute("role", "status");
        page.append(message, button("重试", actions.refresh));
        return;
    }
    if (state.loading || !state.payload) {
        const message = make("p", "", "正在统计回收站占用…");
        message.setAttribute("role", "status");
        page.append(message);
        return;
    }
    const { volumes, entries } = state.payload;
    const disks = make("div", "history-recycle__disks");
    const select = (id) => {
        state.volume = id;
        actions.redraw();
        document.querySelector("#history-recycle-volume")?.focus();
    };
    const heading = make("div", "history-recycle__heading");
    heading.append(make("h2", "", "按盘占用"), button("刷新", actions.refresh));
    page.append(heading, disks);
    const ordered = [...volumes].sort((left, right) => right.measuredBytes - left.measuredBytes);
    for (const volume of ordered.slice(0, state.expanded ? undefined : VISIBLE_DISKS)) {
        const disk = make("section", "history-recycle__disk");
        const name = button(volume.label, () => select(volume.id));
        name.setAttribute("aria-pressed", String(state.volume === volume.id));
        const known = volume.complete && volume.thresholdBytes > 0;
        const ratio = known ? volume.measuredBytes / volume.thresholdBytes : 0;
        const displayed = Math.min(ratio, 1);
        const chart = make("div", "history-recycle__chart");
        const used = known ? percentFormat.format(ratio) : "未知";
        const unused = known ? percentFormat.format(1 - displayed) : "未知";
        const ring = make("div", "history-recycle__ring");
        ring.dataset.known = String(known);
        ring.dataset.overLimit = String(ratio >= 1);
        ring.style.setProperty("--recycle-used", `${displayed * 100}%`);
        ring.style.setProperty("--recycle-start", `${270 - displayed * 180}deg`);
        ring.append(make("span", "", `${volume.complete ? "" : "至少 "}${capacity(volume.measuredBytes)} / ${capacity(volume.thresholdBytes)}`));
        chart.append(make("span", "history-recycle__used", `已占用 ${used}`), ring,
            make("span", "history-recycle__unused", `未占用 ${unused}`));
        disk.append(name, chart);
        disks.append(disk);
    }
    if (!volumes.length) disks.append(make("p", "", "暂无可显示的磁盘"));
    if (volumes.length > VISIBLE_DISKS) {
        const toggle = button(state.expanded ? "收起" : `展开全部（${volumes.length}） ⌄`, () => {
            state.expanded = !state.expanded;
            actions.redraw();
            document.querySelector("#history-recycle-expand")?.focus();
        });
        toggle.id = "history-recycle-expand";
        toggle.setAttribute("aria-expanded", String(state.expanded));
        page.append(toggle);
    }

    const listHeading = make("div", "history-recycle__heading history-recycle__list-heading");
    listHeading.append(make("h2", "", "回收站文件"));
    const filter = make("select", "history-filter");
    filter.id = "history-recycle-volume";
    filter.setAttribute("aria-label", "按磁盘筛选回收站文件");
    for (const [id, label] of [["", "全部"], ...ordered.map((volume) => [volume.id, volume.label])]) {
        const option = make("option", "", label);
        option.value = id;
        filter.append(option);
    }
    filter.value = state.volume;
    filter.addEventListener("change", () => select(filter.value));
    listHeading.append(filter);
    page.append(listHeading);
    const visible = entries.filter((entry) => !state.volume || entry.volumeId === state.volume);
    if (!visible.length) {
        page.append(make("p", "history-recycle__empty", "暂无回收站条目"));
        return;
    }
    const table = make("table", "history-recycle__table");
    const head = table.createTHead().insertRow();
    for (const title of ["名称", "移除时间", "占用", "快捷跳转", "恢复"]) {
        const cell = make("th", "", title);
        cell.scope = "col";
        head.append(cell);
    }
    const tbody = table.createTBody();
    for (const entry of visible) {
        const row = tbody.insertRow();
        row.insertCell().textContent = entry.name;
        if (entry.directory) row.cells[0].append(make("small", "", "整目录"));
        const time = new Date(entry.removedAt);
        row.insertCell().textContent = Number.isNaN(time.getTime()) ? "未知" : dateFormat.format(time);
        row.insertCell().textContent = capacity(entry.bytes);
        row.insertCell().append(button("跳转", actions.jump && (() => actions.jump(entry))));
        row.insertCell().append(button("恢复", actions.restore && ((event) => actions.restore(entry, event.currentTarget))));
    }
    const scroll = make("div", "history-recycle__table-scroll");
    scroll.append(table);
    page.append(scroll);
}
