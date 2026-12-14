/**
 * 文件管理器视图。
 *
 * 所有真实文件访问经模块 Query/Action 和宿主运行时完成。界面只持有根 ID、根内相对
 * 路径和短时读取令牌，不自行拼接绝对路径，也不把文件内容写入本地存储。
 */

const TEXT_EXTENSIONS = new Set([
    "txt", "md", "json", "jsonl", "csv", "tsv", "log", "xml", "yaml", "yml",
    "html", "htm", "css", "js", "mjs", "cjs", "ts", "tsx", "jsx", "java",
    "py", "ps1", "cmd", "bat", "sh", "sql", "ini", "toml"
]);

function text(value, fallback = "") {
    return typeof value === "string" && value.trim() ? value : fallback;
}

function joinPath(parent, name) {
    const parts = [parent, name]
        .flatMap((value) => String(value ?? "").split(/[\\/]+/))
        .filter(Boolean);
    return parts.join("/");
}

function parentPath(path) {
    const parts = String(path ?? "").split("/").filter(Boolean);
    parts.pop();
    return parts.join("/");
}

function extensionOf(name) {
    const value = String(name ?? "");
    const dot = value.lastIndexOf(".");
    return dot < 0 ? "" : value.slice(dot + 1).toLowerCase();
}

function isTextEntry(entry) {
    return entry && !entry.directory && TEXT_EXTENSIONS.has(extensionOf(entry.name));
}

const READABLE_DOCUMENT_EXTENSIONS = new Set([
    "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx",
    "png", "jpg", "jpeg", "bmp", "tif", "tiff", "webp"
]);

function isReadableEntry(entry) {
    return isTextEntry(entry)
        || (entry && !entry.directory && READABLE_DOCUMENT_EXTENSIONS.has(extensionOf(entry.name)));
}

const AI_RISK_OPTIONS = [
    {
        value: "READ_ONLY",
        label: "只读",
        description: "AI 可查询、浏览和读取文件，不能修改。"
    },
    {
        value: "WRITE",
        label: "写入",
        description: "AI 可创建、写入、移动和恢复文件，不能移入回收站。"
    },
    {
        value: "DELETE",
        label: "删除",
        description: "AI 可调用已开放的文件动作；删除仍只进入项目回收站。"
    }
];

function normalizeAiRiskLevel(value, fallback = "READ_ONLY") {
    const normalized = String(value ?? "").trim().toUpperCase();
    return AI_RISK_OPTIONS.some((option) => option.value === normalized)
        ? normalized
        : fallback;
}

function aiRiskOption(value) {
    const normalized = normalizeAiRiskLevel(value);
    return AI_RISK_OPTIONS.find((option) => option.value === normalized);
}

function formatSize(size) {
    const value = Number(size);
    if (!Number.isFinite(value) || value < 0) return "—";
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    if (value < 1024 * 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`;
    return `${(value / 1024 / 1024 / 1024).toFixed(1)} GB`;
}

function formatTime(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("zh-CN");
}

function normalizeText(value) {
    return String(value ?? "").normalize("NFKC").toLocaleLowerCase("zh-CN");
}

const SEARCH_STOPS = {
    cancelled: "已取消", time: "达到 4 秒时间上限", entries: "达到目录项上限",
    depth: "达到搜索深度上限", results: "达到结果条数上限", bytes: "达到结果体积上限",
    skipped: "有无法读取或不属于当前授权范围的条目"
};

export function fileSearchSummary(result) {
    if (!Array.isArray(result?.entries) || result.count !== result.entries.length
            || typeof result.complete !== "boolean" || !Number.isInteger(result.scanned)
            || !Number.isInteger(result.skipped) || result.scanned < 0 || result.skipped < 0
            || result.entries.some((entry) => typeof entry?.path !== "string"
                || /^[A-Za-z]:|\\/.test(entry.path)
                || entry.path.split("/").some((s) => !s || s === "." || s === ".."))) {
        throw new TypeError("文件搜索结果无效，请重新搜索");
    }
    const scope = `已查 ${result.scanned} 个文件 · 跳过 ${result.skipped} 项`;
    if (!result.complete || result.skipped || result.stopReason) {
        const reason = SEARCH_STOPS[result.stopReason] || "仅覆盖部分目录";
        return `搜索未完成（${reason}） · 当前命中 ${result.count} 项 · ${scope}。请缩小范围或调整条件。`;
    }
    return `${result.count ? "找到 " + result.count + " 个文件" : "未找到匹配文件"} · ${scope}`;
}

export function fileSearchArguments(rootId, path, inputs, scanId) {
    const keyword = inputs.keyword?.trim();
    if (!rootId || !keyword) throw new TypeError("请选择已授权的目录并填写文件名关键词");
    const args = { rootId, path, keyword, scanId };
    for (const key of ["extension", "minBytes", "maxBytes", "maxDepth", "maxEntries", "limit", "from", "to"]) {
        const value = inputs[key]?.trim();
        if (value) args[key] = key === "from" || key === "to" ? new Date(value).toISOString() : value;
    }
    return args;
}

export default async function mount(root, context) {
    const make = context.element;
    const state = {
        roots: [],
        volumes: [],
        lastLocation: { volumeId: "", path: "" },
        computerLoading: true,
        activeRootId: "",
        path: "",
        entries: [],
        selectedPath: "",
        shortcuts: [],
        shortcutsLoaded: false,
        selectedShortcut: null,
        draft: null,
        checkingCreation: false,
        search: "",
        mode: "files",
        trash: [],
        preview: null,
        previewLoading: false,
        aiRiskLevel: "READ_ONLY",
        aiRiskAvailable: false,
        aiRiskLoading: true,
        aiRiskSaving: false,
        aiRiskReminderEnabled: context.settings?.aiRiskChangeReminderEnabled !== false,
        aiRiskDialogOpen: false,
        requestVersion: 0
    };

    function iconNode(name, size = 18, className = "") {
        const node = make("span", className);
        node.innerHTML = context.icon(name, size);
        return node;
    }

    function button(label, iconName, variant = "") {
        const node = make("button", ["fs-ui-button", variant].filter(Boolean).join(" "));
        node.type = "button";
        if (iconName) node.append(iconNode(iconName));
        node.append(make("span", "", label));
        return node;
    }

    function iconButton(label, iconName) {
        const node = make("button", "fs-ui-icon-button");
        node.type = "button";
        node.title = label;
        node.setAttribute("aria-label", label);
        node.append(iconNode(iconName, 18));
        return node;
    }

    function notify(message, error = false) {
        context.toast?.(message, error ? { error: true } : undefined);
    }

    function fail(error) {
        notify(error?.message || "文件操作失败", true);
    }

    const panel = make("section", "fs-ui");
    const titleId = "fs-ui-title";
    panel.setAttribute("aria-labelledby", titleId);

    const header = make("header", "fs-ui-header");
    const heading = make("div", "fs-ui-heading");
    const headingCopy = make("div");
    const title = make("h1", "", "文件管理器");
    title.id = titleId;
    headingCopy.append(
        make("p", "fs-ui-eyebrow", "LOCAL FILES"),
        title,
        make("p", "fs-ui-muted", "本地磁盘、项目回收站与本地文件摘要。")
    );
    heading.append(iconNode("folder", 26, "fs-ui-heading__icon"), headingCopy);

    const headerActions = make("div", "fs-ui-header__actions");
    const refreshButton = iconButton("刷新当前目录", "refresh");
    const aiRiskControl = make("button", "fs-ui-ai-risk");
    aiRiskControl.type = "button";
    const aiRiskTrack = make("span", "fs-ui-ai-risk__track");
    const aiRiskOptions = AI_RISK_OPTIONS.map((option) => {
        const item = make("span", "fs-ui-ai-risk__option", option.label);
        item.dataset.risk = option.value;
        aiRiskTrack.append(item);
        return item;
    });
    aiRiskControl.append(
        iconNode("shield", 16),
        make("span", "fs-ui-ai-risk__label", "AI 风险"),
        aiRiskTrack
    );
    headerActions.append(aiRiskControl, refreshButton);
    header.append(heading, headerActions);

    const notice = make("div", "fs-ui-notice");
    notice.append(
        iconNode("shield", 18, "fs-ui-notice__icon"),
        make(
            "span",
            "",
            "默认显示本地磁盘；网络映射盘不显示。点击磁盘即开启本次运行的只读访问，"
                + "手动变更仅对本次生效。浏览时每次只读取当前文件夹的直接子项；“搜索子目录”会在当前授权范围内按文件名查找。"
        )
    );

    const riskDialogTitleId = "fs-ui-risk-dialog-title";
    const riskDialogDescriptionId = "fs-ui-risk-dialog-description";
    const riskDialog = make("dialog", "fs-ui-risk-dialog");
    riskDialog.setAttribute("aria-labelledby", riskDialogTitleId);
    riskDialog.setAttribute("aria-describedby", riskDialogDescriptionId);
    const riskDialogPanel = make("section", "fs-ui-risk-dialog__panel");
    const riskDialogHeading = make("header", "fs-ui-risk-dialog__heading");
    const riskDialogTitle = make("h2", "", "切换 AI 风险上限？");
    riskDialogTitle.id = riskDialogTitleId;
    const riskDialogLevel = make("span", "fs-ui-risk-dialog__level");
    riskDialogHeading.append(make("p", "fs-ui-eyebrow", "AI RISK"), riskDialogTitle, riskDialogLevel);
    const riskDialogMessage = make("p", "fs-ui-risk-dialog__message");
    riskDialogMessage.id = riskDialogDescriptionId;
    const riskReminderLabel = make("label", "fs-ui-risk-dialog__remember");
    const riskReminderCheckbox = make("input");
    riskReminderCheckbox.type = "checkbox";
    const riskReminderCopy = make("span", "fs-ui-risk-dialog__remember-copy");
    riskReminderCopy.append(
        make("strong", "", "以后切换 AI 风险上限时不再提醒"),
        make("small", "", "可在模组设置的“AI 风险变更提醒”中重新开启。")
    );
    riskReminderLabel.append(riskReminderCheckbox, riskReminderCopy);
    riskReminderLabel.hidden = typeof context.saveSettings !== "function";
    const riskDialogActions = make("div", "fs-ui-risk-dialog__actions");
    const riskDialogCancel = button("取消", "close", "fs-ui-button--secondary");
    const riskDialogConfirm = button("确认切换", "check", "fs-ui-button--primary");
    riskDialogActions.append(riskDialogCancel, riskDialogConfirm);
    riskDialogPanel.append(
        riskDialogHeading,
        riskDialogMessage,
        riskReminderLabel,
        riskDialogActions
    );
    riskDialog.append(riskDialogPanel);

    const layout = make("div", "fs-ui-layout");
    const rootRail = make("aside", "fs-ui-roots");
    rootRail.setAttribute("aria-label", "已授权文件根");
    const browser = make("section", "fs-ui-browser");
    const detail = make("aside", "fs-ui-detail");
    detail.setAttribute("aria-label", "文件详情");
    const shortcutRails = {};
    const columns = [[rootRail, "left", "左侧快捷栏"], [detail, "right", "右侧快捷栏"]].map(
        ([content, side, label]) => {
            const column = make("div", `fs-ui-side fs-ui-side--${side}`);
            const shortcuts = make("section", "fs-ui-shortcuts");
            shortcuts.dataset.shortcutSide = side;
            shortcuts.setAttribute("aria-label", label);
            shortcutRails[side] = shortcuts;
            column.append(content, shortcuts);
            return column;
        }
    );
    layout.append(columns[0], browser, columns[1]);

    panel.append(header, notice, layout, riskDialog);
    root.replaceChildren(panel);

    const uploadInput = make("input");
    uploadInput.type = "file";
    uploadInput.hidden = true;
    panel.append(uploadInput);

    function activeRoot() {
        return state.roots.find((item) => item.id === state.activeRootId) || null;
    }

    function activeVolume() {
        return state.volumes.find((item) => item.rootId === state.activeRootId) || null;
    }

    function volumeRootIds() {
        return new Set(state.volumes.map((item) => item.rootId).filter(Boolean));
    }

    function formatCapacity(value) {
        const bytes = Number(value);
        if (!Number.isFinite(bytes) || bytes <= 0) return "容量未知";
        const units = ["B", "KB", "MB", "GB", "TB"];
        let amount = bytes;
        let index = 0;
        while (amount >= 1024 && index < units.length - 1) {
            amount /= 1024;
            index += 1;
        }
        return `${amount >= 10 || index === 0 ? amount.toFixed(0) : amount.toFixed(1)} ${units[index]}`;
    }

    function currentDirectory() {
        return state.mode === "trash" ? "" : state.path;
    }

    function updateAiRiskControl() {
        const option = aiRiskOption(state.aiRiskLevel);
        const optionIndex = AI_RISK_OPTIONS.findIndex((item) => item.value === option.value);
        const nextOption = AI_RISK_OPTIONS[(optionIndex + 1) % AI_RISK_OPTIONS.length];
        aiRiskControl.style.setProperty("--fs-risk-index", String(optionIndex));
        aiRiskOptions.forEach((item, index) => {
            item.classList.toggle("is-active", index === optionIndex);
        });
        aiRiskControl.disabled = state.aiRiskLoading
            || state.aiRiskSaving
            || state.aiRiskDialogOpen
            || !state.aiRiskAvailable;
        aiRiskControl.dataset.risk = option.value;
        aiRiskControl.dataset.busy = String(state.aiRiskLoading || state.aiRiskSaving);
        aiRiskControl.setAttribute("aria-busy", aiRiskControl.dataset.busy);
        aiRiskControl.setAttribute(
            "aria-label",
            state.aiRiskAvailable
                ? `AI 文件操作风险上限：${option.label}。点击切换为${nextOption.label}。`
                : "宿主尚未接入模块 AI 风险上限。"
        );
        aiRiskControl.title = state.aiRiskAvailable
            ? `AI 文件动作上限：${option.label}。${option.description} 点击切换为${nextOption.label}；文件根能力位仍单独生效。`
            : "宿主尚未接入模块 AI 风险上限。";
    }

    async function loadAiRiskLevel() {
        if (!context.aiRiskPolicy?.get) {
            state.aiRiskAvailable = false;
            state.aiRiskLoading = false;
            updateAiRiskControl();
            return;
        }
        state.aiRiskLoading = true;
        updateAiRiskControl();
        try {
            const payload = await context.aiRiskPolicy.get();
            const nextLevel = normalizeAiRiskLevel(payload?.actionAiRiskLevel, "");
            if (!nextLevel) {
                throw new Error("宿主返回了无效的 AI 风险上限");
            }
            state.aiRiskLevel = nextLevel;
            state.aiRiskAvailable = true;
        } catch (error) {
            state.aiRiskAvailable = false;
            fail(error);
        } finally {
            state.aiRiskLoading = false;
            updateAiRiskControl();
        }
    }

    function nextAiRiskOption() {
        const currentIndex = AI_RISK_OPTIONS.findIndex(
            (option) => option.value === state.aiRiskLevel
        );
        return AI_RISK_OPTIONS[(currentIndex + 1) % AI_RISK_OPTIONS.length];
    }

    let riskDialogResolve = null;
    let riskDialogReturnFocus = null;

    function riskDialogFocusNodes() {
        return [...riskDialogPanel.querySelectorAll(
            'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )].filter((node) => !node.hidden && node.getClientRects().length > 0);
    }

    function closeAiRiskDialog(result) {
        if (!riskDialog.open || !riskDialogResolve) return;
        riskDialog.close();
        state.aiRiskDialogOpen = false;
        const resolve = riskDialogResolve;
        riskDialogResolve = null;
        const returnFocus = riskDialogReturnFocus;
        riskDialogReturnFocus = null;
        updateAiRiskControl();
        if (returnFocus?.isConnected) {
            returnFocus.focus();
        }
        resolve(result);
    }

    function openAiRiskDialog(option, message) {
        riskDialogReturnFocus = document.activeElement;
        riskDialog.dataset.risk = option.value;
        riskDialogLevel.dataset.risk = option.value;
        riskDialogLevel.textContent = option.label;
        riskDialogMessage.textContent = message;
        riskReminderCheckbox.checked = false;
        if (!riskDialog.open) {
            riskDialog.showModal();
        }
        state.aiRiskDialogOpen = true;
        updateAiRiskControl();
        requestAnimationFrame(() => riskDialogCancel.focus());
        return new Promise((resolve) => {
            riskDialogResolve = resolve;
        });
    }

    function requestAiRiskConfirmation(option, message) {
        if (option.value === "READ_ONLY" || !state.aiRiskReminderEnabled) {
            return Promise.resolve({ confirmed: true, suppressReminder: false });
        }
        return openAiRiskDialog(option, message);
    }

    async function saveAiRiskReminderPreference(enabled) {
        if (typeof context.saveSettings !== "function") {
            throw new Error("宿主尚未接入模块设置保存");
        }
        const payload = await context.saveSettings({
            aiRiskChangeReminderEnabled: enabled
        });
        const savedEnabled = payload?.aiRiskChangeReminderEnabled !== false;
        if (savedEnabled !== enabled) {
            throw new Error("宿主未保存 AI 风险变更提醒设置");
        }
        state.aiRiskReminderEnabled = savedEnabled;
    }

    riskDialogCancel.addEventListener("click", () => {
        closeAiRiskDialog({ confirmed: false, suppressReminder: false });
    });
    riskDialogConfirm.addEventListener("click", () => {
        closeAiRiskDialog({
            confirmed: true,
            suppressReminder: !riskReminderLabel.hidden && riskReminderCheckbox.checked
        });
    });
    riskDialog.addEventListener("click", (event) => {
        if (event.target === riskDialog) {
            closeAiRiskDialog({ confirmed: false, suppressReminder: false });
        }
    });
    riskDialog.addEventListener("cancel", (event) => {
        event.preventDefault();
        closeAiRiskDialog({ confirmed: false, suppressReminder: false });
    });
    riskDialog.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
            event.preventDefault();
            closeAiRiskDialog({ confirmed: false, suppressReminder: false });
            return;
        }
        if (event.key !== "Tab") return;
        const focusable = riskDialogFocusNodes();
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
        }
    });

    async function changeAiRiskLevel(requested) {
        const normalized = normalizeAiRiskLevel(requested, "");
        const previous = state.aiRiskLevel;
        if (!normalized || normalized === previous) {
            updateAiRiskControl();
            return;
        }
        if (!state.aiRiskAvailable || !context.aiRiskPolicy?.set) {
            notify("宿主尚未接入模块 AI 风险上限", true);
            return;
        }
        const option = aiRiskOption(normalized);
        const warning = normalized === "DELETE"
            ? "删除权限允许 AI 调用全部文件动作。删除仍只会进入项目回收站，并继续经过确认、快照和审计。"
            : normalized === "WRITE"
                ? "写入权限允许 AI 创建、写入、移动和恢复文件；文件根仍需单独授予写入能力。"
                : "只读权限关闭 AI 的写入和删除动作，查询与读取仍受文件根能力位约束。";
        const confirmation = await requestAiRiskConfirmation(option, warning);
        if (!confirmation.confirmed) {
            updateAiRiskControl();
            return;
        }
        state.aiRiskSaving = true;
        updateAiRiskControl();
        try {
            const payload = await context.aiRiskPolicy.set(normalized);
            const nextLevel = normalizeAiRiskLevel(payload?.actionAiRiskLevel, "");
            if (!nextLevel) {
                throw new Error("宿主返回了无效的 AI 风险上限");
            }
            state.aiRiskLevel = nextLevel;
            if (confirmation.suppressReminder) {
                try {
                    await saveAiRiskReminderPreference(false);
                    notify(`AI 风险上限已设为“${aiRiskOption(state.aiRiskLevel).label}”，以后不再提醒`);
                } catch (error) {
                    notify(
                        `AI 风险上限已设为“${aiRiskOption(state.aiRiskLevel).label}”，但“不再提醒”设置未保存：${error?.message || "未知错误"}`,
                        true
                    );
                }
            } else {
                notify(`AI 风险上限已设为“${aiRiskOption(state.aiRiskLevel).label}”`);
            }
        } catch (error) {
            state.aiRiskLevel = previous;
            fail(error);
        } finally {
            state.aiRiskSaving = false;
            updateAiRiskControl();
        }
    }

    function cycleAiRiskLevel() {
        void changeAiRiskLevel(nextAiRiskOption().value);
    }

    function setBusy(element, busy, label = "处理中…") {
        if (!element) return;
        element.disabled = busy;
        element.dataset.busyLabel = busy ? label : "";
    }

    function renderRoots() {
        rootRail.replaceChildren();
        const headingNode = make("header", "fs-ui-panel-heading");
        headingNode.append(make("h2", "", "此电脑"));
        rootRail.append(headingNode);

        const computer = make(
            "button",
            `fs-ui-root fs-ui-root--computer${!state.activeRootId ? " is-active" : ""}`
        );
        computer.type = "button";
        computer.setAttribute("aria-pressed", String(!state.activeRootId));
        computer.append(
            iconNode("folder", 18),
            make("span", "fs-ui-root__label", "此电脑"),
            make("small", "fs-ui-root__caps", `${state.volumes.length} 个磁盘`)
        );
        computer.addEventListener("click", showComputer);
        rootRail.append(computer);

        state.volumes.forEach((volume) => {
            const row = make("div", "fs-ui-root-row");
            const item = make(
                "button",
                `fs-ui-root${volume.rootId === state.activeRootId ? " is-active" : ""}`
            );
            item.type = "button";
            item.dataset.volumeId = volume.id;
            item.setAttribute("aria-pressed", String(volume.rootId === state.activeRootId));
            item.append(
                iconNode("folder", 18),
                make("span", "fs-ui-root__label", text(volume.driveLetter, "本地磁盘")),
                make(
                    "small",
                    "fs-ui-root__caps",
                    volume.persistent
                        ? "只读 · 已记住"
                        : volume.authorized ? "只读 · 本次运行" : "点击以只读打开"
                )
            );
            item.addEventListener("click", () => openVolume(volume, item));
            row.append(item);
            if (volume.authorized && volume.rootId) {
                const revoke = iconButton("撤销磁盘只读授权", "close");
                revoke.classList.add("fs-ui-root__revoke");
                revoke.addEventListener("click", () => revokeRoot({
                    id: volume.rootId,
                    label: volume.displayName
                }, revoke));
                row.append(revoke);
            }
            rootRail.append(row);
        });

        const customRoots = state.roots.filter((root) => !volumeRootIds().has(root.id));
        if (customRoots.length) {
            const customHeading = make("header", "fs-ui-panel-heading fs-ui-panel-heading--nested");
            customHeading.append(make("h2", "", "已保存目录"));
            rootRail.append(customHeading);
        }
        if (!state.volumes.length && !customRoots.length) {
            const empty = make("div", "fs-ui-empty fs-ui-empty--compact");
            empty.append(
                iconNode("folder", 22),
                make("strong", "", "未发现可用本地磁盘"),
                make("p", "", "网络映射盘和未就绪设备不会显示。")
            );
            rootRail.append(empty);
        }
        customRoots.forEach((fileRoot) => {
            const row = make("div", "fs-ui-root-row");
            const item = make(
                "button",
                `fs-ui-root${fileRoot.id === state.activeRootId ? " is-active" : ""}`
            );
            item.type = "button";
            item.setAttribute("aria-pressed", String(fileRoot.id === state.activeRootId));
            item.append(
                iconNode("folder", 18),
                make("span", "fs-ui-root__label", text(fileRoot.label, "未命名文件根")),
                make(
                    "small",
                    "fs-ui-root__caps",
                    [fileRoot.read ? "读" : "", fileRoot.write ? "写" : "",
                        fileRoot.delete ? "回收站" : ""].filter(Boolean).join(" · ")
                )
            );
            item.addEventListener("click", () => {
                openAuthorizedRoot(fileRoot);
            });
            const revoke = iconButton("撤销该文件根授权", "close");
            revoke.classList.add("fs-ui-root__revoke");
            revoke.addEventListener("click", () => revokeRoot(fileRoot, revoke));
            row.append(item, revoke);
            rootRail.append(row);
        });
    }

    function replaceBrowser(children) {
        browser.replaceChildren(...children);
    }

    function browserHeader() {
        const root = activeRoot();
        const top = make("header", "fs-ui-browser__header");
        const crumb = make("nav", "fs-ui-breadcrumb");
        crumb.setAttribute("aria-label", "当前目录");
        const rootCrumb = make("button", "fs-ui-crumb", text(root?.label, "选择文件根"));
        rootCrumb.type = "button";
        rootCrumb.addEventListener("click", () => {
            state.path = "";
            state.selectedPath = "";
            loadDirectory();
        });
        crumb.append(rootCrumb);
        let cursor = "";
        state.path.split("/").filter(Boolean).forEach((part) => {
            crumb.append(make("span", "fs-ui-crumb__separator", "/"));
            cursor = joinPath(cursor, part);
            const partPath = cursor;
            const item = make("button", "fs-ui-crumb", part);
            item.type = "button";
            item.addEventListener("click", () => {
                state.path = partPath;
                state.selectedPath = "";
                loadDirectory();
            });
            crumb.append(item);
        });
        const toolbar = make("div", "fs-ui-toolbar");
        const up = iconButton("上一级", "up");
        up.disabled = !state.path || state.mode === "trash";
        up.addEventListener("click", () => {
            state.path = parentPath(state.path);
            state.selectedPath = "";
            loadDirectory();
        });
        const directoryVersion = state.requestVersion;
        const newFolder = button("新建目录", "folder", "fs-ui-button--secondary");
        newFolder.disabled = !activeRoot() || state.mode === "trash";
        newFolder.title = "在当前文件夹创建目录，点击其他位置时使用默认名称";
        newFolder.addEventListener("click", () => startCreation("mkdir", directoryVersion));
        const newText = button("新建文本", "file", "fs-ui-button--secondary");
        newText.disabled = !activeRoot() || state.mode === "trash";
        newText.title = "在当前文件夹创建空文本，点击其他位置时使用默认名称";
        newText.addEventListener("click", () => startCreation("text", directoryVersion));
        const upload = button("上传", "download", "fs-ui-button--secondary");
        upload.disabled = state.mode === "trash" || !activeRoot();
        upload.addEventListener("click", () => uploadInput.click());
        const trashButton = button(
            state.mode === "trash" ? "返回文件" : "回收站",
            "trash",
            "fs-ui-button--secondary"
        );
        trashButton.addEventListener("click", () => {
            state.mode = state.mode === "trash" ? "files" : "trash";
            state.selectedPath = "";
            state.preview = null;
            if (state.mode === "trash") loadTrash();
            else loadDirectory();
        });
        const largest = button("查找最大文件", "search", "fs-ui-button--secondary");
        largest.disabled = state.mode === "trash" || !activeRoot();
        const scanResults = make("section", "fs-ui-notice fs-ui-scan-results");
        scanResults.hidden = true;
        scanResults.setAttribute("aria-live", "polite");
        largest.addEventListener("click", () => findLargestFiles(largest, scanResults));
        const recursive = button("搜索子目录", "search", "fs-ui-button--secondary");
        recursive.disabled = state.mode === "trash" || !activeRoot();
        recursive.addEventListener("click", openFileSearch);
        toolbar.append(up, newFolder, newText, upload, recursive, largest, trashButton);
        top.append(crumb, toolbar);
        const container = document.createDocumentFragment();
        container.append(top, scanResults);
        return container;
    }

    function openFileSearch() {
        const selected = activeRoot();
        if (!selected || state.mode === "trash") return;
        const path = state.path;
        const dialog = make("dialog", "fs-ui-transfer fs-ui-name-search");
        dialog.setAttribute("aria-label", "搜索子目录");
        const form = make("form", "fs-ui-name-search__form");
        const fields = make("fieldset");
        const inputs = make("div", "fs-ui-name-search__grid");
        const advanced = make("details");
        const filters = make("div", "fs-ui-name-search__grid");
        advanced.append(make("summary", "", "修改时间、大小和搜索范围"), filters);

        function addInput(target, key, label, type, attrs = {}) {
            const group = make("label");
            const input = make("input");
            Object.assign(input, { name: key, type, ...attrs });
            group.append(make("span", "", label), input);
            target.append(group);
        }
        addInput(inputs, "keyword", "文件名包含", "search",
            { autofocus: true, required: true, maxLength: 255, placeholder: "输入文件名中的文字" });
        addInput(inputs, "extension", "扩展名（可选）", "text", { maxLength: 32, placeholder: "如 pdf" });
        addInput(filters, "from", "修改时间起（含）", "datetime-local");
        addInput(filters, "to", "修改时间止（含）", "datetime-local");
        addInput(filters, "minBytes", "最小字节数", "number", { min: 0 });
        addInput(filters, "maxBytes", "最大字节数", "number", { min: 0 });
        addInput(filters, "maxDepth", "子目录层数（0–32）", "number", { min: 0, max: 32, value: 12 });
        addInput(filters, "limit", "结果上限（1–30）", "number", { min: 1, max: 30, value: 20 });
        addInput(filters, "maxEntries", "检查条目上限（含起点）", "number", { min: 1, max: 20000, value: 20000 });
        fields.append(inputs, advanced);
        const submit = button("开始搜索", "search", "fs-ui-button--primary");
        submit.type = "submit";
        const stop = button("停止搜索", "close", "fs-ui-button--secondary");
        stop.hidden = true;
        const close = button("关闭", "close", "fs-ui-button--secondary");
        const actions = make("div", "fs-ui-transfer__actions");
        actions.append(close, stop, submit);
        const status = make("p", "fs-ui-name-search__summary");
        status.setAttribute("role", "status");
        const results = make("ol", "fs-ui-name-search__results");
        form.append(fields, actions);
        dialog.append(make("h3", "", "搜索子目录"),
            make("p", "", `范围：${selected.label} / ${path || "根目录"}。只查文件名，不读正文，不跟随链接。`),
            form, status, results);

        let scanId = "";
        function isCurrent() {
            return dialog.open && selected.id === state.activeRootId && path === state.path && state.mode === "files";
        }
        function addMatch(entry) {
            const locate = button(entry.path, "folder", "fs-ui-button--secondary");
            locate.title = "定位到文件所在目录";
            locate.setAttribute("aria-label", `定位到 ${entry.path}`);
            locate.addEventListener("click", async () => {
                if (!isCurrent()) return dialog.close();
                dialog.close();
                state.path = parentPath(entry.path);
                state.selectedPath = entry.path;
                if (await loadDirectory()) {
                    const row = browser.querySelector(".fs-ui-file-row.is-selected");
                    if (row) row.scrollIntoView({ block: "nearest" });
                    else fail(new Error("文件位置已变化，请重新搜索"));
                }
            });
            const item = make("li");
            item.append(locate, make("small", "", `${formatSize(entry.size)} · ${formatTime(entry.modifiedAt)}`));
            results.append(item);
        }
        form.addEventListener("input", () => {
            if (scanId || !status.textContent) return;
            results.replaceChildren();
            status.textContent = "条件已更新，请重新搜索。";
        });
        form.addEventListener("submit", async (event) => {
            event.preventDefault();
            if (scanId || !isCurrent()) return;
            results.replaceChildren();
            try {
                const args = fileSearchArguments(selected.id, path, Object.fromEntries(new FormData(form)), crypto.randomUUID());
                scanId = args.scanId;
                fields.disabled = submit.disabled = true;
                stop.hidden = stop.disabled = false;
                status.textContent = "正在搜索当前目录和子目录…";
                const result = await context.query("fs.search", args);
                if (!isCurrent()) return;
                status.textContent = fileSearchSummary(result);
                for (const entry of result.entries) addMatch(entry);
            } catch (error) {
                if (isCurrent()) status.textContent = error.message || "搜索失败，请重试";
            } finally {
                scanId = "";
                fields.disabled = submit.disabled = false;
                stop.hidden = true;
            }
        });
        stop.addEventListener("click", async () => {
            const id = scanId;
            if (!id) return;
            stop.disabled = true;
            try {
                const result = await context.fileBrowser.cancelScan(id);
                if (id === scanId && !result.cancelled) stop.disabled = false;
            } catch (error) {
                if (id !== scanId) return;
                stop.disabled = false;
                status.textContent = error.message || "停止搜索失败，请重试";
            }
        });
        close.addEventListener("click", () => dialog.close());
        dialog.addEventListener("close", () => {
            if (scanId) void context.fileBrowser.cancelScan(scanId).catch(() => {});
            dialog.remove();
        }, { once: true });
        panel.append(dialog);
        dialog.showModal();
    }

    async function findLargestFiles(trigger, output) {
        const scanId = crypto.randomUUID();
        const cancel = button("取消", "close", "fs-ui-button--secondary");
        cancel.addEventListener("click", async () => {
            cancel.disabled = true;
            try {
                const result = await context.fileBrowser.cancelScan(scanId);
                if (!result.cancelled) cancel.disabled = false;
            } catch (error) {
                cancel.disabled = false;
                fail(error);
            }
        });
        trigger.disabled = true;
        output.hidden = false;
        output.replaceChildren(make("p", "", "正在扫描当前授权目录…"), cancel);
        try {
            const result = await context.query("fs.largestFiles",
                { rootId: state.activeRootId, path: state.path, scanId });
            const label = result.complete ? "最大的文件"
                : result.stopReason === "cancelled" ? "扫描已取消，已扫描范围内最大" : "已扫描范围内最大";
            const summary = make("p", "", `${label} · 已扫描 ${result.scanned} 个文件 · 跳过 ${result.skipped} 个条目`);
            const list = make("ol");
            for (const entry of result.entries) {
                list.append(make("li", "", `${entry.path} · ${formatSize(entry.size)}`));
            }
            output.replaceChildren(summary, result.entries.length ? list : make("p", "", "没有可比较的文件"));
        } catch (error) {
            output.replaceChildren(make("p", "", error.message || "扫描失败"));
        } finally {
            trigger.disabled = false;
        }
    }

    let shortcutSave = Promise.resolve();
    const unavailableShortcuts = new Set();

    function shortcutKey(item) {
        return JSON.stringify([item.rootId, item.path]);
    }

    function renderShortcuts() {
        for (const [side, rail] of Object.entries(shortcutRails)) {
            const entries = state.shortcuts.filter((item) => item.side === side);
            rail.replaceChildren(make("h3", "", rail.getAttribute("aria-label")));
            rail.classList.toggle("is-empty", !entries.length);
            for (const item of entries) {
                const key = shortcutKey(item);
                const row = make("div", "fs-ui-shortcut");
                const available = state.roots.some((root) => root.id === item.rootId) && !unavailableShortcuts.has(key);
                const name = button(item.name, item.directory ? "folder" : "file", "fs-ui-file-name");
                name.title = available ? item.name : "原件不可用";
                name.dataset.shortcutKey = key;
                name.setAttribute("aria-pressed", String(state.selectedShortcut === key));
                const remove = iconButton(`取消固定 ${item.name}`, "close");
                name.addEventListener("click", (event) => {
                    if (!event.detail || performance.now() >= suppressDragClickUntil) void selectShortcut(item);
                });
                name.addEventListener("dblclick", async () => {
                    if (activeDrag || performance.now() < suppressDragClickUntil || name.disabled) return;
                    const entry = await resolveShortcut(item);
                    if (!entry || !row.isConnected) return;
                    if (entry.directory) {
                        state.activeRootId = item.rootId;
                        openDirectory(entry.path);
                    } else {
                        await openEntry(entry, name, item.rootId);
                    }
                });
                name.addEventListener("pointerdown", (event) => {
                    if (available) startEntryDrag(event, item, row, item.rootId, true);
                });
                remove.addEventListener("click", () => {
                    state.shortcuts = state.shortcuts.filter((candidate) => candidate !== item);
                    unavailableShortcuts.delete(key);
                    if (state.selectedShortcut === key) {
                        state.selectedShortcut = null;
                        renderEmptyDetail("快捷项已取消固定。");
                    }
                    saveShortcuts();
                });
                row.append(name, remove);
                if (!available) row.append(make("small", "fs-ui-muted", "原件不可用"));
                rail.append(row);
            }
        }
    }

    async function loadShortcuts() {
        try {
            const saved = await context.fileBrowser.getShortcuts();
            state.shortcuts = saved.shortcuts;
            state.shortcutsLoaded = true;
            renderShortcuts();
            void checkShortcuts();
        } catch (error) {
            fail(error);
        }
    }

    function saveShortcuts() {
        const entries = state.shortcuts;
        renderShortcuts();
        shortcutSave = shortcutSave.then(() => context.fileBrowser.saveShortcuts(entries)).catch((error) => {
            fail(new Error(`快捷项保存失败：${error.message}`));
        });
    }

    async function checkShortcuts() {
        const checked = state.shortcuts;
        const directories = new Map();
        await Promise.all(checked.map(async (item) => {
            const root = state.roots.find((candidate) => candidate.id === item.rootId);
            if (!root) return;
            const path = parentPath(item.path);
            const key = JSON.stringify([root.id, path]);
            if (!directories.has(key)) {
                directories.set(key, context.query("fs.list", { rootId: root.id, path }).catch(() => null));
            }
            const listing = await directories.get(key);
            if (checked !== state.shortcuts) return;
            const id = shortcutKey(item);
            if (listing?.entries.some((entry) => entry.path === item.path && entry.directory === item.directory)) {
                unavailableShortcuts.delete(id);
            } else {
                unavailableShortcuts.add(id);
            }
        }));
        if (checked === state.shortcuts && !activeDrag) renderShortcuts();
    }

    async function resolveShortcut(item) {
        const key = shortcutKey(item);
        try {
            if (!state.roots.some((root) => root.id === item.rootId)) throw new Error();
            const listing = await context.query("fs.list", { rootId: item.rootId, path: parentPath(item.path) });
            const entry = listing.entries.find((candidate) => candidate.path === item.path
                && candidate.directory === item.directory);
            if (entry) {
                unavailableShortcuts.delete(key);
                return entry;
            }
        } catch {
            // Offline and unapproved roots remain visible as shortcuts.
        }
        unavailableShortcuts.add(key);
        renderShortcuts();
        notify("原件不可用，请先打开原件所在的磁盘或目录。", true);
        return null;
    }

    async function selectShortcut(item) {
        const key = shortcutKey(item);
        state.selectedShortcut = key;
        state.selectedPath = "";
        state.preview = null;
        browser.querySelectorAll(".fs-ui-file-row.is-selected").forEach((row) => {
            row.classList.remove("is-selected");
            row.setAttribute("aria-selected", "false");
        });
        for (const name of layout.querySelectorAll(".fs-ui-shortcut .fs-ui-file-name")) {
            name.setAttribute("aria-pressed", String(name.dataset.shortcutKey === key));
        }
        const entry = await resolveShortcut(item);
        if (state.selectedShortcut !== key) return;
        if (entry) renderDetail(entry, item.rootId, item);
        else renderEmptyDetail("原件不可用。");
    }

    function pinShortcut(source, side) {
        if (!state.shortcutsLoaded) return;
        const item = { rootId: source.rootId, path: source.entry.path, name: source.entry.name,
            directory: source.entry.directory, side };
        const existing = state.shortcuts.find((candidate) => shortcutKey(candidate) === shortcutKey(item));
        if (existing) {
            if (source.shortcut && existing.side !== side) {
                state.shortcuts = state.shortcuts.map((candidate) => candidate === existing ? item : candidate);
                saveShortcuts();
            }
            void selectShortcut(source.shortcut && existing.side !== side ? item : existing);
            return;
        }
        if (state.shortcuts.length >= 80) {
            notify("快捷栏已满，请先取消一些固定项。", true);
            return;
        }
        state.shortcuts = [...state.shortcuts, item];
        state.selectedShortcut = shortcutKey(item);
        saveShortcuts();
        void selectShortcut(item);
    }

    function updateMovedShortcuts(sourceRootId, sourcePath, targetRootId, targetPath) {
        const replacements = new Map();
        const occupied = new Set();
        for (const item of state.shortcuts) {
            if (item.rootId !== sourceRootId || (item.path !== sourcePath && !item.path.startsWith(`${sourcePath}/`))) continue;
            unavailableShortcuts.delete(shortcutKey(item));
            const path = targetPath + item.path.slice(sourcePath.length);
            const updated = { ...item, rootId: targetRootId, path, name: path.split("/").at(-1) };
            replacements.set(item, updated);
            occupied.add(shortcutKey(updated));
            unavailableShortcuts.delete(shortcutKey(updated));
        }
        if (!replacements.size) return;
        state.shortcuts = state.shortcuts
            .filter((item) => replacements.has(item) || !occupied.has(shortcutKey(item)))
            .map((item) => replacements.get(item) ?? item);
        saveShortcuts();
    }

    function renderFileBrowser() {
        activeDrag?.cancel();
        const headerNode = browserHeader();
        const searchWrap = make("label", "fs-ui-search");
        const search = make("input");
        search.type = "search";
        search.placeholder = "筛选当前目录";
        search.value = state.search;
        search.setAttribute("aria-label", "筛选当前目录");
        searchWrap.append(iconNode("search"), search);
        search.addEventListener("input", () => {
            state.search = search.value;
            renderFileTable(tableHost);
        });
        const tableHost = make("div", "fs-ui-table-wrap");
        const summaryLine = make(
            "p",
            "fs-ui-browser__summary",
            `${state.entries.length} 个项目`
        );
        const dropDirectory = make("div", "fs-ui-drop-directory", "拖到这里，移入当前目录");
        browser.replaceChildren(headerNode, searchWrap, dropDirectory, summaryLine, tableHost);
        renderFileTable(tableHost);
    }

    function renderComputerHome() {
        activeDrag?.cancel();
        const headerNode = make("header", "fs-ui-browser__header");
        const copy = make("div", "fs-ui-computer__copy");
        copy.append(
            make("p", "fs-ui-eyebrow", "THIS PC"),
            make("h2", "", "此电脑"),
            make("p", "fs-ui-muted", "仅显示本地固定磁盘和已连接的可移动磁盘；进入磁盘后按当前文件夹读取。")
        );
        const refresh = button("刷新磁盘", "refresh", "fs-ui-button--secondary");
        refresh.addEventListener("click", () => loadVolumes(true));
        headerNode.append(copy, refresh);

        const grid = make("div", "fs-ui-volume-grid");
        if (state.computerLoading) {
            grid.append(make("p", "fs-ui-empty", "正在读取本地磁盘…"));
        } else if (!state.volumes.length) {
            const empty = make("div", "fs-ui-empty");
            empty.append(
                iconNode("folder", 26),
                make("strong", "", "没有可显示的本地磁盘"),
                make("p", "", "网络映射盘、未就绪光驱和设备路径不会出现在这里。")
            );
            grid.append(empty);
        }
        state.volumes.forEach((volume) => {
            const card = make("article", "fs-ui-volume-card");
            card.dataset.volumeId = volume.id;
            const open = make("button", "fs-ui-volume-card__open");
            open.type = "button";
            open.setAttribute("aria-label", `以只读方式打开 ${text(volume.displayName, volume.driveLetter)}`);
            const top = make("span", "fs-ui-volume-card__top");
            top.append(
                iconNode("folder", 26),
                make("span", "fs-ui-volume-card__letter", text(volume.driveLetter, "磁盘"))
            );
            const meta = make("span", "fs-ui-volume-card__meta");
            meta.append(
                make("strong", "", text(volume.displayName, volume.driveLetter)),
                make("small", "", `${text(volume.fileSystem, "未知格式")} · 可用 ${formatCapacity(volume.usableSpace)} / 共 ${formatCapacity(volume.totalSpace)}`),
                make(
                    "small",
                    "",
                    volume.persistent
                        ? "只读访问 · 已记住"
                        : volume.authorized ? "只读访问 · 本次运行" : "点击直接以只读方式打开"
                )
            );
            const meter = make("span", "fs-ui-volume-card__meter");
            const ratio = volume.totalSpace > 0
                ? Math.max(0, Math.min(1, volume.usableSpace / volume.totalSpace))
                : 0;
            const fill = make("span", "fs-ui-volume-card__meter-fill");
            fill.style.setProperty("--fs-volume-free", `${ratio * 100}%`);
            meter.append(fill);
            open.append(top, meta, meter);
            open.addEventListener("click", () => openVolume(volume, open));
            card.append(open);
            if (volume.authorized && volume.rootId && !volume.persistent) {
                const actions = make("span", "fs-ui-volume-card__actions");
                const persist = button("记住授权", "folder", "fs-ui-button--quiet");
                persist.type = "button";
                persist.addEventListener("click", (event) => {
                    event.stopPropagation();
                    rememberVolume(volume, persist);
                });
                actions.append(persist);
                card.append(actions);
            }
            grid.append(card);
        });

        browser.replaceChildren(headerNode, grid);
        renderEmptyDetail("选择本地磁盘后进入只读文件浏览。");
    }

    function showComputer() {
        state.activeRootId = "";
        state.path = "";
        state.selectedPath = "";
        state.preview = null;
        state.mode = "files";
        renderRoots();
        renderComputerHome();
    }

    function openAuthorizedRoot(fileRoot) {
        state.activeRootId = fileRoot.id;
        state.path = "";
        state.selectedPath = "";
        state.preview = null;
        state.mode = "files";
        renderRoots();
        clearLastLocation();
        loadDirectory();
    }

    async function openVolume(volume, trigger, options = {}) {
        setBusy(trigger, true, "打开中…");
        try {
            const payload = volume.rootId
                ? { root: { id: volume.rootId }, persistent: volume.persistent }
                : await context.fileVolumes.openReadOnly(volume.id);
            const rootId = payload?.root?.id;
            if (!rootId) throw new TypeError("宿主未返回磁盘文件根");
            volume.authorized = true;
            volume.rootId = rootId;
            volume.persistent = payload.persistent === true;
            await loadRoots(false);
            state.activeRootId = rootId;
            state.path = options.restore && state.lastLocation.volumeId === volume.id
                ? state.lastLocation.path
                : "";
            state.selectedPath = "";
            state.preview = null;
            state.mode = "files";
            renderRoots();
            const restored = await loadDirectory();
            if (options.restore && restored === false && state.path) {
                state.path = "";
                await loadDirectory();
            }
        } catch (error) {
            fail(error);
        } finally {
            setBusy(trigger, false);
        }
    }

    async function rememberVolume(volume, trigger) {
        if (!volume.rootId) return;
        setBusy(trigger, true, "保存中…");
        try {
            const payload = await context.fileRoots.persist(volume.rootId);
            if (payload?.persistent !== true) {
                throw new TypeError("宿主未确认持久授权");
            }
            volume.persistent = true;
            notify("已记住磁盘只读授权");
            await Promise.all([loadRoots(false), loadVolumes(false)]);
        } catch (error) {
            fail(error);
        } finally {
            setBusy(trigger, false);
        }
    }

    function filteredEntries() {
        const needle = normalizeText(state.search).trim();
        if (!needle) return state.entries;
        return state.entries.filter((entry) =>
            normalizeText(`${entry.name} ${entry.path}`).includes(needle)
        );
    }

    let activeDrag = null;
    let suppressDragClickUntil = 0;

    function renderFileTable(host) {
        activeDrag?.cancel();
        if (state.draft && !state.draft.pending) removeCreationDraft(state.draft);
        const entries = filteredEntries();
        host.replaceChildren();
        const table = make("table", "fs-ui-table");
        const head = make("thead");
        const headRow = make("tr");
        ["名称", "类型", "大小", "修改时间"].forEach((label) => {
            const th = make("th", "", label);
            th.scope = "col";
            headRow.append(th);
        });
        head.append(headRow);
        const body = make("tbody");
        if (!entries.length) {
            const row = make("tr");
            const cell = make("td", "fs-ui-table__empty", "当前目录为空或没有匹配项。");
            cell.colSpan = 4;
            row.append(cell);
            body.append(row);
        }
        entries.forEach((entry) => {
            const row = make(
                "tr",
                `fs-ui-file-row${entry.path === state.selectedPath ? " is-selected" : ""}`
            );
            row.tabIndex = 0;
            row.dataset.path = entry.path;
            row.addEventListener("pointerdown", (event) => startEntryDrag(event, entry, row));
            row.addEventListener("dragstart", (event) => event.preventDefault());
            row.addEventListener("click", (event) => {
                if (event.detail && performance.now() < suppressDragClickUntil) {
                    event.preventDefault();
                    event.stopPropagation();
                }
            }, true);
            row.setAttribute("aria-selected", String(entry.path === state.selectedPath));
            const nameCell = make("td");
            const nameButton = make("button", "fs-ui-file-name");
            nameButton.type = "button";
            nameButton.append(
                iconNode(entry.directory ? "folder" : "file", 18),
                make("span", "", text(entry.name, "未命名"))
            );
            nameButton.addEventListener("click", () => {
                if (entry.directory) openDirectory(entry.path);
                else selectEntry(entry);
            });
            if (!entry.directory) {
                nameCell.addEventListener("dblclick", (event) => {
                    if (nameButton.disabled || activeDrag || performance.now() < suppressDragClickUntil
                            || event.target.closest("input")) return;
                    if (state.selectedPath !== entry.path) selectEntry(entry);
                    void openEntry(entry, nameButton);
                });
            }
            nameCell.append(nameButton);
            row.append(
                nameCell,
                make("td", "", entry.directory ? "目录" : extensionOf(entry.name).toUpperCase() || "文件"),
                make("td", "", entry.directory ? "—" : formatSize(entry.size)),
                make("td", "", formatTime(entry.modifiedAt))
            );
            row.addEventListener("click", (event) => {
                if (!event.target.closest("button")) selectEntry(entry);
            });
            row.addEventListener("keydown", (event) => {
                if (event.key === " " && event.target === row) {
                    event.preventDefault();
                    selectEntry(entry);
                } else if (event.key === "Enter") {
                    event.preventDefault();
                    if (entry.directory) openDirectory(entry.path);
                    else selectEntry(entry);
                }
            });
            body.append(row);
        });
        table.append(head, body);
        host.append(table);
    }

    const dragHoldMs = 120;
    const dragThresholdPx = 4;

    function startEntryDrag(event, entry, row, rootId = state.activeRootId, shortcut = false) {
        if (!event.isPrimary || event.button !== 0 || event.pointerType === "touch"
                || activeDrag || state.draft || row.querySelector("input")) return;
        const source = { entry, rootId, shortcut, directory: parentPath(entry.path), viewRootId: state.activeRootId,
            viewDirectory: state.path, version: state.requestVersion };
        const { clientX: x, clientY: y, pointerId } = event;
        const document = row.ownerDocument;
        const view = document.defaultView;
        const events = new AbortController();
        const options = { signal: events.signal };
        let overlay;
        let ghost;
        let highlight;
        let moved = false;

        function cancel() {
            view.clearTimeout(holdTimer);
            if (overlay) suppressDragClickUntil = performance.now() + 250;
            events.abort();
            highlight?.classList.remove("is-drop-target");
            overlay?.remove();
            row.classList.remove("is-dragging");
            panel.classList.remove("is-file-dragging");
            activeDrag = null;
        }

        function hitTest(pointer) {
            const hit = document.elementFromPoint(pointer.clientX, pointer.clientY);
            const bubble = hit?.closest(".fs-ui-drag-bubble");
            if (bubble && overlay.contains(bubble)) return { bubble };
            const rail = hit?.closest("[data-shortcut-side]");
            if (rail && state.shortcutsLoaded) return { side: rail.dataset.shortcutSide, targetRow: rail };
            const currentDirectoryDrop = hit?.closest(".fs-ui-drop-directory");
            if (currentDirectoryDrop) return { currentDirectoryDrop, targetRow: currentDirectoryDrop };
            const targetRow = hit?.closest(".fs-ui-file-row");
            const target = targetRow && browser.contains(targetRow)
                ? state.entries.find((item) => item.path === targetRow.dataset.path && item.directory)
                : null;
            return { target, targetRow };
        }

        function showBubbles(pointerX, pointerY) {
            view.clearTimeout(holdTimer);
            if (!row.isConnected || !sourceDirectoryIsVisible(source)) {
                cancel();
                return;
            }
            ({ overlay, ghost } = renderDragBubbles(entry, pointerX, pointerY, view, shortcut));
            row.classList.add("is-dragging");
            panel.classList.add("is-file-dragging");
            positionGhost(pointerX, pointerY);
        }

        function positionGhost(pointerX, pointerY) {
            ghost.style.left = `${pointerX}px`;
            ghost.style.top = `${pointerY}px`;
        }

        activeDrag = { cancel };
        const holdTimer = view.setTimeout(() => showBubbles(x, y), dragHoldMs);
        view.addEventListener("pointermove", (pointer) => {
            if (pointer.pointerId !== pointerId) return;
            if (!row.isConnected || !sourceDirectoryIsVisible(source)) {
                cancel();
                return;
            }
            moved ||= Math.hypot(pointer.clientX - x, pointer.clientY - y) >= dragThresholdPx;
            if (!moved) return;
            pointer.preventDefault();
            if (!overlay) showBubbles(pointer.clientX, pointer.clientY);
            positionGhost(pointer.clientX, pointer.clientY);
            const { bubble, target, targetRow, side, currentDirectoryDrop } = hitTest(pointer);
            highlight?.classList.remove("is-drop-target");
            highlight = bubble ?? (side || currentDirectoryDrop || (target && target !== entry) ? targetRow : null);
            highlight?.classList.add("is-drop-target");
        }, options);
        view.addEventListener("pointerup", (pointer) => {
            if (pointer.pointerId !== pointerId) return;
            const drop = moved && overlay && row.isConnected && sourceDirectoryIsVisible(source) ? hitTest(pointer) : null;
            cancel();
            if (drop?.bubble) void applyDragAction(drop.bubble.dataset.action, source, row);
            else if (drop?.side) pinShortcut(source, drop.side);
            else if (drop?.currentDirectoryDrop) {
                if (source.rootId === source.viewRootId && source.directory === source.viewDirectory) {
                    notify("原件已在当前目录");
                } else {
                    void transferEntry("移动", source, source.viewRootId, source.viewDirectory);
                }
            } else if (drop?.target) {
                if (source.rootId === source.viewRootId && drop.target.path === entry.path) notify("不能移入自身", true);
                else void transferEntry("移动", source, source.viewRootId, drop.target.path, true);
            }
        }, options);
        view.addEventListener("pointercancel", (pointer) => {
            if (pointer.pointerId === pointerId) cancel();
        }, options);
        view.addEventListener("blur", cancel, options);
        view.addEventListener("keydown", (key) => {
            if (key.key === "Escape") cancel();
        }, options);
    }

    function renderDragBubbles(entry, x, y, view, shortcut) {
        const overlay = make("div", "fs-ui-drag");
        overlay.setAttribute("aria-hidden", "true");
        const ring = make("div", "fs-ui-drag-ring");
        const bounds = browser.getBoundingClientRect();
        const left = shortcut ? 0 : Math.max(0, bounds.left);
        const right = shortcut ? view.innerWidth : Math.min(view.innerWidth, bounds.right);
        const bubbleMargin = 40;
        const clamp = (value, min, max) => max < min ? (min + max) / 2 : Math.min(Math.max(value, min), max);
        const radius = Math.max(0, Math.min(96, (right - left - 2 * bubbleMargin) / 2,
            (view.innerHeight - 2 * bubbleMargin) / 2));
        const ringMargin = radius + bubbleMargin;
        const centerX = shortcut ? x : clamp(x, left + ringMargin, right - ringMargin);
        const centerY = shortcut ? y : clamp(y, ringMargin, view.innerHeight - ringMargin);
        ring.style.left = `${centerX}px`;
        ring.style.top = `${centerY}px`;
        const actions = [
            ["rename", "重命名", "route"],
            ["trash", "删除", "trash"],
            ["cancel", "取消", "close"],
            ["move", "移动", "arrow"],
            ["copy", "复制", "file"]
        ];
        actions.forEach(([action, label, icon], index) => {
            const bubble = make("div", "fs-ui-drag-bubble");
            bubble.dataset.action = action;
            const angle = -Math.PI / 2 + index * 2 * Math.PI / actions.length;
            let offsetX = Math.cos(angle) * radius;
            let offsetY = Math.sin(angle) * radius;
            if (shortcut) {
                offsetX = clamp(centerX + offsetX, bubbleMargin, view.innerWidth - bubbleMargin) - centerX;
                offsetY = clamp(centerY + offsetY, bubbleMargin, view.innerHeight - bubbleMargin) - centerY;
            }
            bubble.style.left = `${offsetX}px`;
            bubble.style.top = `${offsetY}px`;
            bubble.style.setProperty("--fs-drag-start-x", `${x - centerX - offsetX}px`);
            bubble.style.setProperty("--fs-drag-start-y", `${y - centerY - offsetY}px`);
            bubble.append(iconNode(icon), make("span", "", label));
            ring.append(bubble);
        });
        const ghost = make("div", "fs-ui-drag-ghost");
        ghost.append(iconNode(entry.directory ? "folder" : "file", 22),
            make("span", "fs-ui-drag-ghost__name", entry.name));
        overlay.append(ring, ghost);
        panel.append(overlay);
        return { overlay, ghost };
    }

    function sourceDirectoryIsVisible(source) {
        return browser.isConnected && (source.shortcut || state.mode === "files") && state.activeRootId === source.viewRootId
            && state.path === source.viewDirectory && state.requestVersion === source.version;
    }

    async function applyDragAction(action, source, row) {
        switch (action) {
            case "rename":
                renameDraggedEntry(source, row);
                break;
            case "copy":
                chooseTransferDirectory("复制", source);
                break;
            case "move":
                chooseTransferDirectory("移动", source);
                break;
            case "trash":
                if (source.shortcut) {
                    const entry = await resolveShortcut(source.entry);
                    if (entry && sourceDirectoryIsVisible(source)) {
                        await trashEntry(entry, null, confirmDragTrash, source.entry);
                    }
                } else {
                    selectEntry(source.entry);
                    await trashEntry(source.entry, null, confirmDragTrash);
                }
                break;
        }
    }

    function confirmDragTrash(entry) {
        return new Promise((resolve) => {
            const dialog = make("dialog", "fs-ui-transfer");
            dialog.setAttribute("aria-label", "确认移入回收站");
            const heading = make("h3", "", "确认移入回收站");
            const message = make("p", "", `将“${entry.name}”移入项目回收站？`);
            const actions = make("div", "fs-ui-transfer__actions");
            const cancel = button("取消", "close", "fs-ui-button--secondary");
            const confirm = button("确认移入回收站", "trash", "fs-ui-button--danger");
            cancel.autofocus = true;
            cancel.addEventListener("click", () => dialog.close());
            confirm.addEventListener("click", () => dialog.close("confirmed"));
            actions.append(cancel, confirm);
            dialog.append(heading, message, actions);
            dialog.addEventListener("close", () => {
                dialog.remove();
                resolve(dialog.returnValue === "confirmed");
            }, { once: true });
            panel.append(dialog);
            dialog.showModal();
        });
    }

    function renameDraggedEntry(source, row) {
        const original = row.querySelector(".fs-ui-file-name");
        const input = make("input", "fs-ui-create__name");
        input.type = "text";
        input.maxLength = 255;
        input.value = source.entry.name;
        input.setAttribute("aria-label", "新名称");
        original.replaceWith(input);
        const restoreOnBlur = () => input.replaceWith(original);
        const restore = () => {
            input.removeEventListener("blur", restoreOnBlur);
            input.replaceWith(original);
            if (original.isConnected) original.focus();
        };
        input.addEventListener("keydown", async (event) => {
            if (event.isComposing) return;
            if (event.key !== "Escape" && event.key !== "Enter") return;
            event.preventDefault();
            event.stopPropagation();
            const name = input.value.trim();
            restore();
            if (event.key === "Escape" || !name || name === source.entry.name) return;
            if (name === "." || name === ".." || /[\\\/:*?"<>|]/.test(name)) {
                notify("请输入有效的单个文件或文件夹名称", true);
                return;
            }
            await transferEntry("重命名", source, source.rootId, source.directory, false, name);
        });
        input.addEventListener("blur", restoreOnBlur, { once: true });
        input.focus();
        const extension = source.entry.directory ? -1 : source.entry.name.lastIndexOf(".");
        input.setSelectionRange(0, extension > 0 ? extension : source.entry.name.length);
    }

    function chooseTransferDirectory(operation, source) {
        const dialog = make("dialog", "fs-ui-transfer");
        dialog.setAttribute("aria-label", `选择${operation}目标目录`);
        const heading = make("h3", "", `${operation}“${source.entry.name}”`);
        let targetRootId = source.viewRootId || source.rootId;
        const pathLabel = make("p", "fs-ui-muted");
        const folders = make("div", "fs-ui-transfer__folders");
        folders.setAttribute("aria-live", "polite");
        const up = button("上一级", "up", "fs-ui-button--secondary");
        const confirm = button(`确认${operation}到此处`, "check", "fs-ui-button--primary");
        const cancel = button("取消", "close", "fs-ui-button--secondary");
        const footer = make("div", "fs-ui-transfer__actions");
        footer.append(cancel, confirm);
        dialog.append(heading, pathLabel, up, folders, footer);
        panel.append(dialog);

        let directory = source.viewRootId ? source.viewDirectory : source.directory;
        let requestVersion = 0;
        async function listFolders() {
            const version = ++requestVersion;
            up.disabled = !targetRootId;
            confirm.disabled = true;
            if (!targetRootId) {
                pathLabel.textContent = "文件位置";
                folders.replaceChildren(...state.roots.map((item) => {
                    const location = button(item.label || item.path || item.id, "folder", "fs-ui-button--secondary");
                    location.addEventListener("click", () => {
                        targetRootId = item.id;
                        void listFolders();
                    });
                    return location;
                }));
                return;
            }
            const location = state.roots.find((item) => item.id === targetRootId);
            pathLabel.textContent = `${location?.label || location?.path || targetRootId} / ${directory}`;
            folders.textContent = "正在读取目录…";
            try {
                const result = await context.query("fs.list", { rootId: targetRootId, path: directory });
                if (version !== requestVersion || !dialog.open) return;
                const links = result.entries.filter((entry) => entry.directory).map((entry) => {
                    const link = button(entry.name, "folder", "fs-ui-button--secondary");
                    link.addEventListener("click", () => {
                        directory = entry.path;
                        void listFolders();
                    });
                    return link;
                });
                folders.replaceChildren(...links);
                if (!links.length) folders.textContent = "没有子目录";
                const sameRoot = targetRootId === source.rootId;
                confirm.disabled = sameRoot && (directory === source.directory
                    || directory === source.entry.path || directory.startsWith(`${source.entry.path}/`));
            } catch (error) {
                if (version === requestVersion && dialog.open) folders.textContent = error.message;
            }
        }

        up.addEventListener("click", () => {
            if (directory) directory = parentPath(directory);
            else targetRootId = "";
            void listFolders();
        });
        cancel.addEventListener("click", () => dialog.close());
        dialog.addEventListener("close", () => dialog.remove(), { once: true });
        confirm.addEventListener("click", () => {
            dialog.close();
            void transferEntry(operation, source, targetRootId, directory);
        });
        dialog.showModal();
        void listFolders();
    }

    async function transferEntry(operation, source, targetRootId, directory, openTarget = false, name = source.entry.name) {
        if (!sourceDirectoryIsVisible(source)) return;
        const target = joinPath(directory, name);
        if (source.rootId === targetRootId && (target === source.entry.path
                || (source.entry.directory && target.startsWith(`${source.entry.path}/`)))) {
            notify("目标与来源相同，或位于来源目录内", true);
            return;
        }
        try {
            if (source.shortcut && (!await resolveShortcut(source.entry) || !sourceDirectoryIsVisible(source))) return;
            await executeConfirmedMutation(operation === "复制" ? "fs.copy" : "fs.move", {
                sourceRootId: source.rootId, source: source.entry.path, targetRootId, target
            });
            if (operation !== "复制") updateMovedShortcuts(source.rootId, source.entry.path, targetRootId, target);
            notify(`${operation}完成`);
            if (!sourceDirectoryIsVisible(source)) return;
            if (openTarget) state.path = directory;
            state.selectedShortcut = null;
            state.selectedPath = targetRootId === state.activeRootId && parentPath(target) === state.path ? target : "";
            if (state.activeRootId && state.mode === "files") await loadDirectory({ preserveSearch: !openTarget });
        } catch (error) {
            fail(error);
        }
    }

    let recycleEntryToFocus = context.recycleEntryId;

    function renderTrash() {
        activeDrag?.cancel();
        const headerNode = browserHeader();
        const list = make("div", "fs-ui-trash-list");
        if (!state.trash.length) {
            const empty = make("div", "fs-ui-empty");
            empty.append(
                iconNode("trash", 24),
                make("strong", "", "项目回收站为空"),
                make("p", "", "删除的文件会出现在这里，且不会被物理删除。")
            );
            list.append(empty);
        }
        state.trash.forEach((entry) => {
            const item = make("article", "fs-ui-trash-item");
            const copy = make("div");
            copy.append(
                make("strong", "", text(entry.name, "未命名")),
                make("p", "", text(entry.originalPath, "原位置未知")),
                make("small", "", formatTime(entry.deletedAt))
            );
            const restore = button("恢复", "undo", "fs-ui-button--secondary");
            if (entry.id === recycleEntryToFocus) {
                recycleEntryToFocus = "";
                requestAnimationFrame(() => restore.focus());
            }
            restore.addEventListener("click", () => restoreTrash(entry, restore));
            item.append(copy, restore);
            list.append(item);
        });
        browser.replaceChildren(headerNode, list);
        renderEmptyDetail("回收站条目不提供内容预览。");
    }

    function renderEmptyDetail(message) {
        detail.replaceChildren();
        const headingNode = make("header", "fs-ui-panel-heading");
        headingNode.append(make("h2", "", "详情"));
        const empty = make("div", "fs-ui-empty fs-ui-empty--compact");
        empty.append(
            iconNode("file", 22),
            make("strong", "", "尚未选择文件"),
            make("p", "", message)
        );
        detail.append(headingNode, empty);
    }

    function currentEntry() {
        return state.entries.find((entry) => entry.path === state.selectedPath) || null;
    }

    function selectEntry(entry) {
        state.selectedShortcut = null;
        layout.querySelectorAll(".fs-ui-shortcut [aria-pressed=true]")
            .forEach((button) => button.setAttribute("aria-pressed", "false"));
        state.selectedPath = entry.path;
        state.preview = null;
        browser.querySelectorAll(".fs-ui-file-row").forEach((row) => {
            const selected = row.dataset.path === entry.path;
            row.classList.toggle("is-selected", selected);
            row.setAttribute("aria-selected", String(selected));
        });
        renderDetail(entry);
    }

    function importOriginal(entry, rootId) {
        const dialog = make("dialog", "fs-ui-transfer fs-ui-name-search");
        dialog.setAttribute("aria-label", "导入资料库");
        const form = make("form", "fs-ui-name-search__form");
        const title = make("input");
        title.value = entry.name.replace(/\.[^.]+$/, "");
        title.required = true;
        title.maxLength = 200;
        const category = make("input");
        category.required = true;
        category.maxLength = 80;
        category.placeholder = "请输入资料分类";
        const fields = make("fieldset", "fs-ui-name-search__grid");
        for (const [text, input] of [["资料标题", title], ["资料分类", category]]) {
            const label = make("label");
            label.append(make("span", "", text), input);
            fields.append(label);
        }
        const status = make("p", "", "预览不会写入。确认后仅创建一份本地副本。");
        status.setAttribute("role", "status");
        const controls = make("div", "fs-ui-transfer__actions");
        const cancel = button("取消", "close", "fs-ui-button--secondary");
        cancel.addEventListener("click", () => dialog.close());
        const submit = button("预览导入", "file", "fs-ui-button--primary");
        submit.type = "submit";
        let pending = null;
        const reset = () => {
            pending = null;
            submit.textContent = "预览导入";
        };
        fields.addEventListener("input", () => {
            if (pending) status.textContent = "内容已变化，请重新预览。";
            reset();
        });
        form.addEventListener("submit", async (event) => {
            event.preventDefault();
            if (submit.disabled) return;
            submit.disabled = fields.disabled = true;
            try {
                if (!pending) {
                    pending = await context.originals.preview("materials.importFile",
                        { rootId, path: entry.path, title: title.value.trim(), category: category.value.trim() });
                    status.textContent = pending.description;
                    submit.textContent = "确认导入";
                    return;
                }
                const result = requireCompleted(await context.originals.confirm(pending.token));
                dialog.close();
                notify(`已导入 ${result.category} / ${result.title}，来源文件未修改`);
            } catch (error) {
                reset();
                status.textContent = error.message || "导入失败，请重新预览";
            } finally {
                submit.disabled = fields.disabled = false;
            }
        });
        controls.append(cancel, submit);
        form.append(fields, status, controls);
        dialog.append(make("h3", "", "导入资料库"), make("p", "", entry.path), form);
        dialog.addEventListener("close", () => dialog.remove(), { once: true });
        panel.append(dialog);
        dialog.showModal();
    }

    function renderDetail(entry, rootId = state.activeRootId, shortcut = null) {
        detail.replaceChildren();
        const headingNode = make("header", "fs-ui-panel-heading");
        headingNode.append(make("h2", "", entry.directory ? "目录详情" : "文件详情"));
        const titleRow = make("div", "fs-ui-detail__title-row");
        titleRow.append(
            iconNode(entry.directory ? "folder" : "file", 24),
            make("h3", "", text(entry.name, "未命名"))
        );
        const meta = make("dl", "fs-ui-meta");
        const metadata = [
            ["根内路径", text(entry.path, "/")],
            ["类型", entry.directory ? "目录" : extensionOf(entry.name).toUpperCase() || "文件"],
            ["大小", entry.directory ? "—" : formatSize(entry.size)],
            ["修改时间", formatTime(entry.modifiedAt)]
        ];
        metadata.forEach(([label, value]) => {
            meta.append(make("dt", "", label), make("dd", "", value));
        });
        const actions = make("div", "fs-ui-detail__actions");
        if (!entry.directory) {
            const open = button("用默认应用只读打开", "arrow", "fs-ui-button--primary");
            open.addEventListener("click", () => openEntry(entry, open, rootId));
            const preview = button("本地预览", "file", "fs-ui-button--secondary");
            preview.disabled = !isReadableEntry(entry);
            preview.title = isReadableEntry(entry) ? "" : "该文件类型暂不提供文本提取";
            preview.addEventListener("click", () => openPreview(entry, preview));
            const summary = button("AI 摘要", "spark", "fs-ui-button--secondary");
            summary.disabled = !isReadableEntry(entry);
            summary.addEventListener("click", () => requestSummary(entry, summary));
            actions.append(...(shortcut ? [open] : [open, preview, summary]));
            if (context.originals && !shortcut) {
                const archive = button("导入资料库", "file", "fs-ui-button--secondary");
                archive.addEventListener("click", () => importOriginal(entry, rootId));
                actions.append(archive);
            }
        }
        const rename = button("移动或重命名", "route", "fs-ui-button--secondary");
        rename.addEventListener("click", () => moveEntry(entry, rename, rootId));
        const remove = button("移入回收站", "trash", "fs-ui-button--danger");
        remove.addEventListener("click", () => trashEntry(entry, remove, undefined, shortcut));
        actions.append(rename, remove);

        const previewHost = make("div", "fs-ui-preview");
        detail.append(headingNode, titleRow, meta, actions, previewHost);
        if (state.preview) renderPreview(previewHost, state.preview);
    }

    function renderPreview(host, preview) {
        host.replaceChildren();
        const headerNode = make("div", "fs-ui-preview__header");
        headerNode.append(
            make("h3", "", "文本预览"),
            make("span", "fs-ui-muted", preview.eof ? "已到文件末尾" : "内容已分页读取")
        );
        const editor = make("textarea", "fs-ui-preview__editor");
        editor.value = preview.content || "";
        editor.spellcheck = false;
        editor.setAttribute("aria-label", "文本文件内容");
        const actions = make("div", "fs-ui-preview__actions");
        const next = button("读取下一段", "arrow", "fs-ui-button--secondary");
        next.disabled = preview.eof;
        next.addEventListener("click", async () => {
            const entry = currentEntry();
            if (!entry) return;
            await loadPreview(entry, preview.nextOffset, next);
        });
        const save = button("保存覆盖", "check", "fs-ui-button--primary");
        save.disabled = !activeRoot() || preview.editable !== true;
        save.addEventListener("click", async () => {
            if (!window.confirm("确认覆盖当前文件？旧内容会先进入项目回收站。")) return;
            setBusy(save, true, "保存中…");
            try {
                await executeConfirmedMutation("fs.write", {
                    rootId: state.activeRootId,
                    path: preview.path,
                    content: editor.value,
                    overwrite: true
                });
                notify("文件已保存");
                state.preview = { ...preview, content: editor.value };
                await loadDirectory();
                const entry = currentEntry();
                if (entry) selectEntry(entry);
            } catch (error) {
                fail(error);
            } finally {
                setBusy(save, false);
            }
        });
        actions.append(next, save);
        host.append(headerNode, editor, actions);
    }

    async function loadVolumes(renderHome = false) {
        if (!context.fileVolumes?.list) {
            state.computerLoading = false;
            return;
        }
        state.computerLoading = true;
        if (renderHome && !state.activeRootId) renderComputerHome();
        try {
            const payload = await context.fileVolumes.list();
            const volumes = Array.isArray(payload?.volumes) ? payload.volumes : [];
            if (Number(payload?.count) !== volumes.length) {
                throw new TypeError("本地磁盘数量与结果不一致");
            }
            state.volumes = volumes;
        } catch (error) {
            fail(error);
        } finally {
            state.computerLoading = false;
            renderRoots();
            if (renderHome && !state.activeRootId) renderComputerHome();
        }
    }

    async function loadLastLocation() {
        if (!context.fileBrowser?.getLocation) return;
        try {
            const location = await context.fileBrowser.getLocation();
            state.lastLocation = {
                volumeId: text(location?.volumeId, ""),
                path: text(location?.path, "")
            };
        } catch (error) {
            fail(error);
        }
    }

    function clearLastLocation() {
        state.lastLocation = { volumeId: "", path: "" };
        if (context.fileBrowser?.clearLocation) {
            void context.fileBrowser.clearLocation().catch((error) => fail(error));
        }
    }

    async function saveLastLocation() {
        const volume = activeVolume();
        if (!volume || !context.fileBrowser?.saveLocation) return;
        state.lastLocation = { volumeId: volume.id, path: state.path };
        try {
            await context.fileBrowser.saveLocation(volume.id, state.path);
        } catch (error) {
            fail(error);
        }
    }

    async function restoreLastLocation() {
        const volume = state.volumes.find(
            (candidate) => candidate.id === state.lastLocation.volumeId
        );
        if (!volume?.authorized) {
            renderComputerHome();
            return;
        }
        await openVolume(volume, null, { restore: true, skipConfirmation: true });
    }

    async function loadRoots(selectFirst = false) {
        setBusy(refreshButton, true, "刷新中…");
        try {
            const payload = await context.query("fs.roots");
            const roots = Array.isArray(payload?.roots) ? payload.roots : [];
            if (Number(payload?.count) !== roots.length) {
                throw new TypeError("文件根数量与结果不一致");
            }
            state.roots = roots;
            renderShortcuts();
            void checkShortcuts();
            if (!state.roots.some((item) => item.id === state.activeRootId)) {
                state.activeRootId = "";
            }
            renderRoots();
            if (selectFirst && state.activeRootId) await loadDirectory();
            else if (!state.activeRootId && !state.volumes.length) {
                const empty = make("div", "fs-ui-empty");
                empty.append(
                    make("strong", "", "尚未发现可用文件位置"),
                    make("p", "", "等待本地磁盘读取完成后刷新。")
                );
                replaceBrowser([empty]);
                renderEmptyDetail("选择本地磁盘或已保存目录后即可浏览。");
            }
        } catch (error) {
            fail(error);
        } finally {
            setBusy(refreshButton, false);
        }
    }

    async function loadDirectory({ preserveSearch = false } = {}) {
        if (!state.activeRootId) {
            renderRoots();
            renderEmptyDetail("请先选择文件根。");
            return false;
        }
        const version = ++state.requestVersion;
        setBusy(refreshButton, true, "读取中…");
        try {
            const payload = await context.query("fs.list", {
                rootId: state.activeRootId,
                path: state.path
            });
            if (version !== state.requestVersion) return;
            const entries = Array.isArray(payload?.entries) ? payload.entries : [];
            if (Number(payload?.count) !== entries.length) {
                throw new TypeError("目录条目数量与结果不一致");
            }
            state.entries = entries;
            state.mode = "files";
            if (!preserveSearch) state.search = "";
            renderRoots();
            renderFileBrowser();
            const selected = currentEntry();
            if (selected) renderDetail(selected);
            else renderEmptyDetail("选择文件后可查看详情、预览、打开或摘要。");
            void saveLastLocation();
            return true;
        } catch (error) {
            if (version === state.requestVersion) fail(error);
            return false;
        } finally {
            setBusy(refreshButton, false);
        }
    }

    async function loadTrash() {
        setBusy(refreshButton, true, "读取中…");
        try {
            const payload = await context.query("fs.trash");
            state.trash = Array.isArray(payload?.entries) ? payload.entries : [];
            if (Number(payload?.count) !== state.trash.length) {
                throw new TypeError("回收站条目数量与结果不一致");
            }
            state.mode = "trash";
            renderRoots();
            renderTrash();
        } catch (error) {
            fail(error);
        } finally {
            setBusy(refreshButton, false);
        }
    }

    function openDirectory(path) {
        state.selectedShortcut = null;
        state.path = path;
        state.selectedPath = "";
        state.preview = null;
        loadDirectory();
    }

    function requireCompleted(record) {
        if (record?.status !== "COMPLETED") {
            throw new Error(record?.steps?.find((step) => step.status === "FAILED")?.message || "文件操作失败");
        }
        return record.steps?.[0]?.output;
    }

    const manualActionOptions = { headers: { "X-Orderly-Action": "confirm-file-browser-action" } };

    async function executeConfirmedMutation(action, argumentsValue) {
        return requireCompleted(await context.executeAction(action, argumentsValue, true, manualActionOptions));
    }

    async function startCreation(operation, directoryVersion) {
        if (!activeRoot() || state.mode !== "files" || state.draft || state.checkingCreation
                || state.requestVersion !== directoryVersion) return;
        const request = { rootId: state.activeRootId, path: state.path, operation };
        const isCurrentDirectory = () => browser.isConnected && state.mode === "files"
            && state.requestVersion === directoryVersion && state.activeRootId === request.rootId && state.path === request.path;
        state.checkingCreation = true;
        let token;
        try {
            ({ token } = await context.fileBrowser.prepareMutation(request));
        } catch (error) {
            if (isCurrentDirectory()) fail(error);
            return;
        } finally {
            state.checkingCreation = false;
        }
        if (!isCurrentDirectory()) return;
        const table = browser.querySelector(".fs-ui-table tbody");
        if (!table) return;

        const folder = operation === "mkdir";
        const defaultName = folder ? "新建文件夹" : "新建文件.txt";
        const row = make("tr", "fs-ui-create-row");
        const cell = make("td");
        cell.colSpan = 4;
        const editor = make("div", "fs-ui-create");
        const input = make("input", "fs-ui-create__name");
        input.type = "text";
        input.maxLength = 255;
        input.value = defaultName;
        input.setAttribute("aria-label", folder ? "新文件夹名称" : "新文本名称");
        const hint = make("span", "fs-ui-muted", "Enter 创建 · 点击其他位置或按 Tab 使用默认名称 · Esc 取消");
        hint.setAttribute("role", "status");
        editor.append(iconNode(folder ? "folder" : "file"), input, hint);
        cell.append(editor);
        row.append(cell);
        table.prepend(row);

        const draft = {
            request, row, input, hint, pending: false, token, events: new AbortController()
        };
        state.draft = draft;
        input.addEventListener("keydown", (event) => {
            if (event.isComposing || draft.pending) return;
            if (event.key === "Escape") {
                event.preventDefault();
                removeCreationDraft(draft);
            } else if (event.key === "Enter") {
                event.preventDefault();
                const entered = input.value.trim();
                void commitCreation(draft, entered === defaultName ? "" : entered);
            } else if (event.key === "Tab") {
                void commitCreation(draft, "");
            }
        });
        row.ownerDocument.addEventListener("pointerdown", (event) => {
            if (!row.isConnected) {
                if (!draft.pending) removeCreationDraft(draft);
            } else if (event.button === 0 && event.target !== input) {
                void commitCreation(draft, "");
            }
        }, { capture: true, signal: draft.events.signal });
        input.focus();
        input.setSelectionRange(0, folder ? defaultName.length : defaultName.length - 4);
    }

    function removeCreationDraft(draft) {
        if (state.draft === draft) state.draft = null;
        draft.events.abort();
        draft.row.remove();
    }

    async function commitCreation(draft, name) {
        if (state.draft !== draft || draft.pending) return;
        draft.pending = true;
        draft.input.readOnly = true;
        try {
            const token = draft.token ?? (await context.fileBrowser.prepareMutation(draft.request)).token;
            if (state.draft !== draft) return;
            const output = requireCompleted(await context.fileBrowser.commitMutation(token, name));
            removeCreationDraft(draft);
            notify(draft.request.operation === "mkdir" ? "目录已创建" : "文本文件已创建");
            if (state.mode === "files" && state.activeRootId === draft.request.rootId
                    && state.path === draft.request.path) {
                state.selectedPath = output?.path ?? "";
                await loadDirectory();
            }
        } catch (error) {
            draft.token = null;
            draft.pending = false;
            draft.input.readOnly = false;
            draft.input.setAttribute("aria-invalid", "true");
            draft.hint.textContent = error.message || "创建失败，请重试";
            if (!draft.row.isConnected) removeCreationDraft(draft);
            fail(error);
        }
    }

    async function openEntry(entry, trigger, rootId = state.activeRootId) {
        setBusy(trigger, true, "打开中…");
        try {
            const record = await context.executeAction("fs.open", {
                rootId,
                path: entry.path,
                readOnlyCopy: true
            }, true);
            if (record?.status !== "COMPLETED") {
                throw new Error(record?.steps?.find((step) => step.status === "FAILED")?.message ||
                    "默认应用打开失败");
            }
            notify("已请求系统打开只读副本");
        } catch (error) {
            fail(error);
        } finally {
            setBusy(trigger, false);
        }
    }

    async function openPreview(entry, trigger) {
        setBusy(trigger, true, "读取中…");
        try {
            await loadPreview(entry, 0, trigger);
        } finally {
            setBusy(trigger, false);
        }
    }

    async function loadPreview(entry, offset, trigger) {
        setBusy(trigger, true, "读取中…");
        try {
            const grant = await context.fileRoots.grantRead(
                state.activeRootId,
                entry.path,
                "preview"
            );
            const token = grant?.token;
            if (!token) throw new Error("宿主未返回读取令牌");
            const payload = await context.query("fs.readGrantedText", {
                token,
                offset: Math.max(0, Number(offset) || 0),
                maxChars: 8000
            });
            state.preview = {
                ...payload,
                token,
                path: entry.path,
                editable: isTextEntry(entry)
            };
            renderDetail(entry);
        } catch (error) {
            fail(error);
        } finally {
            setBusy(trigger, false);
        }
    }

    async function requestSummary(entry, trigger) {
        setBusy(trigger, true, "授权中…");
        try {
            const grant = await context.fileRoots.grantRead(
                state.activeRootId,
                entry.path,
                "summary"
            );
            const token = grant?.token;
            if (!token) throw new Error("宿主未返回摘要读取令牌");
            context.openAiWithText(
                `请使用 module_fs 的 fs.readGrantedText 查询读取令牌 ${token} 对应文本，`
                + "参数 offset=0、maxChars=3000，并根据实际返回内容生成简明摘要。"
                + "不要复述读取令牌，不要猜测或输出文件路径，也不要修改文件。"
            );
            notify("已生成短时读取授权，请在 AI 对话中发送摘要请求");
        } catch (error) {
            fail(error);
        } finally {
            setBusy(trigger, false);
        }
    }

    async function revokeRoot(fileRoot, trigger) {
        if (!window.confirm(`确认撤销文件根“${fileRoot.label}”的授权？目录中的文件不会被删除。`)) {
            return;
        }
        setBusy(trigger, true, "撤销中…");
        try {
            const volume = state.volumes.find((candidate) => candidate.rootId === fileRoot.id);
            await context.fileRoots.revoke(fileRoot.id);
            if (volume) {
                volume.authorized = false;
                volume.rootId = "";
                if (state.lastLocation.volumeId === volume.id) clearLastLocation();
            }
            if (state.activeRootId === fileRoot.id) {
                state.activeRootId = "";
                state.path = "";
                state.selectedPath = "";
                state.preview = null;
            }
            notify("文件根授权已撤销");
            await Promise.all([loadRoots(false), loadVolumes(false)]);
            if (!state.activeRootId) showComputer();
        } catch (error) {
            fail(error);
        } finally {
            setBusy(trigger, false);
        }
    }

    async function moveEntry(entry, trigger, rootId = state.activeRootId) {
        const target = window.prompt("请输入根内目标相对路径", entry.path);
        if (!target?.trim() || target.trim() === entry.path) return;
        if (!window.confirm("确认移动或重命名该对象？目标已存在时会被拒绝。")) return;
        setBusy(trigger, true, "移动中…");
        try {
            await executeConfirmedMutation("fs.move", {
                sourceRootId: rootId,
                source: entry.path,
                targetRootId: rootId,
                target: target.trim()
            });
            updateMovedShortcuts(rootId, entry.path, rootId, target.trim().replaceAll(String.fromCharCode(92), "/"));
            notify("对象已移动");
            state.selectedPath = "";
            if (state.activeRootId) await loadDirectory();
        } catch (error) {
            fail(error);
        } finally {
            setBusy(trigger, false);
        }
    }

    async function trashEntry(entry, trigger, confirm = (item) => window.confirm(`确认把“${item.name}”移入项目回收站？`), shortcut = null) {
        const rootId = shortcut?.rootId ?? state.activeRootId;
        const directory = state.path;
        setBusy(trigger, true, "准备中…");
        try {
            const { token } = await context.fileBrowser.prepareMutation({ rootId, path: entry.path, operation: "trash" });
            const stillSelected = () => browser.isConnected && (shortcut
                ? state.shortcuts.includes(shortcut)
                : state.mode === "files" && state.activeRootId === rootId
                    && state.path === directory && state.selectedPath === entry.path);
            if (!stillSelected() || !await confirm(entry) || !stillSelected()) return;
            requireCompleted(await context.fileBrowser.commitMutation(token));
            void checkShortcuts();
            notify("已移入项目回收站");
            if (!stillSelected()) return;
            state.selectedPath = "";
            state.preview = null;
            state.selectedShortcut = null;
            if (state.activeRootId && state.mode === "files") await loadDirectory();
            else if (state.mode === "trash") await loadTrash();
            else renderEmptyDetail("原件已移入项目回收站。");
        } catch (error) {
            fail(error);
        } finally {
            setBusy(trigger, false);
        }
    }

    async function restoreTrash(entry, trigger) {
        if (!window.confirm(`确认恢复“${entry.name}”？原位置已存在时会被拒绝。`)) return;
        setBusy(trigger, true, "恢复中…");
        try {
            await executeConfirmedMutation("fs.restore", { trashId: entry.id });
            notify("对象已恢复");
            void checkShortcuts();
            await loadTrash();
        } catch (error) {
            fail(error);
        } finally {
            setBusy(trigger, false);
        }
    }

    uploadInput.addEventListener("change", async () => {
        const file = uploadInput.files?.[0];
        uploadInput.value = "";
        if (!file || !activeRoot()) return;
        const target = joinPath(state.path, file.name);
        if (!window.confirm(`确认上传“${file.name}”到当前目录？`)) return;
        const safeName = file.name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 80) || "upload.bin";
        const uploadPath = `uploads/${Date.now()}-${safeName}`;
        const uploadBlob = new Blob([file], { type: "application/octet-stream" });
        try {
            requireCompleted(await context.executeActionWithFile("fs.upload", {
                rootId: state.activeRootId,
                path: target,
                uploadPath,
                overwrite: false
            }, uploadBlob, true, manualActionOptions));
            notify("文件已上传");
            await loadDirectory();
        } catch (error) {
            fail(error);
        }
    });

    refreshButton.addEventListener("click", () => {
        void checkShortcuts();
        if (state.mode === "trash") loadTrash();
        else if (!state.activeRootId) loadVolumes(true);
        else loadDirectory();
    });
    aiRiskControl.addEventListener("click", cycleAiRiskLevel);
    renderRoots();
    updateAiRiskControl();
    renderComputerHome();
    renderEmptyDetail("正在读取本地磁盘…");
    try {
        await Promise.all([
            loadRoots(false),
            loadVolumes(false),
            loadLastLocation(),
            loadShortcuts(),
            loadAiRiskLevel()
        ]);
        if (recycleEntryToFocus) {
            await loadTrash();
        } else {
            await restoreLastLocation();
        }
    } catch (error) {
        fail(error);
    }
}
