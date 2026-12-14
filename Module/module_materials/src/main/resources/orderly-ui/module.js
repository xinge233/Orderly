/**
 * 本地资料管理视图。
 *
 * 职责：查询资料元数据，提供检索、分类筛选、详情、导入、编辑、回收站和恢复入口。
 * 依赖：materials.list、materials.trash.list 以及宿主公开的模块 Action 调用能力。
 * 隔离：查询、渲染或动作失败只替换本模块视图内的状态，不修改框架和其他模块。
 */

export const MATERIAL_EVENT_REFRESH_DELAY = 180;
export const MATERIAL_ACCEPT = [
    ".pdf", ".docx", ".xlsx", ".pptx",
    ".txt", ".md", ".csv", ".json",
    ".png", ".jpg", ".jpeg", ".webp", ".mp4", ".webm"
].join(",");

const SUPPORTED_FORMATS = new Set([
    "pdf", "docx", "xlsx", "pptx",
    "txt", "md", "csv", "json",
    "png", "jpg", "jpeg", "webp", "mp4", "webm"
]);
const IMAGE_FORMATS = new Set(["png", "jpg", "jpeg", "webp"]);
const VIDEO_FORMATS = new Set(["mp4", "webm"]);
const SUMMARY_FORMATS = new Set([
    "pdf", "docx", "xlsx", "pptx",
    "txt", "md", "csv", "json",
    "png", "jpg", "jpeg", "webp"
]);
const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
const MAX_RELATION_NODES = 80;
const GRAPH_ICON_HALF_SIZE = 24;
const RELATION_TYPES = Object.freeze([
    { value: "related", label: "相关资料", directed: false },
    { value: "same_topic", label: "同一主题", directed: false },
    { value: "references", label: "引用", directed: true },
    { value: "depends_on", label: "依赖", directed: true },
    { value: "supports", label: "支撑", directed: true },
    { value: "derived_from", label: "衍生", directed: true }
]);

/**
 * 判断拖拽数据是否来自本地文件。
 *
 * @param {DataTransfer | null | undefined} dataTransfer 拖拽数据
 * @returns {boolean} 是否包含文件
 */
export function materialHasFileDrag(dataTransfer) {
    return Array.from(dataTransfer?.types ?? []).includes("Files");
}

/**
 * 返回拖入文件在本地预检阶段的问题。空字符串表示可以进入上传。
 *
 * @param {File | {name?: string, size?: number}} file 文件
 * @returns {string} 用户可读问题
 */
export function materialUploadIssue(file) {
    const extension = materialFileExtension(file?.name);
    if (!SUPPORTED_FORMATS.has(extension)) {
        return "该文件格式暂不支持。";
    }
    const size = Number(file?.size);
    if (!Number.isFinite(size) || size < 0) {
        return "无法读取文件大小。";
    }
    if (size > MAX_UPLOAD_BYTES) {
        return "文件不能超过 64 MB。";
    }
    return "";
}

/**
 * 从文件名生成资料标题。
 *
 * @param {unknown} fileName 文件名
 * @returns {string} 不包含扩展名的标题
 */
export function materialDropTitle(fileName) {
    const name = String(fileName ?? "").trim();
    const title = name.replace(/\.[^.]+$/, "").trim() || name;
    return title.slice(0, 200);
}

/** 判断资料模块内是否有打开的原生弹窗。 */
export function materialDialogBlocksDrop(root) {
    return typeof root?.querySelector === "function"
        ? root.querySelector("dialog[open]") !== null
        : false;
}

/**
 * 页面会话保存最近的摘要状态供即时渲染；宿主还对已通过安全检查的成功摘要按内容指纹
 * 和模型配置做进程内复用，因此刷新页面后通常无需再次调用模型。
 * 该缓存不写入 localStorage、模块设置、审计或执行记录。
 */
export const MATERIAL_SUMMARY_CACHE = new Map();

/** 两个工作位在每次领取任务时读取当前选中项。 */
export async function runMaterialAutoSummaryQueue(items, { selectedId, canRun, generate }) {
    const pending = new Map(items.map((item) => [item.id, item]));
    let rateLimited = false;

    async function runWorker() {
        while (!rateLimited && pending.size && canRun()) {
            const preferredId = selectedId();
            const id = pending.has(preferredId) ? preferredId : pending.keys().next().value;
            const item = pending.get(id);
            pending.delete(id);
            if (await generate(item) === false) {
                rateLimited = true;
            }
        }
    }

    await Promise.all([runWorker(), runWorker()]);
}

/**
 * 判断执行事件是否应触发资料视图刷新。
 *
 * @param {object} event 宿主执行事件
 * @param {string} moduleId 当前模块 ID
 * @returns {boolean} 是否为本模块终态事件
 */
export function materialDataEvent(event, moduleId) {
    if (!event || event.moduleId !== moduleId) {
        return false;
    }
    if (event.type !== "STEP" && event.type !== "ROLLBACK_STEP") {
        return false;
    }
    return ["COMPLETED", "FAILED", "ROLLED_BACK"].includes(event.status);
}

/**
 * 将字节数转换为紧凑可读文本。
 *
 * @param {unknown} value 字节数
 * @returns {string} 可读大小
 */
export function formatBytes(value) {
    const bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes < 0) {
        return "大小未知";
    }
    if (bytes < 1024) {
        return `${Math.round(bytes)} B`;
    }
    const units = ["KB", "MB", "GB", "TB"];
    let size = bytes / 1024;
    let index = 0;
    while (size >= 1024 && index < units.length - 1) {
        size /= 1024;
        index += 1;
    }
    const digits = size >= 10 ? 0 : 1;
    return `${size.toFixed(digits)} ${units[index]}`;
}

/**
 * 判断某格式是否可通过宿主摘要通道生成本地抽取后的模型摘要。
 *
 * @param {unknown} value 文件格式
 * @returns {boolean} 是否支持摘要
 */
export function materialSummarySupported(value) {
    return SUMMARY_FORMATS.has(String(value ?? "").trim().toLowerCase());
}

/**
 * 将文件格式归入稳定的视觉分组，供缩略图或格式图块差分。
 *
 * @param {unknown} value 文件格式
 * @returns {"image" | "video" | "pdf" | "document" | "sheet" | "slide" | "text" | "file"} 视觉分组
 */
export function materialFormatGroup(value) {
    const format = String(value ?? "").trim().toLowerCase();
    if (IMAGE_FORMATS.has(format)) {
        return "image";
    }
    if (VIDEO_FORMATS.has(format)) {
        return "video";
    }
    if (format === "pdf") {
        return "pdf";
    }
    if (format === "docx") {
        return "document";
    }
    if (format === "xlsx" || format === "csv") {
        return "sheet";
    }
    if (format === "pptx") {
        return "slide";
    }
    if (format === "txt" || format === "md" || format === "json") {
        return "text";
    }
    return "file";
}

/**
 * 为无方向关系生成稳定键，有方向关系保留源到目标顺序。
 *
 * @param {string} sourceId 源资料 ID
 * @param {string} targetId 目标资料 ID
 * @param {string} relationType 关系类型
 * @returns {string} 去重键
 */
export function materialRelationKey(sourceId, targetId, relationType) {
    const type = String(relationType ?? "");
    const definition = RELATION_TYPES.find((item) => item.value === type);
    const source = String(sourceId ?? "");
    const target = String(targetId ?? "");
    if (!definition?.directed && source.localeCompare(target) > 0) {
        return `${type}\u0000${target}\u0000${source}`;
    }
    return `${type}\u0000${source}\u0000${target}`;
}

/**
 * 根据分类和标签生成不需要 AI 的本地关系边。
 *
 * 同分类资料按名称顺序相邻连接，避免形成完全图；共享标签只连接前两对，
 * 保证大资料库下仍保持可读性。
 *
 * @param {Array<object>} items 当前图中的资料
 * @param {number} [maxEdges] 最大规则边数量
 * @returns {Array<object>} 本地规则边
 */
export function materialLocalRelations(items, maxEdges = 96) {
    const visible = (Array.isArray(items) ? items : [])
        .filter((item) => item && String(item.id ?? ""))
        .slice(0, MAX_RELATION_NODES);
    const edges = [];
    const seen = new Set();
    function add(source, target, relationType, label, reason) {
        if (edges.length >= maxEdges || source === target) {
            return;
        }
        const key = materialRelationKey(source, target, relationType);
        if (seen.has(key)) {
            return;
        }
        seen.add(key);
        edges.push({
            id: `local-${edges.length + 1}`,
            sourceItemId: source,
            targetItemId: target,
            relationType,
            directed: false,
            label,
            reason,
            source: "local",
            confidence: 1
        });
    }

    const categories = new Map();
    visible.forEach((item) => {
        const category = String(item.category ?? "").trim();
        if (!category) {
            return;
        }
        if (!categories.has(category)) {
            categories.set(category, []);
        }
        categories.get(category).push(item);
    });
    for (const categoryItems of categories.values()) {
        categoryItems.sort((left, right) =>
            String(left.title ?? left.fileName ?? left.id)
                .localeCompare(String(right.title ?? right.fileName ?? right.id), "zh-CN")
        );
        for (let index = 1; index < categoryItems.length; index += 1) {
            add(
                categoryItems[index - 1].id,
                categoryItems[index].id,
                "related",
                "同分类",
                "这些资料属于同一分类。"
            );
        }
    }

    const tags = new Map();
    visible.forEach((item) => {
        const values = Array.isArray(item.tags) ? item.tags : [];
        values.forEach((tagValue) => {
            const tag = String(tagValue ?? "").trim();
            if (!tag) {
                return;
            }
            if (!tags.has(tag)) {
                tags.set(tag, []);
            }
            tags.get(tag).push(item);
        });
    });
    for (const [tag, tagged] of tags) {
        if (tagged.length < 2) {
            continue;
        }
        for (let index = 1; index < Math.min(tagged.length, 3); index += 1) {
            add(
                tagged[0].id,
                tagged[index].id,
                "same_topic",
                `标签：${tag}`,
                `这些资料共享标签“${tag}”。`
            );
        }
    }
    return edges;
}

/**
 * 计算自动摘要仍需处理的资料。
 *
 * @param {Array<object>} items 资料库中的有效资料
 * @param {Map<string, object>} [summaries] 当前页面会话摘要缓存
 * @returns {Array<object>} 仍需自动生成的资料
 */
export function materialAutoSummaryCandidates(
    items,
    summaries = MATERIAL_SUMMARY_CACHE
) {
    const seen = new Set();
    return (Array.isArray(items) ? items : []).filter((item) => {
        const id = String(item?.id ?? "");
        if (!id
                || seen.has(id)
                || String(item?.status ?? "ACTIVE") !== "ACTIVE"
                || !materialSummarySupported(item?.format)) {
            return false;
        }
        seen.add(id);
        const current = summaries.get(id);
        return !current || !["ready", "error", "loading"].includes(current.status);
    });
}

/**
 * 判断资料是否匹配当前本地检索条件。查询结果被当作不可信输入逐字段兜底。
 *
 * @param {object} item 资料记录
 * @param {{keyword?: string, category?: string, format?: string}} filters 过滤条件
 * @returns {boolean} 是否匹配
 */
// Relationship reachability follows both ends, even when the displayed edge has an arrow.
export function materialGraphHopLevels(sourceId, edges) {
    const neighbors = new Map();
    for (const { sourceItemId, targetItemId } of edges) {
        if (!neighbors.has(sourceItemId)) neighbors.set(sourceItemId, []);
        if (!neighbors.has(targetItemId)) neighbors.set(targetItemId, []);
        neighbors.get(sourceItemId).push(targetItemId);
        neighbors.get(targetItemId).push(sourceItemId);
    }
    const depths = new Map([[sourceId, 0]]);
    const queue = [sourceId];
    for (const node of queue) {
        for (const neighbor of neighbors.get(node) || []) {
            if (depths.has(neighbor)) continue;
            depths.set(neighbor, depths.get(node) + 1);
            queue.push(neighbor);
        }
    }
    return depths;
}

export function materialMatches(item, filters = {}) {
    if (!item || typeof item !== "object") {
        return false;
    }
    const keyword = String(filters.keyword ?? "").trim().toLocaleLowerCase();
    const category = String(filters.category ?? "ALL");
    const format = String(filters.format ?? "ALL").toUpperCase();
    if (category !== "ALL" && String(item.category ?? "") !== category) {
        return false;
    }
    if (format !== "ALL" && String(item.format ?? "").toUpperCase() !== format) {
        return false;
    }
    if (!keyword) {
        return true;
    }
    const tags = Array.isArray(item.tags) ? item.tags.join(" ") : "";
    const haystack = [
        item.title,
        item.fileName,
        item.category,
        item.description,
        item.format,
        tags
    ].map((value) => String(value ?? "")).join("\n").toLocaleLowerCase();
    return haystack.includes(keyword);
}

/** 只在查询成功后提交翻页位置。切换条件或关闭弹窗后，迟到响应不覆盖新页面。 */
export function createMaterialSearchPager(query) {
    let generation = 0;
    let criteria = {};
    let cursors = [""];
    let next = "";
    function reset() {
        generation += 1;
        cursors = [""];
        next = "";
    }
    async function load(direction, filters = {}) {
        if (direction === "first") {
            reset();
            criteria = Object.fromEntries(Object.entries(filters)
                .map(([key, value]) => [key, String(value ?? "").trim()])
                .filter(([, value]) => value));
        } else if (direction === "next" ? !next : direction !== "prev" || cursors.length < 2) {
            return null;
        }
        const token = ++generation;
        const draft = direction === "next" ? [...cursors, next]
            : direction === "prev" ? cursors.slice(0, -1) : cursors;
        const cursor = draft.at(-1);
        try {
            const page = await query("materials.search", cursor ? { ...criteria, cursor } : { ...criteria });
            if (token !== generation) return null;
            if (!Array.isArray(page?.items) || page.count !== page.items.length
                || !Number.isInteger(page.total) || !Number.isInteger(page.offset)
                || page.offset < 0 || page.total < page.offset + page.count
                || page.hasMore !== (page.offset + page.count < page.total)
                || (page.hasMore && (!page.count || !page.nextCursor))) {
                throw new Error("资料查询结果不完整，请重新查询。");
            }
            cursors = draft;
            next = page.hasMore ? page.nextCursor : "";
            return { ...page, canPrevious: cursors.length > 1 };
        } catch (error) {
            if (token !== generation) return null;
            throw error;
        }
    }
    return { reset, load };
}

/**
 * 挂载资料管理视图。
 *
 * @param {HTMLElement} root 框架分配给模块的视图根节点
 * @param {object} context 宿主模块上下文
 * @returns {Promise<void>} 首次查询和渲染完成后结束
 */
export default async function mount(root, context) {
    const make = context.element;
    const moduleId = context.module?.moduleId || "module_materials";
    const settings = context.settings ?? {};
    const defaultSort = ["updated-desc", "title-asc", "size-desc"].includes(settings.defaultSort)
        ? settings.defaultSort
        : "updated-desc";
    const state = {
        activeItems: [],
        trashItems: [],
        relations: [],
        view: "active",
        category: "ALL",
        format: "ALL",
        keyword: "",
        sort: defaultSort,
        selectedId: "",
        selectionMode: false,
        selectedIds: new Set(),
        autoSummarizeAll: settings.autoSummarizeAll === true,
        summaries: MATERIAL_SUMMARY_CACHE,
        aiRelations: new Map(),
        aiRelationRuns: new Map(),
        connectionSourceId: "",
        loading: true,
        error: ""
    };
    let refreshTimer = null;
    let refreshInFlight = null;
    let refreshRequested = false;
    let unsubscribeEvents = null;
    let lastEventSequence = 0;
    let autoSummaryRunning = false;
    let autoSummaryRunVersion = 0;
    let aiConfigured = null;
    let materialDragDepth = 0;
    let uploadInProgress = false;
    let uploadCancelRequested = false;
    let uploadController = null;
    let uploadAlertTimer = null;
    let moreMenuAnchor = null;

    const workspace = make("section", "materials-ui");
    workspace.setAttribute("aria-label", "本地资料库");
    workspace.dataset.orderlyFileDropZone = "true";

    const header = make("header", "materials-ui-header");
    const heading = make("div", "materials-ui-heading");
    const title = make("h1", "materials-ui-title", context.module?.title || "资料管理");
    const summary = make("p", "materials-ui-summary");
    heading.append(title, summary);

    const headerActions = make("div", "materials-ui-header-actions");
    const importButton = iconTextButton(context, "file", "导入资料", "materials-ui-primary");
    const refreshButton = iconButton(context, "refresh", "刷新资料");
    const findButton = iconTextButton(context, "search", "精准查找", "materials-ui-secondary");
    const textButton = iconTextButton(context, "search", "正文检索", "materials-ui-secondary");
    headerActions.append(findButton, textButton, importButton, refreshButton);
    header.append(heading, headerActions);

    const controls = make("div", "materials-ui-controls");
    const searchField = make("label", "materials-ui-search");
    searchField.append(iconNode(context, "search", 18));
    const searchInput = make("input", "materials-ui-search-input");
    searchInput.type = "search";
    searchInput.placeholder = "搜索标题、文件名、分类或标签";
    searchInput.setAttribute("aria-label", "搜索资料");
    searchField.append(searchInput);

    const formatSelect = make("select", "materials-ui-select");
    formatSelect.setAttribute("aria-label", "按文件格式筛选");

    const sortSelect = make("select", "materials-ui-select");
    sortSelect.setAttribute("aria-label", "资料排序");
    [
        ["updated-desc", "最近更新"],
        ["title-asc", "标题顺序"],
        ["size-desc", "文件大小"]
    ].forEach(([value, label]) => {
        const option = make("option", "", label);
        option.value = value;
        sortSelect.append(option);
    });
    sortSelect.value = defaultSort;

    const autoSummaryLabel = make("label", "materials-ui-auto-summary");
    const autoSummaryInput = make("input", "materials-ui-auto-summary-input");
    autoSummaryInput.type = "checkbox";
    autoSummaryInput.checked = state.autoSummarizeAll;
    autoSummaryLabel.append(
        autoSummaryInput,
        make("span", "materials-ui-auto-summary-track"),
        make("span", "materials-ui-auto-summary-copy", "自动生成全部摘要")
    );

    const viewSwitch = make("div", "materials-ui-view-switch");
    const viewIndicator = make("span", "materials-ui-view-indicator");
    viewIndicator.setAttribute("aria-hidden", "true");
    viewIndicator.hidden = true;
    const activeTab = make("button", "materials-ui-tab", "资料库");
    const trashTab = make("button", "materials-ui-tab", "回收站");
    const relationTab = make("button", "materials-ui-tab", "关系图");
    activeTab.type = "button";
    trashTab.type = "button";
    relationTab.type = "button";
    viewSwitch.append(viewIndicator, activeTab, relationTab, trashTab);
    const viewActions = make("div", "materials-ui-toolbar-actions");
    const listActions = make("div", "materials-ui-toolbar-action-group");
    listActions.append(formatSelect, sortSelect);
    controls.append(searchField, autoSummaryLabel, viewSwitch, viewActions);

    const content = make("div", "materials-ui-content");
    const body = make("div", "materials-ui-body");
    const categoryRail = make("aside", "materials-ui-categories");
    const listPanel = make("section", "materials-ui-list-panel");
    const listHeader = make("header", "materials-ui-list-header");
    const listHeaderCopy = make("div", "materials-ui-list-heading");
    const listTitle = make("h2", "materials-ui-list-title", "资料");
    const listCount = make("span", "materials-ui-count");
    const batchToggle = make("button", "materials-ui-batch-toggle");
    const batchToggleLabel = make("span", "", "批量删除");
    batchToggle.type = "button";
    batchToggle.append(iconNode(context, "trash", 15), batchToggleLabel);
    const list = make("div", "materials-ui-list");
    const batchBar = make("footer", "materials-ui-batch-bar");
    const batchStatus = make("strong", "materials-ui-batch-status", "已选择 0 项");
    const selectAllButton = make("button", "materials-ui-batch-link", "全选当前结果");
    const batchDeleteButton = iconTextButton(
        context,
        "trash",
        "移入回收站",
        "materials-ui-danger"
    );
    const batchActions = make("div", "materials-ui-batch-actions");
    batchToggle.setAttribute("aria-pressed", "false");
    selectAllButton.type = "button";
    batchDeleteButton.disabled = true;
    batchBar.hidden = true;
    batchActions.append(selectAllButton, batchDeleteButton);
    batchBar.append(batchStatus, batchActions);
    listHeaderCopy.append(listTitle, listCount);
    listHeader.append(listHeaderCopy, batchToggle);
    listPanel.append(listHeader, list, batchBar);

    const graphPanel = make("section", "materials-ui-graph-panel");
    const graphActions = make("div", "materials-ui-toolbar-action-group");
    const analyzeButton = iconTextButton(
        context,
        "spark",
        "AI 分析当前分类",
        "materials-ui-secondary materials-ui-analyze"
    );
    const clearAnalysisButton = iconButton(context, "close", "清除 AI 分析结果");
    graphActions.append(analyzeButton, clearAnalysisButton);
    const graphNotice = make("p", "materials-ui-graph-notice");
    graphNotice.setAttribute("role", "status");
    graphNotice.hidden = true;
    const graphCanvas = make("div", "materials-ui-graph-canvas");
    const graphSvg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    graphSvg.classList.add("materials-ui-graph-svg");
    graphSvg.setAttribute("viewBox", "0 0 1000 620");
    graphSvg.setAttribute("role", "group");
    graphSvg.setAttribute("tabindex", "-1");
    graphSvg.setAttribute("aria-label", "资料关系图");
    const graphTools = make("div", "materials-ui-graph-tools");
    const overview = make("details", "materials-ui-graph-overview");
    overview.append(make("summary", "", "全局视图"));
    const miniSvg = document.createElementNS(graphSvg.namespaceURI, "svg");
    miniSvg.setAttribute("aria-hidden", "true");
    overview.append(miniSvg);
    const categoryResize = make("div", "materials-ui-category-resize");
    const panelStorageKey = "orderly.materials.graph-category-panel";
    const defaultPanel = { x: 24, y: 24, width: 230, height: 320 };
    let panelGeometry = { ...defaultPanel };
    if (settings.rememberGraphPanel !== false) {
        try {
            const saved = JSON.parse(localStorage.getItem(panelStorageKey));
            if (saved && Object.keys(defaultPanel).every((key) => Number.isFinite(saved[key]))) {
                panelGeometry = saved;
            }
        } catch {
            // The graph remains usable if storage is unavailable.
        }
    }
    let graphPositions = new Map();
    let graphBounds = { width: 1000, height: 620 };
    let graphMatches = [];
    let searchIndex = 0;
    let searchCamera = null;
    let camera = { x: 500, y: 310, scale: 1 };
    let fitGraph = true;
    let detailOpen = false;
    let pendingSearch = false;
    let connectMode = false;
    let connectionDrag = null;
    let ignoreCanvasClick = false;
    let graphNodes = [];
    let graphEdgeViews = [];
    let graphTrace = null;
    let traceNoticeTimer;
    const traceNotice = make("div", "materials-ui-graph-trace-notice");
    traceNotice.setAttribute("role", "status");
    traceNotice.hidden = true;
    const traceGlow = document.createElementNS(graphSvg.namespaceURI, "g");
    traceGlow.setAttribute("aria-hidden", "true");
    traceNotice.addEventListener("animationend", () => { traceNotice.hidden = true; });
    let graphMutationPending = false;
    const graphStorageKey = "orderly.materials.graph-nodes";
    const nodePreferences = new Map();
    try {
        for (const [id, value] of Object.entries(JSON.parse(localStorage.getItem(graphStorageKey)) || {})) {
            if (value && typeof value === "object") nodePreferences.set(id, value);
        }
    } catch {
        // The graph remains usable without local preferences.
    }
    const connectionPreview = document.createElementNS(graphSvg.namespaceURI, "line");
    connectionPreview.classList.add("materials-ui-graph-connection-preview");
    connectionPreview.style.display = "none";
    const graphEmpty = make("p", "materials-ui-state", "当前分类没有可展示的资料。");
    graphCanvas.append(graphSvg, graphEmpty, graphTools, overview, graphNotice, traceNotice);
    graphPanel.append(graphCanvas);

    const detailPanel = make("aside", "materials-ui-detail");
    const graphLabelDialog = createGraphLabelDialog();
    body.append(categoryRail, listPanel, graphPanel, detailPanel);

    const moreMenu = make("div", "materials-ui-row-menu");
    moreMenu.hidden = true;
    moreMenu.setAttribute("role", "menu");
    moreMenu.setAttribute("aria-label", "资料更多操作");

    const dropOverlay = make("div", "materials-ui-drop-overlay");
    dropOverlay.hidden = true;
    dropOverlay.setAttribute("aria-hidden", "true");
    dropOverlay.append(
        iconNode(context, "file", 30),
        make("strong", "materials-ui-drop-title", "释放文件立即上传"),
        make("span", "materials-ui-drop-copy", "仅限当前支持的资料格式，单文件不超过 64 MB")
    );
    viewActions.append(listActions, graphActions);
    content.append(controls, body);
    workspace.append(header, content, moreMenu, dropOverlay, graphLabelDialog.dialog);

    const uploadAlert = createUploadAlert();
    workspace.append(uploadAlert.status, uploadAlert.failure);
    document.body.append(uploadAlert.alert);

    const searchDialog = createSearchDialog();
    workspace.append(searchDialog.dialog);
    findButton.addEventListener("click", searchDialog.open);
    textButton.addEventListener("click", () => void localTextDialog().catch(showError));
    const importDialog = createImportDialog();
    const editDialog = createEditDialog();
    const confirmDialog = createConfirmDialog();
    const relationDialog = createRelationDialog();
    workspace.append(
        importDialog.dialog,
        editDialog.dialog,
        confirmDialog.dialog,
        relationDialog.dialog
    );
    root.replaceChildren(workspace);
    const graphResizeObserver = setupGraphControls();
    const viewResizeObserver = new ResizeObserver(() => positionViewIndicator());
    for (const element of [viewSwitch, activeTab, trashTab, relationTab]) {
        viewResizeObserver.observe(element);
    }

    importButton.addEventListener("click", importDialog.open);
    refreshButton.addEventListener("click", () => void refreshData());
    workspace.addEventListener("dragenter", handleMaterialDragEnter);
    workspace.addEventListener("dragover", handleMaterialDragOver);
    workspace.addEventListener("dragleave", handleMaterialDragLeave);
    workspace.addEventListener("drop", handleMaterialDrop);
    window.addEventListener("dragend", resetMaterialDragState);
    window.addEventListener("blur", resetMaterialDragState);
    searchInput.addEventListener("input", () => {
        state.keyword = searchInput.value;
        if (state.view === "relations") {
            searchIndex = 0;
            pendingSearch = true;
        }
        resetBatchSelection();
        closeMoreMenu();
        renderView();
    });
    formatSelect.addEventListener("change", () => {
        state.format = formatSelect.value;
        resetBatchSelection();
        closeMoreMenu();
        renderView();
    });
    sortSelect.addEventListener("change", () => {
        state.sort = sortSelect.value;
        closeMoreMenu();
        renderView();
    });
    autoSummaryInput.addEventListener("change", () => {
        void setAutoSummarize(autoSummaryInput.checked);
    });
    batchToggle.addEventListener("click", toggleBatchMode);
    selectAllButton.addEventListener("click", toggleSelectAllVisible);
    batchDeleteButton.addEventListener("click", () => void trashSelectedItems());
    document.addEventListener("pointerdown", dismissMoreMenu, true);
    document.addEventListener("scroll", closeMoreMenu, true);
    window.addEventListener("resize", closeMoreMenu);
    activeTab.addEventListener("click", () => selectView("active"));
    trashTab.addEventListener("click", () => selectView("trash"));
    relationTab.addEventListener("click", () => selectView("relations"));
    analyzeButton.addEventListener("click", () => void analyzeCategoryRelations());
    clearAnalysisButton.addEventListener("click", clearAiRelations);

    renderView();

    const disconnectObserver = new MutationObserver(() => {
        if (!workspace.isConnected) {
            cleanupRefresh();
            clearTimeout(traceNoticeTimer);
            graphResizeObserver.disconnect();
            viewResizeObserver.disconnect();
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
    if (context.referenceId && workspace.isConnected && !state.error) {
        const selected = state.activeItems.find((item) => item.id === context.referenceId);
        state.selectedId = selected?.id || "";
        renderView();
        if (!selected) {
            showError(new Error("关联资料已不可用，未打开其他资料。"));
        } else {
            list.querySelector('.materials-ui-row[data-selected="true"]')?.scrollIntoView({ block: "nearest" });
        }
    }

    function handleFrameworkEvent(event) {
        if (!workspace.isConnected) {
            cleanupRefresh();
            return;
        }
        if (!materialDataEvent(event, moduleId)) {
            return;
        }
        const sequence = Number(event.seq);
        if (Number.isFinite(sequence)) {
            if (sequence <= lastEventSequence) {
                return;
            }
            lastEventSequence = sequence;
        }
        scheduleRefresh();
    }

    function scheduleRefresh() {
        if (refreshTimer !== null) {
            window.clearTimeout(refreshTimer);
        }
        refreshTimer = window.setTimeout(() => {
            refreshTimer = null;
            if (workspace.isConnected) {
                void refreshData();
            }
        }, MATERIAL_EVENT_REFRESH_DELAY);
    }

    async function refreshData() {
        if (refreshInFlight) {
            refreshRequested = true;
            return refreshInFlight;
        }
        refreshInFlight = loadData();
        try {
            await refreshInFlight;
        } finally {
            refreshInFlight = null;
            if (refreshRequested && workspace.isConnected) {
                refreshRequested = false;
                scheduleRefresh();
            }
        }
    }

    async function loadData() {
        try {
            const [active, trash, relations] = await Promise.all([
                context.query("materials.list"),
                context.query("materials.trash.list"),
                context.query("materials.relations")
            ]);
            if (!workspace.isConnected) {
                return;
            }
            state.activeItems = Array.isArray(active?.items) ? active.items : [];
            state.trashItems = Array.isArray(trash?.items) ? trash.items : [];
            state.relations = Array.isArray(relations?.items) ? relations.items : [];
            state.loading = false;
            state.error = "";
            ensureSelection();
            renderView();
            if (!context.referenceId) void maybeRunAutoSummaries();
        } catch (error) {
            state.loading = false;
            state.error = error?.message || "资料读取失败";
            renderView();
        }
    }

    function selectView(view) {
        if (state.view === view) {
            return;
        }
        resetBatchSelection();
        closeMoreMenu();
        state.view = view;
        clearGraphTrace();
        detailOpen = false;
        connectMode = false;
        cancelConnectionDrag();
        if (view === "relations") {
            fitGraph = true;
            pendingSearch = Boolean(state.keyword.trim());
        }
        state.category = "ALL";
        state.selectedId = "";
        state.connectionSourceId = "";
        if (view === "relations") {
            resetBatchSelection();
        }
        ensureSelection();
        body.classList.remove("is-view-entering");
        body.getBoundingClientRect();
        renderView(true);
        body.classList.add("is-view-entering");
    }

    function positionViewIndicator(animate = false) {
        const tab = viewSwitch.querySelector('[aria-pressed="true"]');
        if (!tab || !tab.offsetWidth) return;
        const width = tab.offsetWidth + "px";
        const height = tab.offsetHeight + "px";
        const transform = `translate(${tab.offsetLeft}px, ${tab.offsetTop}px)`;
        if (viewIndicator.style.width === width && viewIndicator.style.height === height
                && viewIndicator.style.transform === transform) return;
        viewIndicator.classList.toggle("is-sliding", animate && !viewIndicator.hidden);
        Object.assign(viewIndicator.style, { width, height, transform });
        viewIndicator.hidden = false;
    }

    function ensureSelection() {
        const visible = sortedFilteredItems();
        if (!visible.some((item) => item.id === state.selectedId)) {
            state.selectedId = visible[0]?.id || "";
        }
    }

    function sortedFilteredItems({
        keyword = state.keyword, category = state.category
    } = {}) {
        const source = state.view === "trash" ? state.trashItems : state.activeItems;
        const visible = source.filter((item) => materialMatches(item, {
            keyword,
            category,
            format: state.view === "relations" ? "ALL" : state.format
        }));
        return visible.sort((left, right) => {
            if (state.sort === "title-asc") {
                return String(left.title ?? "").localeCompare(
                    String(right.title ?? ""),
                    "zh-CN"
                );
            }
            if (state.sort === "size-desc") {
                return Number(right.sizeBytes || 0) - Number(left.sizeBytes || 0);
            }
            return String(right.updatedAt ?? "").localeCompare(String(left.updatedAt ?? ""));
        });
    }

    function renderView(animateSwitch = false) {
        closeMoreMenu();
        if (state.view !== "active") {
            resetBatchSelection();
        }
        summary.textContent = `${state.activeItems.length} 份资料 · ${state.relations.length} 条关系 · ${state.trashItems.length} 份在回收站`;
        autoSummaryInput.checked = state.autoSummarizeAll;
        activeTab.textContent = `资料库 ${state.activeItems.length}`;
        trashTab.textContent = `回收站 ${state.trashItems.length}`;
        relationTab.textContent = `关系图 ${state.relations.length}`;
        activeTab.setAttribute("aria-pressed", String(state.view === "active"));
        trashTab.setAttribute("aria-pressed", String(state.view === "trash"));
        relationTab.setAttribute("aria-pressed", String(state.view === "relations"));
        positionViewIndicator(animateSwitch === true);
        textButton.hidden = findButton.hidden = importButton.hidden = state.view !== "active";
        renderFormatOptions();
        renderCategories();

        const isGraph = state.view === "relations";
        listActions.inert = isGraph;
        graphActions.inert = !isGraph;
        content.dataset.view = state.view;
        if (isGraph && categoryRail.parentElement !== graphCanvas) {
            graphCanvas.append(categoryRail, categoryResize, detailPanel);
        } else if (!isGraph && categoryRail.parentElement === graphCanvas) {
            body.prepend(categoryRail);
            body.append(detailPanel);
        }
        detailPanel.hidden = isGraph && !detailOpen;
        const currentCategory = sortedFilteredItems({ keyword: "" });
        let visible = sortedFilteredItems();
        if (isGraph) {
            graphMatches = state.keyword.trim() ? visible : [];
            searchIndex = Math.min(searchIndex, Math.max(0, graphMatches.length - 1));
            const target = graphMatches[searchIndex]
                || currentCategory.find((item) => item.id === state.selectedId);
            const top = currentCategory.slice(0, MAX_RELATION_NODES);
            if (target && !top.some((item) => item.id === target.id)) {
                top.splice(Math.min(top.length, MAX_RELATION_NODES - 1), 1, target);
            }
            visible = top;
        }
        if (isGraph && !visible.some((item) => item.id === state.selectedId)) {
            state.selectedId = visible[0]?.id || "";
            state.connectionSourceId = "";
        }
        body.dataset.view = state.view;
        listPanel.hidden = state.view === "relations";
        graphPanel.hidden = state.view !== "relations";

        if (state.view === "relations") {
            const aiRun = aiRelationRun();
            analyzeButton.disabled = currentCategory.length < 2 || aiRun.status === "loading";
            analyzeButton.querySelector("span:last-child").textContent =
                aiRun.status === "loading" ? "AI 分析中" : "AI 分析当前分类";
            clearAnalysisButton.disabled = state.aiRelations.size === 0;
            if (aiRun.error) {
                graphNotice.dataset.state = "error";
                graphNotice.textContent = aiRun.error;
            } else if (connectMode) {
                graphNotice.dataset.state = "connecting";
                graphNotice.textContent = "请选择连线起点。";
            } else if (state.connectionSourceId) {
                graphNotice.dataset.state = "connecting";
                graphNotice.textContent = "已选择起点，请点击另一份资料完成连线。";
            } else if (state.keyword.trim()) {
                graphNotice.dataset.state = "idle";
                graphNotice.textContent = graphMatches.length
                    ? `${searchIndex + 1} / ${graphMatches.length} 项匹配，按回车定位下一项`
                    : "没有匹配资料。";
            } else {
                graphNotice.dataset.state = "idle";
                graphNotice.textContent = "";
            }
            graphNotice.hidden = !graphNotice.textContent;
            renderGraph(visible);
            if (detailOpen) renderDetail(visible.find((item) => item.id === state.selectedId) || null);
            updateGraphCamera();
            return;
        }

        const visibleIds = new Set(visible.map((item) => item.id));
        state.selectedIds = new Set(
            [...state.selectedIds].filter((id) => visibleIds.has(id))
        );
        listCount.textContent = `${visible.length} 项`;
        listTitle.textContent = state.view === "active" ? "资料目录" : "回收站";
        batchToggle.hidden = state.view !== "active";
        batchToggle.dataset.mode = state.selectionMode ? "cancel" : "select";
        batchToggleLabel.textContent = state.selectionMode ? "取消" : "批量删除";
        batchToggle.setAttribute("aria-pressed", String(state.selectionMode));
        batchBar.hidden = !state.selectionMode;
        batchStatus.textContent = `已选择 ${state.selectedIds.size} 项`;
        selectAllButton.textContent = state.selectedIds.size === visible.length && visible.length
            ? "取消全选"
            : "全选当前结果";
        selectAllButton.disabled = visible.length === 0;
        batchDeleteButton.disabled = state.selectedIds.size === 0;
        batchDeleteButton.querySelector("span:last-child").textContent =
            state.selectedIds.size ? `移入回收站（${state.selectedIds.size}）` : "移入回收站";
        if (state.loading) {
            list.replaceChildren(make("p", "materials-ui-state", "正在读取资料…"));
        } else if (state.error) {
            list.replaceChildren(make("p", "materials-ui-state is-error", state.error));
        } else if (!visible.length) {
            list.replaceChildren(make(
                "p",
                "materials-ui-state",
                state.view === "active" ? "当前没有资料。" : "回收站为空。"
            ));
        } else {
            list.replaceChildren(...visible.map(materialRow));
        }
        renderDetail(visible.find((item) => item.id === state.selectedId) || null);
    }

    function graphCategoryKey() {
        return state.category || "ALL";
    }

    function aiRelationRun(categoryKey = graphCategoryKey()) {
        return state.aiRelationRuns.get(categoryKey) || { status: "idle", error: "" };
    }

    function activeSavedRelations(nodes) {
        const ids = new Set(nodes.map((item) => item.id));
        return state.relations.filter((relation) =>
            relation
            && relation.status === "ACTIVE"
            && ids.has(relation.sourceItemId)
            && ids.has(relation.targetItemId)
        );
    }

    function activeAiRelations(nodes) {
        const ids = new Set(nodes.map((item) => item.id));
        const stored = state.aiRelations.get(graphCategoryKey()) || [];
        return stored.filter((relation) =>
            relation
            && ids.has(relation.sourceItemId)
            && ids.has(relation.targetItemId)
        );
    }

    function graphEdges(nodes) {
        const local = materialLocalRelations(nodes).map((edge) => ({
            ...edge,
            source: "local"
        }));
        const saved = activeSavedRelations(nodes).map((edge) => ({
            ...edge,
            reason: edge.note || "",
            confidence: 1,
            source: "saved"
        }));
        const ai = activeAiRelations(nodes).map((edge) => ({
            ...edge,
            source: "ai"
        }));
        return [...local, ...saved, ...ai];
    }

    function setupGraphControls() {
        const control = (label, text, action) => {
            const button = make("button", "materials-ui-secondary", text);
            button.type = "button";
            button.title = label;
            button.setAttribute("aria-label", label);
            button.addEventListener("click", action);
            return button;
        };
        graphTools.append(
            control("适应全图", "⛶", () => {
                fitGraph = true;
                updateGraphCamera();
            }),
            control("放大", "+", () => zoomGraph(1.2)),
            control("缩小", "−", () => zoomGraph(1 / 1.2))
        );
        graphActions.append(control("开始连线", "开始连线", () => {
            connectMode = !connectMode && !state.connectionSourceId;
            state.connectionSourceId = "";
            detailOpen = false;
            renderView();
        }));
        searchInput.addEventListener("keydown", (event) => {
            if (state.view !== "relations" || event.key !== "Enter" || !graphMatches.length) return;
            event.preventDefault();
            searchIndex = (searchIndex + (event.shiftKey ? -1 : 1) + graphMatches.length)
                % graphMatches.length;
            pendingSearch = true;
            renderView();
        });

        setupConnectionDrag();
        graphSvg.addEventListener("wheel", (event) => {
            event.preventDefault();
            const rect = graphSvg.getBoundingClientRect();
            zoomGraph(event.deltaY < 0 ? 1.12 : 1 / 1.12,
                event.clientX - rect.left - rect.width / 2,
                event.clientY - rect.top - rect.height / 2);
        }, { passive: false });
        bindGraphDrag(graphSvg, (event) => {
            if (event.target.closest("[data-node-id], [data-relation-hit]")) return null;
            const start = { ...camera };
            return (dx, dy) => {
                fitGraph = false;
                camera.x = start.x - dx / start.scale;
                camera.y = start.y - dy / start.scale;
                updateGraphCamera();
            };
        }, () => { ignoreCanvasClick = true; });
        graphSvg.addEventListener("click", (event) => {
            if (ignoreCanvasClick) {
                ignoreCanvasClick = false;
                return;
            }
            if (event.target.closest("[data-node-id], [data-relation-hit]")) return;
            if (graphTrace) {
                clearGraphTrace();
            } else if (detailOpen) {
                detailOpen = false;
                detailPanel.hidden = true;
            }
        });
        bindGraphDrag(categoryRail, (event) => {
            if (!event.target.closest(".materials-ui-category-title")) return null;
            const start = { ...panelGeometry };
            return (dx, dy) => {
                panelGeometry.x = start.x + dx <= 30 ? 8 : start.x + dx;
                panelGeometry.y = start.y + dy;
                positionCategoryPanel();
            };
        }, saveCategoryPanel);
        bindGraphDrag(categoryResize, () => {
            const start = { ...panelGeometry };
            return (dx, dy) => {
                panelGeometry.width = start.width + dx;
                panelGeometry.height = start.height + dy;
                positionCategoryPanel();
            };
        }, saveCategoryPanel);
        miniSvg.addEventListener("click", (event) => {
            const transform = miniSvg.getScreenCTM();
            if (!transform) return;
            const position = new DOMPoint(event.clientX, event.clientY).matrixTransform(transform.inverse());
            camera.x = position.x;
            camera.y = position.y;
            fitGraph = false;
            updateGraphCamera();
        });
        const observer = new ResizeObserver(() => {
            if (state.view === "relations") updateGraphCamera();
        });
        observer.observe(graphCanvas);
        return observer;
    }

    function setupConnectionDrag() {
        graphSvg.addEventListener("pointerdown", (event) => {
            ignoreCanvasClick = false;
            if (!event.isPrimary || event.button !== 0) return;
            const node = event.target.closest("[data-node-id]");
            const edgeTarget = event.target.closest("[data-relation-hit]");
            const edge = edgeTarget && graphEdgeViews.find((view) => view.hit === edgeTarget || view.label === edgeTarget)?.edge;
            const port = event.target.closest(".materials-ui-graph-port");
            const icon = event.target.closest(".materials-ui-graph-node-icon-box, .materials-ui-graph-file-icon");
            if (!edge && (!node || (!port && !icon))) return;
            const cursor = graphPoint(event.clientX, event.clientY);
            if (!cursor) return;
            let sourceId = node?.dataset.nodeId;
            let movedEndpoint;
            if (edge) {
                const source = graphPositions.get(edge.sourceItemId);
                const target = graphPositions.get(edge.targetItemId);
                const nearSource = Math.hypot(cursor.x - source.x, cursor.y - source.y)
                    < Math.hypot(cursor.x - target.x, cursor.y - target.y);
                movedEndpoint = nearSource ? "sourceId" : "targetId";
                sourceId = nearSource ? edge.targetItemId : edge.sourceItemId;
            }
            const drag = {
                id: event.pointerId, startX: event.clientX, startY: event.clientY,
                x: event.clientX, y: event.clientY, sourceId, edge, movedEndpoint,
                source: node, active: false, moveNode: Boolean(icon && !port && !edge)
            };
            if (drag.moveNode) {
                drag.origin = { ...graphPositions.get(sourceId) };
                drag.startPoint = cursor;
            }
            connectionDrag = drag;
            if (!drag.moveNode) drag.timer = setTimeout(() => startConnectionDrag(drag), 280);
        });
        graphSvg.addEventListener("pointermove", (event) => {
            const drag = connectionDrag;
            if (!drag || drag.id !== event.pointerId) return;
            drag.x = event.clientX;
            drag.y = event.clientY;
            if (!drag.active && Math.hypot(drag.x - drag.startX, drag.y - drag.startY) > 8) {
                startConnectionDrag(drag);
            }
            if (!drag.active) return;
            if (drag.moveNode) {
                const point = graphPoint(drag.x, drag.y);
                if (!point) return;
                const position = {
                    x: Math.max(30, Math.min(graphBounds.width - 30, drag.origin.x + point.x - drag.startPoint.x)),
                    y: Math.max(55, Math.min(graphBounds.height - 45, drag.origin.y + point.y - drag.startPoint.y))
                };
                moveGraphNode(drag.source, position);
            } else {
                updateConnectionPreview();
            }
        });
        graphSvg.addEventListener("pointerup", (event) => {
            const drag = connectionDrag;
            if (!drag || drag.id !== event.pointerId) return;
            if (!drag.active) {
                cancelConnectionDrag();
                return;
            }
            ignoreCanvasClick = true;
            if (drag.moveNode) {
                const position = graphPositions.get(drag.sourceId);
                rememberGraphNode(drag.sourceId, { position });
                cancelConnectionDrag();
                return;
            }
            const target = document.elementFromPoint(event.clientX, event.clientY)?.closest("[data-node-id]");
            cancelConnectionDrag();
            if (!target || !graphSvg.contains(target)) return;
            const targetId = target.dataset.nodeId;
            if (!drag.edge) {
                if (targetId !== drag.sourceId) createGraphRelation(drag.sourceId, targetId);
            } else if (targetId === drag.sourceId) {
                void performGraphMutation("materials.relation.archive", { id: drag.edge.id }, "资料关系已归档");
            } else {
                const originalId = drag.movedEndpoint === "sourceId"
                    ? drag.edge.sourceItemId : drag.edge.targetItemId;
                if (targetId !== originalId) void reconnectGraphRelation(drag, targetId);
            }
        });
        graphSvg.addEventListener("pointerleave", () => {
            if (!connectionDrag?.active) cancelConnectionDrag();
        });
        graphSvg.addEventListener("pointercancel", () => cancelConnectionDrag(true));
        graphSvg.addEventListener("lostpointercapture", () => cancelConnectionDrag(true));
        graphCanvas.addEventListener("keydown", (event) => {
            if (event.key !== "Escape") return;
            if (connectionDrag) cancelConnectionDrag(true);
            else clearGraphTrace();
        });
    }

    function graphPoint(x, y) {
        const transform = graphSvg.getScreenCTM();
        return transform && new DOMPoint(x, y).matrixTransform(transform.inverse());
    }

    function startConnectionDrag(drag) {
        if (connectionDrag !== drag) return;
        clearTimeout(drag.timer);
        graphSvg.setPointerCapture(drag.id);
        drag.active = true;
        if (drag.source) drag.source.dataset.dragSource = "true";
        if (drag.edge) {
            const view = graphEdgeViews.find((entry) => entry.edge === drag.edge);
            if (view) {
                view.line.dataset.dragging = "true";
                view.label?.setAttribute("data-dragging", "true");
            }
        }
        detailOpen = false;
        detailPanel.hidden = true;
        if (!drag.moveNode) updateConnectionPreview();
    }

    function updateConnectionPreview() {
        const drag = connectionDrag;
        const source = graphPositions.get(drag?.sourceId);
        if (!drag?.active || drag.moveNode || !source) return;
        const cursor = graphPoint(drag.x, drag.y);
        if (!cursor) return;
        const dx = cursor.x - source.x;
        const dy = cursor.y - source.y;
        const inset = Math.min(1, GRAPH_ICON_HALF_SIZE / Math.max(1, Math.abs(dx), Math.abs(dy)));
        connectionPreview.setAttribute("x1", drag.edge ? source.x + dx * inset : source.x);
        connectionPreview.setAttribute("y1", drag.edge ? source.y + dy * inset : source.y + GRAPH_ICON_HALF_SIZE + 12);
        connectionPreview.setAttribute("x2", cursor.x);
        connectionPreview.setAttribute("y2", cursor.y);
        connectionPreview.style.display = "";
    }

    function cancelConnectionDrag(restore = false) {
        const drag = connectionDrag;
        if (!drag) return;
        connectionDrag = null;
        clearTimeout(drag.timer);
        if (drag.source) delete drag.source.dataset.dragSource;
        if (restore && drag.active && drag.moveNode) moveGraphNode(drag.source, drag.origin);
        if (drag.edge) {
            const view = graphEdgeViews.find((entry) => entry.edge === drag.edge);
            if (view) {
                delete view.line.dataset.dragging;
                view.label?.removeAttribute("data-dragging");
            }
        }
        connectionPreview.style.display = "none";
        if (graphSvg.hasPointerCapture(drag.id)) graphSvg.releasePointerCapture(drag.id);
    }

    function rememberGraphNode(id, preferences) {
        nodePreferences.set(id, { ...nodePreferences.get(id), ...preferences });
        try {
            localStorage.setItem(graphStorageKey, JSON.stringify(Object.fromEntries(nodePreferences)));
        } catch {
            // Keep the current view usable if persistence is unavailable.
        }
    }

    function graphNodeTitle(item) {
        const alias = nodePreferences.get(item.id)?.alias;
        return (typeof alias === "string" && alias) || item.title || item.fileName || item.id;
    }

    function createGraphRelation(sourceId, targetId) {
        connectMode = false;
        state.connectionSourceId = "";
        void performGraphMutation("materials.relation.create",
            { sourceId, targetId, relationType: "related" }, "已新增资料关系");
    }

    async function reconnectGraphRelation(drag, targetId) {
        const target = graphNodes.find((item) => item.id === targetId);
        if (!target) return;
        const accepted = await confirmDialog.ask("调整关系端点",
            `将「${drag.edge.label}」改接到「${graphNodeTitle(target)}」？`, "确认改接");
        if (accepted) {
            await performGraphMutation("materials.relation.update",
                { id: drag.edge.id, [drag.movedEndpoint]: targetId }, "已调整资料关系");
        }
    }

    async function performGraphMutation(action, args, message) {
        if (graphMutationPending) return;
        graphMutationPending = true;
        try {
            await runAction(action, args, message);
        } finally {
            graphMutationPending = false;
        }
    }

    function graphTraceDetails(id) {
        const edges = graphEdgeViews.map(({ edge }) => edge);
        const depths = materialGraphHopLevels(id, edges);
        const crossings = new Map();
        for (const edge of edges) {
            const source = depths.get(edge.sourceItemId);
            const target = depths.get(edge.targetItemId);
            if (source === undefined || target === undefined) continue;
            crossings.set(edge, { level: Math.min(source, target) + 1, reverse: source > target });
        }
        return {
            crossings,
            maximum: Math.max(0, ...Array.from(crossings.values(), ({ level }) => level))
        };
    }

    function advanceGraphTrace(item, port) {
        const { crossings, maximum } = graphTraceDetails(item.id);
        const prior = graphTrace?.id === item.id ? graphTrace.level : 0;
        const level = Math.min(maximum, prior + 1);
        graphTrace = { id: item.id, level, crossings, port };
        paintGraphTrace(true);
        showTraceNotice(!maximum ? "无关联" : level === prior
            ? `已显示全部 ${level} 级关联` : `${level} 级关联`);
    }

    function paintGraphTrace(animate = false) {
        traceGlow.replaceChildren();
        for (const port of graphSvg.querySelectorAll(".materials-ui-graph-port")) {
            port.setAttribute("aria-pressed",
                String(port.closest("[data-node-id]").dataset.nodeId === graphTrace?.id));
        }
        for (const view of graphEdgeViews) {
            const { edge, line } = view;
            const crossing = graphTrace?.crossings.get(edge);
            const lit = Boolean(crossing && crossing.level <= graphTrace.level);
            line.dataset.trace = graphTrace ? (lit ? "lit" : "dim") : "";
            view.glow = null;
            if (!animate || !lit || document.documentElement.dataset.motion === "none") continue;
            const glow = document.createElementNS(graphSvg.namespaceURI, "path");
            glow.classList.add("materials-ui-graph-trace-glow");
            glow.setAttribute("pathLength", "100");
            glow.dataset.reverse = String(crossing.reverse);
            glow.style.setProperty("--materials-trace-delay",
                String((crossing.level - 1) / Math.max(1, graphTrace.level / 8)));
            glow.setAttribute("d", line.getAttribute("d"));
            view.glow = glow;
            glow.addEventListener("animationend", () => {
                glow.remove();
                if (view.glow === glow) view.glow = null;
            }, { once: true });
            traceGlow.append(glow);
        }
    }

    function clearGraphTrace() {
        if (!graphTrace) return;
        graphTrace = null;
        clearTimeout(traceNoticeTimer);
        traceNotice.hidden = true;
        paintGraphTrace();
    }

    function showTraceNotice(message) {
        clearTimeout(traceNoticeTimer);
        traceNotice.classList.remove("is-leaving");
        traceNotice.textContent = message;
        traceNotice.hidden = false;
        positionTraceNotice();
        traceNoticeTimer = setTimeout(() => {
            if (document.documentElement.dataset.motion === "none") {
                traceNotice.hidden = true;
            } else {
                traceNotice.classList.add("is-leaving");
            }
        }, 850);
    }

    function positionTraceNotice() {
        if (traceNotice.hidden || !graphTrace?.port?.isConnected) return;
        const anchor = graphTrace.port.getBoundingClientRect();
        const canvas = graphCanvas.getBoundingClientRect();
        const left = Math.min(anchor.right - canvas.left + 8, canvas.width - traceNotice.offsetWidth - 8);
        const top = Math.min(anchor.top - canvas.top - 8, canvas.height - traceNotice.offsetHeight - 8);
        traceNotice.style.left = `${Math.max(8, left)}px`;
        traceNotice.style.top = `${Math.max(8, top)}px`;
    }

    function moveGraphNode(node, position) {
        graphPositions.set(node.dataset.nodeId, position);
        node.setAttribute("transform", `translate(${position.x} ${position.y})`);
        for (const view of graphEdgeViews) positionGraphEdge(view);
        updateMinimap(graphEdgeViews.map((view) => view.edge));
        updateGraphCamera();
    }

    function positionGraphEdge({ edge, line, hit, label, glow }) {
        const { x: x1, y: y1 } = graphPositions.get(edge.sourceItemId);
        const { x: x2, y: y2 } = graphPositions.get(edge.targetItemId);
        const vertical = Math.abs(y2 - y1) >= Math.abs(x2 - x1) / 2;
        const dx = vertical ? 0 : Math.sign(x2 - x1) * GRAPH_ICON_HALF_SIZE;
        const dy = vertical ? Math.sign(y2 - y1) * GRAPH_ICON_HALF_SIZE : 0;
        const middleX = (x1 + x2) / 2;
        const middleY = (y1 + y2) / 2;
        const path = `M ${x1 + dx} ${y1 + dy} Q ${middleX + (vertical ? 24 : 0)} ${middleY + (vertical ? 0 : -18)} ${x2 - dx} ${y2 - dy}`;
        line.setAttribute("d", path);
        hit?.setAttribute("d", path);
        glow?.setAttribute("d", path);
        label?.setAttribute("x", middleX);
        label?.setAttribute("y", middleY - 6);
    }

    function bindGraphDrag(element, begin, finish) {
        let drag = null;
        element.addEventListener("pointerdown", (event) => {
            if (event.button !== 0 || !event.isPrimary) return;
            const move = begin(event);
            if (!move) return;
            drag = { id: event.pointerId, x: event.clientX, y: event.clientY, move, active: false };
            element.setPointerCapture(event.pointerId);
        });
        element.addEventListener("pointermove", (event) => {
            if (!drag || event.pointerId !== drag.id) return;
            const dx = event.clientX - drag.x;
            const dy = event.clientY - drag.y;
            if (!drag.active && Math.hypot(dx, dy) < 5) return;
            drag.active = true;
            element.dataset.dragging = "true";
            drag.move(dx, dy);
        });
        const end = (event) => {
            if (!drag || event.pointerId !== drag.id) return;
            if (drag.active) finish?.();
            delete element.dataset.dragging;
            drag = null;
        };
        element.addEventListener("pointerup", end);
        element.addEventListener("lostpointercapture", end);
    }

    function positionCategoryPanel() {
        const maxWidth = Math.max(100, graphCanvas.clientWidth - 16);
        const maxHeight = Math.max(100, graphCanvas.clientHeight - 16);
        const { x, y, width, height } = panelGeometry;
        const w = Math.min(maxWidth, Math.min(420, Math.max(175, width)));
        const h = Math.min(maxHeight, Math.max(120, height));
        const left = Math.max(8, Math.min(x, graphCanvas.clientWidth - w - 8));
        const top = Math.max(8, Math.min(y, graphCanvas.clientHeight - h - 8));
        for (const [property, value] of Object.entries({ left, top, width: w, height: h })) {
            categoryRail.style.setProperty("--materials-panel-" + property, value + "px");
        }
        categoryResize.style.left = (left + w - 15) + "px";
        categoryResize.style.top = (top + h - 15) + "px";
    }

    function saveCategoryPanel() {
        if (settings.rememberGraphPanel === false) return;
        try {
            localStorage.setItem(panelStorageKey, JSON.stringify(panelGeometry));
        } catch {
            // Storage is optional.
        }
    }

    function zoomGraph(factor, offsetX = 0, offsetY = 0) {
        const previous = camera.scale;
        camera.scale = Math.max(0.12, Math.min(3, previous * factor));
        camera.x += offsetX * (1 / previous - 1 / camera.scale);
        camera.y += offsetY * (1 / previous - 1 / camera.scale);
        fitGraph = false;
        updateGraphCamera();
    }

    function updateGraphCamera(makeRoom = false) {
        const width = graphSvg.clientWidth;
        const height = graphSvg.clientHeight;
        if (!width || !height) return;
        if (fitGraph) {
            const leftSpace = Math.min(250, width * 0.28);
            camera.scale = Math.min(1.1,
                (width - leftSpace) / graphBounds.width, height / graphBounds.height);
            camera.x = graphBounds.width / 2 - leftSpace / (2 * camera.scale);
            camera.y = graphBounds.height / 2;
        }
        const worldWidth = width / camera.scale;
        const worldHeight = height / camera.scale;
        const left = camera.x - worldWidth / 2;
        const top = camera.y - worldHeight / 2;
        graphSvg.setAttribute("viewBox", [left, top, worldWidth, worldHeight].join(" "));
        if (connectionDrag?.active) updateConnectionPreview();
        positionTraceNotice();
        const viewport = miniSvg.lastElementChild;
        if (viewport) {
            viewport.setAttribute("x", left);
            viewport.setAttribute("y", top);
            viewport.setAttribute("width", worldWidth);
            viewport.setAttribute("height", worldHeight);
        }
        positionCategoryPanel();
        const position = graphPositions.get(state.selectedId);
        if (!position || !detailOpen) return;
        const x = (position.x - left) * camera.scale;
        const y = (position.y - top) * camera.scale;
        const gap = GRAPH_ICON_HALF_SIZE * camera.scale + 12;
        const panelWidth = detailPanel.offsetWidth;
        const maxLeft = Math.max(8, width - panelWidth - 8);
        if (makeRoom && x + gap > maxLeft) {
            fitGraph = false;
            camera.x += (x + gap - maxLeft) / camera.scale;
            updateGraphCamera();
            return;
        }
        detailPanel.style.left = Math.max(8, Math.min(x + gap, maxLeft)) + "px";
        detailPanel.style.top = Math.max(8, Math.min(y - 35, height - detailPanel.offsetHeight - 8)) + "px";
    }

    function updateMinimap(edges) {
        const ns = graphSvg.namespaceURI;
        miniSvg.setAttribute("viewBox", [0, 0, graphBounds.width, graphBounds.height].join(" "));
        const content = [];
        for (const edge of edges) {
            const start = graphPositions.get(edge.sourceItemId);
            const end = graphPositions.get(edge.targetItemId);
            if (!start || !end) continue;
            const line = document.createElementNS(ns, "line");
            for (const [key, value] of Object.entries({ x1: start.x, y1: start.y, x2: end.x, y2: end.y })) {
                line.setAttribute(key, value);
            }
            content.push(line);
        }
        for (const { x, y } of graphPositions.values()) {
            const dot = document.createElementNS(ns, "circle");
            dot.setAttribute("cx", x);
            dot.setAttribute("cy", y);
            dot.setAttribute("r", "13");
            content.push(dot);
        }
        miniSvg.replaceChildren(...content, document.createElementNS(ns, "rect"));
    }

    function renderGraph(nodes) {
        cancelConnectionDrag();
        graphNodes = nodes;
        const edges = graphEdges(nodes);
        graphEdgeViews = [];
        const columns = Math.max(2, Math.min(8, Math.ceil(Math.sqrt(nodes.length))));
        const width = Math.max(650, columns * 220 + 100);
        const height = Math.max(560, Math.ceil(nodes.length / columns) * 185 + 120);
        graphBounds = { width, height };
        const positions = new Map(nodes.map((item, index) => {
            const column = index % columns;
            const row = Math.floor(index / columns);
            const count = Math.min(columns, nodes.length - row * columns);
            return [item.id, {
                x: width / 2 + (column - (count - 1) / 2) * 220,
                y: 120 + row * 185
            }];
        }));
        if (nodes.length === 3 && edges.length) {
            const center = [...nodes].sort((left, right) => {
                const degree = (item) => edges.filter((edge) =>
                    edge.sourceItemId === item.id || edge.targetItemId === item.id).length;
                return degree(right) - degree(left);
            })[0];
            positions.set(center.id, { x: width / 2, y: 150 });
            nodes.filter((item) => item.id !== center.id).forEach((item, index) => {
                positions.set(item.id, { x: width / 2 + (index ? 130 : -130), y: 365 });
            });
        }
        for (const item of nodes) {
            const position = nodePreferences.get(item.id)?.position;
            if (Number.isFinite(position?.x) && Number.isFinite(position?.y)) {
                positions.set(item.id, {
                    x: Math.max(30, Math.min(width - 30, position.x)),
                    y: Math.max(55, Math.min(height - 45, position.y))
                });
            }
        }
        graphPositions = positions;
        const titleLookup = new Map(nodes.map((item) => [
            item.id,
            graphNodeTitle(item)
        ]));
        const namespace = "http://www.w3.org/2000/svg";
        const definitions = document.createElementNS(namespace, "defs");
        const marker = document.createElementNS(namespace, "marker");
        marker.setAttribute("id", "materials-ui-graph-arrow");
        marker.setAttribute("viewBox", "0 0 10 10");
        marker.setAttribute("refX", "8");
        marker.setAttribute("refY", "5");
        marker.setAttribute("markerWidth", "7");
        marker.setAttribute("markerHeight", "7");
        marker.setAttribute("orient", "auto-start-reverse");
        const markerPath = document.createElementNS(namespace, "path");
        markerPath.setAttribute("d", "M 0 0 L 10 5 L 0 10 z");
        markerPath.classList.add("materials-ui-graph-arrow-path");
        marker.append(markerPath);
        definitions.append(marker);
        graphSvg.replaceChildren(definitions, connectionPreview);
        graphSvg.setAttribute(
            "aria-label",
            `资料关系图，${nodes.length} 个节点，${edges.length} 条关系`
        );
        graphEmpty.hidden = nodes.length > 0;
        graphCanvas.dataset.empty = String(!nodes.length);

        for (const edge of edges) {
            if (!positions.has(edge.sourceItemId) || !positions.has(edge.targetItemId)) continue;
            const line = document.createElementNS(namespace, "path");
            line.classList.add("materials-ui-graph-edge", `is-${edge.source}`);
            if (edge.directed) line.setAttribute("marker-end", "url(#materials-ui-graph-arrow)");
            const titleNode = document.createElementNS(namespace, "title");
            titleNode.textContent = [
                edge.label || edge.relationType, titleLookup.get(edge.sourceItemId),
                titleLookup.get(edge.targetItemId), edge.reason
            ].filter(Boolean).join(" · ");
            line.append(titleNode);
            graphSvg.append(line);

            let hit;
            let label;
            if (edge.source === "saved") {
                hit = document.createElementNS(namespace, "path");
                hit.classList.add("materials-ui-graph-edge-hit");
                hit.dataset.relationHit = edge.id;
                hit.setAttribute("aria-hidden", "true");
                graphSvg.append(hit);
            }
            if (edge.source !== "local" && edge.label) {
                label = document.createElementNS(namespace, "text");
                label.classList.add("materials-ui-graph-edge-label", `is-${edge.source}`);
                label.textContent = edge.label;
                if (hit) {
                    label.classList.add("is-editable");
                    label.dataset.relationHit = edge.id;
                    label.setAttribute("tabindex", "0");
                    label.setAttribute("role", "button");
                    label.setAttribute("aria-label", `编辑关系标签：${titleNode.textContent}`);
                    const editLabel = () => graphLabelDialog.open("关系显示标签", edge.label, (value) => {
                        if (value !== edge.label) void performGraphMutation("materials.relation.update",
                            { id: edge.id, label: value }, "已更新关系显示标签");
                    });
                    label.addEventListener("dblclick", editLabel);
                    label.addEventListener("keydown", (event) => {
                        if (event.key === "Enter") editLabel();
                    });
                }
                graphSvg.append(label);
            }
            const view = { edge, line, hit, label };
            graphEdgeViews.push(view);
            positionGraphEdge(view);
        }

        nodes.forEach((item) => {
            const position = positions.get(item.id);
            const group = document.createElementNS(namespace, "g");
            group.classList.add("materials-ui-graph-node");
            group.dataset.nodeId = item.id;
            group.dataset.selected = String(item.id === state.selectedId);
            group.dataset.connecting = String(item.id === state.connectionSourceId);
            group.setAttribute("transform", `translate(${position.x} ${position.y})`);
            const card = document.createElementNS(namespace, "rect");
            card.setAttribute("tabindex", "0");
            card.setAttribute("role", "button");
            card.setAttribute("aria-label", graphNodeTitle(item));
            card.setAttribute("x", -GRAPH_ICON_HALF_SIZE);
            card.setAttribute("y", -GRAPH_ICON_HALF_SIZE);
            card.setAttribute("width", GRAPH_ICON_HALF_SIZE * 2);
            card.setAttribute("height", GRAPH_ICON_HALF_SIZE * 2);
            card.setAttribute("rx", "10");
            card.classList.add("materials-ui-graph-node-icon-box");
            group.dataset.match = String(graphMatches.some((match) => match.id === item.id));
            const file = document.createElementNS(namespace, "path");
            file.setAttribute("d", "M-10 -12H3L10 -5V12H-10Z M3 -12V-5H10");
            file.classList.add("materials-ui-graph-file-icon");
            const label = document.createElementNS(namespace, "text");
            label.setAttribute("y", String(-GRAPH_ICON_HALF_SIZE - 9));
            label.classList.add("materials-ui-graph-node-label");
            const title = graphNodeTitle(item);
            const characters = Array.from(title);
            label.textContent = characters.length > 18 ? characters.slice(0, 18).join("") + "…" : title;
            const port = document.createElementNS(namespace, "circle");
            port.setAttribute("cy", GRAPH_ICON_HALF_SIZE + 12);
            port.setAttribute("r", "7");
            port.classList.add("materials-ui-graph-port");
            port.setAttribute("tabindex", "0");
            port.setAttribute("role", "button");
            port.setAttribute("aria-label", `逐级查看关联：${title}`);
            const trace = () => advanceGraphTrace(item, port);
            port.addEventListener("click", trace);
            port.addEventListener("keydown", (event) => {
                if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    trace();
                }
            });
            const editName = () => graphLabelDialog.open(
                "关系图显示名", nodePreferences.get(item.id)?.alias || title, (value) => {
                    rememberGraphNode(item.id, { alias: value });
                    renderView();
                });
            label.setAttribute("tabindex", "0");
            label.setAttribute("role", "button");
            label.setAttribute("aria-label", `编辑显示名：${title}`);
            label.addEventListener("dblclick", editName);
            label.addEventListener("keydown", (event) => {
                if (event.key === "Enter") editName();
            });
            group.append(card, file, label, port);
            const activate = () => {
                if (state.connectionSourceId
                        && state.connectionSourceId !== item.id) {
                    createGraphRelation(state.connectionSourceId, item.id);
                    return;
                }
                if (connectMode) {
                    connectMode = false;
                    state.selectedId = item.id;
                    state.connectionSourceId = item.id;
                    renderView();
                    return;
                }
                const animate = !detailOpen || state.selectedId !== item.id;
                state.selectedId = item.id;
                detailOpen = true;
                state.connectionSourceId = "";
                for (const node of graphSvg.querySelectorAll("[data-node-id]")) {
                    node.dataset.selected = String(node.dataset.nodeId === item.id);
                    node.dataset.connecting = "false";
                }
                detailPanel.hidden = false;
                if (animate) detailPanel.classList.remove("is-graph-opening");
                renderDetail(item);
                updateGraphCamera(animate);
                if (animate) detailPanel.classList.add("is-graph-opening");
            };
            card.addEventListener("click", activate);
            card.addEventListener("dblclick", () => {
                if (!connectMode && !state.connectionSourceId && !relationDialog.dialog.open) {
                    void openMaterial(item);
                }
            });
            card.addEventListener("keydown", (event) => {
                if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    activate();
                }
            });
            graphSvg.append(group);
        });
        graphSvg.append(traceGlow);
        if (graphTrace && !positions.has(graphTrace.id)) clearGraphTrace();
        if (graphTrace) {
            const { crossings, maximum } = graphTraceDetails(graphTrace.id);
            graphTrace.crossings = crossings;
            graphTrace.level = Math.min(graphTrace.level, maximum);
            graphTrace.port = graphSvg.querySelector(
                `[data-node-id="${CSS.escape(graphTrace.id)}"] .materials-ui-graph-port`);
        }
        paintGraphTrace();
        updateMinimap(edges);
        if (pendingSearch) {
            pendingSearch = false;
            if (state.keyword.trim()) {
                searchCamera ??= { ...camera };
                const position = positions.get(graphMatches[searchIndex]?.id);
                if (position) {
                    Object.assign(camera, position);
                    fitGraph = false;
                }
            } else if (searchCamera) {
                camera = searchCamera;
                searchCamera = null;
                fitGraph = false;
            }
        }
    }

    async function analyzeCategoryRelations() {
        const categoryKey = graphCategoryKey();
        const analysisCategory = state.category === "ALL" ? null : state.category;
        const nodes = sortedFilteredItems({ keyword: "" }).slice(0, MAX_RELATION_NODES);
        if (nodes.length < 2) {
            context.toast?.("当前分类至少需要两份资料", "info");
            return;
        }
        const scope = categoryKey === "ALL" ? "全部资料" : `“${analysisCategory}”分类`;
        const confirmed = await confirmDialog.ask(
            "AI 分析资料关系",
            `确认分析${scope}中的 ${nodes.length} 份资料？分析会使用标题、分类、标签和受控摘要，不发送原始文件或绝对路径；结果仅在本次会话显示。`,
            "开始分析"
        );
        if (!confirmed) {
            return;
        }
        state.aiRelationRuns.set(categoryKey, { status: "loading", error: "" });
        renderView();
        try {
            const result = await context.analyzeModuleRelations({
                category: analysisCategory,
                confirmed: true,
                itemIds: nodes.map((item) => item.id)
            });
            const edges = Array.isArray(result?.edges) ? result.edges : [];
            state.aiRelations.set(categoryKey, edges);
            const skipped = Array.isArray(result?.skipped) ? result.skipped.length : 0;
            state.aiRelationRuns.set(categoryKey, {
                status: "ready",
                error: edges.length
                    ? `AI 返回 ${edges.length} 条候选关系${skipped ? `，跳过 ${skipped} 份资料` : ""}。`
                    : `AI 未找到可靠关系${skipped ? `，跳过 ${skipped} 份资料` : ""}。`
            });
            context.toast?.("AI 关系分析完成", "success");
        } catch (error) {
            state.aiRelationRuns.set(categoryKey, {
                status: "error",
                error: error?.message || "AI 关系分析失败"
            });
            showError(error);
        } finally {
            if (workspace.isConnected) {
                renderView();
            }
        }
    }

    function clearAiRelations() {
        state.aiRelations.clear();
        state.aiRelationRuns.clear();
        renderView();
    }

    function renderFormatOptions() {
        const source = state.view === "trash" ? state.trashItems : state.activeItems;
        const formats = [...new Set(source.map((item) => String(item.format ?? "").toUpperCase()))]
            .filter(Boolean)
            .sort();
        const options = [["ALL", "全部格式"], ...formats.map((format) => [format, format])];
        const signature = options.map(([value]) => value).join("|");
        if (formatSelect.dataset.signature === signature) {
            return;
        }
        formatSelect.dataset.signature = signature;
        formatSelect.replaceChildren(...options.map(([value, label]) => {
            const option = make("option", "", label);
            option.value = value;
            return option;
        }));
        if (!options.some(([value]) => value === state.format)) {
            state.format = "ALL";
        }
        formatSelect.value = state.format;
    }

    function renderCategories() {
        const source = state.view === "trash" ? state.trashItems : state.activeItems;
        const counts = new Map();
        source.forEach((item) => {
            const category = String(item.category ?? "").trim();
            if (category) {
                counts.set(category, (counts.get(category) || 0) + 1);
            }
        });
        const categories = [...counts.entries()].sort(([left], [right]) =>
            left.localeCompare(right, "zh-CN")
        );
        const nodes = [categoryButton("ALL", "全部资料", source.length)];
        categories.forEach(([category, count]) => {
            nodes.push(categoryButton(category, category, count));
        });
        if (state.view === "relations") {
            const current = sortedFilteredItems({ keyword: "" }).slice(0, MAX_RELATION_NODES);
            const files = make("div", "materials-ui-category-files");
            for (const item of current) {
                const button = make("button", "materials-ui-category-file");
                button.type = "button";
                button.append(iconNode(context, "file", 14), make("span", "", item.title || item.fileName));
                button.addEventListener("click", () => {
                    const position = graphPositions.get(item.id);
                    if (!position) return;
                    Object.assign(camera, position);
                    fitGraph = false;
                    state.selectedId = item.id;
                    detailOpen = true;
                    renderView();
                });
                files.append(button);
            }
            const currentIndex = state.category === "ALL" ? 0
                : categories.findIndex(([category]) => category === state.category) + 1;
            nodes.splice(currentIndex + 1, 0, files);
            const uncategorized = source.filter((item) => !String(item.category ?? "").trim()).length;
            const uncategorizedButton = categoryButton("", "未分类", uncategorized);
            nodes.push(uncategorizedButton);
            if (state.category === "") {
                nodes.splice(nodes.indexOf(files), 1);
                nodes.push(files);
            }
        }
        categoryRail.replaceChildren(
            make("h2", "materials-ui-category-title", "分类"),
            ...nodes
        );
    }

    function categoryButton(value, label, count) {
        const button = make("button", "materials-ui-category");
        button.type = "button";
        button.setAttribute("aria-pressed", String(state.category === value));
        button.append(
            make("span", "", label),
            make("span", "materials-ui-category-count", String(count))
        );
        button.addEventListener("click", () => {
            state.category = value;
            clearGraphTrace();
            detailOpen = false;
            fitGraph = true;
            searchCamera = null;
            searchIndex = 0;
            pendingSearch = Boolean(state.keyword.trim());
            state.selectedId = "";
            state.connectionSourceId = "";
            resetBatchSelection();
            closeMoreMenu();
            ensureSelection();
            renderView();
        });
        return button;
    }

    function toggleBatchMode() {
        if (state.view !== "active") {
            return;
        }
        state.selectionMode = !state.selectionMode;
        if (!state.selectionMode) {
            state.selectedIds.clear();
        }
        closeMoreMenu();
        renderView();
    }

    function resetBatchSelection() {
        state.selectionMode = false;
        state.selectedIds.clear();
    }

    function toggleMaterialSelection(item) {
        if (state.selectedIds.has(item.id)) {
            state.selectedIds.delete(item.id);
        } else {
            state.selectedIds.add(item.id);
        }
        renderView();
    }

    function toggleSelectAllVisible() {
        const visible = sortedFilteredItems();
        const allSelected = visible.length > 0
            && visible.every((item) => state.selectedIds.has(item.id));
        if (allSelected) {
            visible.forEach((item) => state.selectedIds.delete(item.id));
        } else {
            visible.forEach((item) => state.selectedIds.add(item.id));
        }
        renderView();
    }

    async function trashSelectedItems() {
        const items = state.activeItems.filter((item) => state.selectedIds.has(item.id));
        if (!items.length) {
            context.toast?.("请先勾选要移入回收站的资料", "info");
            return;
        }
        const confirmed = await confirmDialog.ask(
            "批量移入回收站",
            `确认将选中的 ${items.length} 份资料移入项目回收站？删除后可从回收站恢复。`,
            `移入回收站（${items.length}）`
        );
        if (!confirmed) {
            return;
        }

        const failures = [];
        let completed = 0;
        for (const item of items) {
            try {
                await context.executeAction("materials.trash", { id: item.id }, true);
                completed += 1;
            } catch (error) {
                failures.push(`${item.title || item.fileName || item.id}：${error?.message || "删除失败"}`);
            }
        }
        resetBatchSelection();
        if (completed) {
            context.toast?.(`已将 ${completed} 份资料移入回收站`, "success");
        }
        if (failures.length) {
            context.toast?.(`${failures.length} 份资料处理失败`, "error");
        }
        await refreshData();
    }

    function materialRow(item) {
        const row = make("div", "materials-ui-row");
        const checked = state.selectedIds.has(item.id);
        row.dataset.selected = String(
            state.selectionMode ? checked : item.id === state.selectedId
        );
        row.dataset.selectionMode = String(state.selectionMode);

        const select = make("button", "materials-ui-row-main");
        select.type = "button";
        select.setAttribute(
            "aria-pressed",
            String(state.selectionMode ? checked : item.id === state.selectedId)
        );
        if (state.selectionMode) {
            select.setAttribute(
                "aria-label",
                `${checked ? "取消选择" : "选择"} ${item.title || item.fileName || "资料"}`
            );
        }

        const copy = make("span", "materials-ui-row-copy");
        const rowSummary = summaryLine(item);
        copy.append(
            make("strong", "", item.title || item.fileName || "未命名资料"),
            make(
                "small",
                "",
                [
                    item.category || "未分类",
                    item.format || "未知格式",
                    formatBytes(item.sizeBytes)
                ].join(" · ")
            ),
            rowSummary
        );
        if (state.selectionMode) {
            const indicator = make("span", "materials-ui-row-check");
            indicator.dataset.checked = String(checked);
            indicator.innerHTML = context.icon(checked ? "check" : "check-plain", 14);
            select.append(indicator);
        }
        select.append(
            materialThumbnail(item),
            copy,
            make("span", "materials-ui-row-date", context.formatDate?.(item.updatedAt) || "")
        );
        row.addEventListener("click", (event) => {
            if (event.target.closest(".materials-ui-row-actions")) return;
            if (state.selectionMode) {
                toggleMaterialSelection(item);
                return;
            }
            closeMoreMenu();
            if (state.selectedId === item.id) return;

            // Keep both click targets mounted so the browser can deliver dblclick.
            const previous = list.querySelector('.materials-ui-row[data-selected="true"]');
            if (previous) {
                previous.dataset.selected = "false";
                previous.querySelector(".materials-ui-row-main").setAttribute("aria-pressed", "false");
            }
            state.selectedId = item.id;
            row.dataset.selected = "true";
            select.setAttribute("aria-pressed", "true");
            renderDetail(item);
        });
        row.addEventListener("dblclick", (event) => {
            if (state.view !== "active" || state.selectionMode
                || event.target.closest(".materials-ui-row-actions")) return;
            event.preventDefault();
            void openMaterial(item);
        });
        row.append(select);

        if (state.view === "active" && !state.selectionMode) {
            const actions = make("div", "materials-ui-row-actions");
            const openButton = make("button", "materials-ui-row-open");
            openButton.type = "button";
            openButton.append(iconNode(context, "arrow", 14), make("span", "", "打开"));
            openButton.addEventListener("click", (event) => {
                if (event.detail <= 1) void openMaterial(item);
            });

            const moreButton = make("button", "materials-ui-row-more");
            moreButton.type = "button";
            moreButton.textContent = "⋯";
            moreButton.setAttribute("aria-label", "更多资料操作");
            moreButton.setAttribute("aria-haspopup", "menu");
            moreButton.addEventListener("click", (event) => {
                event.stopPropagation();
                openMaterialMoreMenu(item, moreButton);
            });
            actions.append(openButton, moreButton);
            row.append(actions);
        }
        return row;
    }

    async function openMaterial(item, { chooseApplication = false } = {}) {
        closeMoreMenu();
        try {
            await context.executeAction(
                chooseApplication ? "materials.openWith" : "materials.open",
                { id: item.id },
                true
            );
            context.toast?.(
                chooseApplication ? "已打开应用选择器" : "已请求默认应用打开资料",
                "success"
            );
        } catch (error) {
            showError(error);
        }
    }

    function openMaterialMoreMenu(item, anchor) {
        closeMoreMenu();
        moreMenuAnchor = anchor;

        const choose = make("button", "materials-ui-row-menu-item", "选择打开方式…");
        choose.type = "button";
        choose.setAttribute("role", "menuitem");
        choose.prepend(iconNode(context, "arrow", 15));
        choose.addEventListener("click", () => {
            void openMaterial(item, { chooseApplication: true });
        });

        const edit = make("button", "materials-ui-row-menu-item", "编辑资料信息");
        edit.type = "button";
        edit.setAttribute("role", "menuitem");
        edit.prepend(iconNode(context, "file", 15));
        edit.addEventListener("click", () => {
            closeMoreMenu();
            editDialog.open(item);
        });

        const trash = make("button", "materials-ui-row-menu-item is-danger", "移入回收站");
        trash.type = "button";
        trash.setAttribute("role", "menuitem");
        trash.prepend(iconNode(context, "trash", 15));
        trash.addEventListener("click", () => {
            closeMoreMenu();
            void moveToTrash(item);
        });

        moreMenu.replaceChildren(choose, edit, trash);
        moreMenu.hidden = false;
        positionMoreMenu(anchor);
        anchor.setAttribute("aria-expanded", "true");
    }

    function positionMoreMenu(anchor) {
        const rect = anchor.getBoundingClientRect();
        const menuRect = moreMenu.getBoundingClientRect();
        const margin = 8;
        const maxLeft = window.innerWidth - menuRect.width - margin;
        let left = Math.max(margin, Math.min(rect.right - menuRect.width, maxLeft));
        let top = rect.bottom + 6;
        if (top + menuRect.height > window.innerHeight - margin) {
            top = Math.max(margin, rect.top - menuRect.height - 6);
        }
        moreMenu.style.left = `${left}px`;
        moreMenu.style.top = `${top}px`;
    }

    function dismissMoreMenu(event) {
        if (moreMenu.hidden) {
            return;
        }
        if (event.target instanceof Element
                && (event.target.closest(".materials-ui-row-menu")
                    || event.target.closest(".materials-ui-row-more"))) {
            return;
        }
        closeMoreMenu();
    }

    function closeMoreMenu() {
        if (!moreMenu.hidden) {
            moreMenu.hidden = true;
            moreMenu.replaceChildren();
        }
        moreMenuAnchor?.setAttribute("aria-expanded", "false");
        moreMenuAnchor = null;
    }

    function materialThumbnail(item) {
        const format = String(item.format ?? "").toLowerCase();
        const thumbnail = make("span", "materials-ui-thumbnail");
        thumbnail.dataset.format = materialFormatGroup(format);
        thumbnail.setAttribute("aria-hidden", "true");
        const url = state.view !== "trash"
            ? context.moduleDataUrl?.(item.storagePath)
            : "";
        if (url && IMAGE_FORMATS.has(format)) {
            const image = make("img", "materials-ui-thumbnail-image");
            image.src = url;
            image.alt = "";
            image.loading = "lazy";
            image.addEventListener("error", () => {
                image.remove();
                paintFormatTile(thumbnail, format);
            }, { once: true });
            thumbnail.append(image);
            return thumbnail;
        }
        paintFormatTile(thumbnail, format);
        return thumbnail;
    }

    function paintFormatTile(thumbnail, format) {
        const group = materialFormatGroup(format);
        const iconName = group === "video" ? "play" : "file";
        const label = format === "jpeg" ? "JPG" : String(format || "FILE").toUpperCase();
        thumbnail.replaceChildren(
            iconNode(context, iconName, 16),
            make("span", "materials-ui-thumbnail-label", label)
        );
    }

    function summaryLine(item) {
        const current = state.summaries.get(item.id);
        if (state.view !== "active") {
            return make("small", "materials-ui-row-summary is-muted", "回收站资料不生成摘要");
        }
        if (!materialSummarySupported(item.format)) {
            return make("small", "materials-ui-row-summary is-muted", "该格式暂不支持摘要");
        }
        if (current?.status === "loading") {
            return make("small", "materials-ui-row-summary is-loading", "正在生成摘要…");
        }
        if (current?.status === "ready" && current.text) {
            return make("small", "materials-ui-row-summary", current.text);
        }
        if (current?.status === "error") {
            return make(
                "small",
                "materials-ui-row-summary is-error",
                current.message || "摘要生成失败"
            );
        }
        return make("small", "materials-ui-row-summary is-muted", "暂无摘要");
    }

    function renderDetail(item) {
        if (!item) {
            detailPanel.replaceChildren(
                iconNode(context, "file", 28),
                make("h2", "", "选择一份资料"),
                make("p", "materials-ui-muted", "查看资料详情与可用操作。")
            );
            return;
        }
        const headerNode = make("header", "materials-ui-detail-header");
        const formatChip = make("span", "materials-ui-format", item.format || "FILE");
        const actions = make("div", "materials-ui-detail-actions");
        if (state.view === "relations") {
            const connect = iconTextButton(
                context,
                "route",
                state.connectionSourceId === item.id ? "选择另一节点" : "开始连线",
                "materials-ui-secondary"
            );
            connect.disabled = state.activeItems.length < 2;
            connect.addEventListener("click", () => {
                state.connectionSourceId = state.connectionSourceId === item.id
                    ? ""
                    : item.id;
                state.selectedId = item.id;
                renderView();
            });
            actions.append(connect);
        } else if (state.view === "active") {
            const supported = materialSummarySupported(item.format);
            const summaryState = state.summaries.get(item.id);
            const summaryLoading = summaryState?.status === "loading";
            const summaryButton = iconTextButton(
                context,
                "spark",
                summaryLoading
                    ? "摘要生成中"
                    : supported
                        ? summaryState?.status === "ready" ? "重新生成摘要" : "生成摘要"
                        : "摘要不支持",
                "materials-ui-secondary materials-ui-summary-action"
            );
            summaryButton.disabled = summaryLoading || !supported;
            summaryButton.addEventListener("click", () => {
                void generateSummary(item, { manual: true });
            });
            const edit = iconButton(context, "file", "编辑资料信息");
            edit.addEventListener("click", () => editDialog.open(item));
            const exportButton = iconTextButton(context, "file", "导出原件", "materials-ui-secondary");
            exportButton.addEventListener("click", () => void exportOriginal(item).catch(showError));
            actions.append(summaryButton, exportButton, edit);
        } else {
            const restore = iconTextButton(context, "undo", "恢复资料", "materials-ui-secondary");
            restore.addEventListener("click", () => void restoreItem(item));
            actions.append(restore);
        }
        headerNode.append(formatChip, actions);

        const titleNode = make("h2", "materials-ui-detail-title", item.title || "未命名资料");
        const fileMeta = make(
            "p",
            "materials-ui-detail-file",
            `${item.fileName || "未记录文件名"} · ${formatBytes(item.sizeBytes)}`
        );
        const tags = make("div", "materials-ui-tags");
        const tagValues = Array.isArray(item.tags) ? item.tags : [];
        if (tagValues.length) {
            tagValues.forEach((tag) => tags.append(make("span", "materials-ui-tag", tag)));
        } else {
            tags.append(make("span", "materials-ui-tag is-muted", "无标签"));
        }

        const metadata = make("dl", "materials-ui-metadata");
        metadata.append(
            metaRow("分类", item.category || "未分类"),
            metaRow("导入时间", context.formatDate?.(item.createdAt) || item.createdAt || "未知"),
            metaRow("最近更新", context.formatDate?.(item.updatedAt) || item.updatedAt || "未知")
        );
        if (state.view === "trash") {
            metadata.append(
                metaRow("删除时间", context.formatDate?.(item.deletedAt) || item.deletedAt || "未知")
            );
        }

        const description = make(
            "p",
            "materials-ui-description",
            item.description || "暂无资料说明。"
        );
        detailPanel.replaceChildren(
            headerNode,
            titleNode,
            fileMeta,
            tags,
            metadata,
            description,
            renderDetailSummary(item),
            state.view === "relations"
                ? renderRelationInspector(item)
                : make("span"),
            renderPreview(item)
        );
    }

    function renderRelationInspector(item) {
        const panel = make("section", "materials-ui-relation-inspector");
        const heading = make("h3", "materials-ui-detail-summary-title");
        heading.append(iconNode(context, "route", 16), make("span", "", "资料关系"));
        const nodes = state.activeItems.filter((entry) => graphPositions.has(entry.id));
        const nodeIds = new Set(graphPositions.keys());
        const titleById = new Map(nodes.map((entry) => [
            entry.id,
            entry.title || entry.fileName || entry.id
        ]));
        const saved = state.relations.filter((relation) =>
            relation?.status === "ACTIVE"
            && nodeIds.has(relation.sourceItemId)
            && nodeIds.has(relation.targetItemId)
            && (relation.sourceItemId === item.id || relation.targetItemId === item.id)
        );
        const ai = activeAiRelations(nodes).filter((relation) =>
            relation.sourceItemId === item.id || relation.targetItemId === item.id
        );
        const rows = [];
        saved.forEach((relation) => {
            const peerId = relation.sourceItemId === item.id
                ? relation.targetItemId
                : relation.sourceItemId;
            const row = make("div", "materials-ui-relation-row");
            const copy = make("div", "materials-ui-relation-copy");
            copy.append(
                make("strong", "", relation.label || relation.relationType),
                make("span", "", titleById.get(peerId) || peerId),
                relation.note ? make("small", "", relation.note) : make("span")
            );
            const actions = make("div", "materials-ui-relation-actions");
            const edit = iconButton(context, "file", "编辑关系");
            edit.addEventListener("click", () => relationDialog.openEdit(relation, nodes));
            const remove = iconButton(context, "trash", "删除关系");
            remove.addEventListener("click", () => void archiveRelation(relation));
            actions.append(edit, remove);
            row.append(copy, actions);
            rows.push(row);
        });
        ai.forEach((relation) => {
            const peerId = relation.sourceItemId === item.id
                ? relation.targetItemId
                : relation.sourceItemId;
            const row = make("div", "materials-ui-relation-row is-ai");
            const copy = make("div", "materials-ui-relation-copy");
            copy.append(
                make("strong", "", `AI · ${relation.label || relation.relationType}`),
                make("span", "", titleById.get(peerId) || peerId),
                make(
                    "small",
                    "",
                    `${Math.round(Number(relation.confidence || 0) * 100)}% · ${relation.reason || "AI 推测"}`
                )
            );
            const save = make("button", "materials-ui-edge-save", "采纳");
            save.type = "button";
            save.addEventListener("click", () => {
                relationDialog.openCreate(
                    relation.sourceItemId,
                    relation.targetItemId,
                    nodes,
                    {
                        relationType: relation.relationType,
                        note: relation.reason || ""
                    }
                );
            });
            row.append(copy, save);
            rows.push(row);
        });
        if (!rows.length) {
            rows.push(make("p", "materials-ui-muted", "尚未保存关系。"));
        }
        panel.append(heading, ...rows);
        return panel;
    }

    async function archiveRelation(relation) {
        const confirmed = await confirmDialog.ask(
            "删除资料关系",
            `确认归档“${relation.label || relation.relationType}”关系？关系记录可恢复，不会删除任何资料文件。`,
            "归档关系"
        );
        if (!confirmed) {
            return;
        }
        await runAction("materials.relation.archive", { id: relation.id }, "资料关系已归档");
    }

    function renderDetailSummary(item) {
        if (state.view !== "active") {
            const hiddenSummary = make("span");
            hiddenSummary.hidden = true;
            return hiddenSummary;
        }
        const panel = make("section", "materials-ui-detail-summary");
        const heading = make("h3", "materials-ui-detail-summary-title");
        heading.append(iconNode(context, "spark", 16), make("span", "", "AI 摘要"));
        const current = state.summaries.get(item.id);
        let message = "尚未生成摘要";
        let stateName = "empty";
        if (!materialSummarySupported(item.format)) {
            message = "该文件格式暂不支持摘要";
            stateName = "muted";
        } else if (current?.status === "loading") {
            message = "正在生成摘要…";
            stateName = "loading";
        } else if (current?.status === "ready" && current.text) {
            message = current.text;
            stateName = "ready";
        } else if (current?.status === "error") {
            message = current.message || "摘要生成失败";
            stateName = "error";
        }
        panel.dataset.state = stateName;
        panel.append(heading, make("p", "materials-ui-detail-summary-copy", message));
        return panel;
    }

    function metaRow(label, value) {
        const wrapper = make("div");
        wrapper.append(make("dt", "", label), make("dd", "", String(value ?? "")));
        return wrapper;
    }

    function renderPreview(item) {
        const preview = make("section", "materials-ui-preview");
        const format = String(item.format ?? "").toLowerCase();
        const url = context.moduleDataUrl?.(item.storagePath);
        if (state.view !== "trash" && url && IMAGE_FORMATS.has(format)) {
            const image = make("img", "materials-ui-preview-image");
            image.src = url;
            image.alt = item.title || item.fileName || "资料图片";
            image.loading = "lazy";
            preview.append(image);
            return preview;
        }
        if (state.view !== "trash" && url && VIDEO_FORMATS.has(format)) {
            const video = make("video", "materials-ui-preview-video");
            video.src = url;
            video.controls = true;
            video.preload = "metadata";
            preview.append(video);
            return preview;
        }
        if (state.view !== "trash" && url && format === "pdf") {
            const frame = make("iframe", "materials-ui-preview-pdf");
            frame.src = url;
            frame.title = `${item.title || "资料"} PDF 预览`;
            preview.append(frame);
            return preview;
        }
        preview.append(
            iconNode(context, "file", 24),
            make("p", "materials-ui-muted", `${item.format || "该格式"} 暂无内嵌预览`)
        );
        return preview;
    }

    async function moveToTrash(item) {
        const confirmed = await confirmDialog.ask(
            "移入回收站",
            `确认将“${item.title || item.fileName}”移入项目回收站？`,
            "移入回收站"
        );
        if (!confirmed) {
            return;
        }
        await runAction("materials.trash", { id: item.id }, "资料已移入回收站");
    }

    async function restoreItem(item) {
        await runAction("materials.restore", { id: item.id }, "资料已恢复");
    }

    async function runAction(actionId, argumentsValue, successText) {
        try {
            const result = await context.executeAction(actionId, argumentsValue, true);
            if (result?.status && result.status !== "COMPLETED") {
                const failure = result.steps?.find((step) => step.status === "FAILED");
                const event = result.events?.findLast((entry) => entry.status === "FAILED");
                throw new Error(failure?.message || event?.message || result.message || "资料操作未完成");
            }
            context.toast?.(successText, "success");
            await refreshData();
        } catch (error) {
            showError(error);
        }
    }

    async function setAutoSummarize(enabled) {
        const previous = state.autoSummarizeAll;
        state.autoSummarizeAll = enabled;
        autoSummaryInput.checked = enabled;
        renderView();
        try {
            if (typeof context.saveSettings === "function") {
                const saved = await context.saveSettings({
                    ...context.settings,
                    autoSummarizeAll: enabled
                });
                context.settings = {
                    ...context.settings,
                    ...(saved && typeof saved === "object" ? saved : {}),
                    autoSummarizeAll: enabled
                };
            }
        } catch (error) {
            state.autoSummarizeAll = previous;
            autoSummaryInput.checked = previous;
            renderView();
            showError(error);
            return;
        }
        aiConfigured = null;
        if (!enabled) {
            autoSummaryRunVersion += 1;
            return;
        }
        await maybeRunAutoSummaries({ notifyUnavailable: true });
    }

    async function maybeRunAutoSummaries({ notifyUnavailable = false } = {}) {
        if (!state.autoSummarizeAll || autoSummaryRunning || !workspace.isConnected) {
            return;
        }
        if (state.activeItems.length === 0) {
            return;
        }
        const runVersion = ++autoSummaryRunVersion;
        autoSummaryRunning = true;
        const canRun = () => runVersion === autoSummaryRunVersion
            && state.autoSummarizeAll
            && workspace.isConnected;
        try {
            if (aiConfigured === null && typeof context.isAiConfigured === "function") {
                try {
                    aiConfigured = (await context.isAiConfigured()) === true;
                } catch {
                    aiConfigured = null;
                }
            }
            if (aiConfigured === false) {
                if (canRun() && notifyUnavailable) {
                    context.toast?.("请先在设置中配置 AI API；开启状态会保留", "error");
                }
                return;
            }
            await runMaterialAutoSummaryQueue(
                materialAutoSummaryCandidates(state.activeItems, state.summaries),
                {
                    selectedId: () => state.selectedId,
                    canRun,
                    generate: (item) => generateSummary(item)
                }
            );
        } finally {
            autoSummaryRunning = false;
            if (canRun()) {
                renderView();
            } else if (state.autoSummarizeAll && workspace.isConnected) {
                aiConfigured = null;
                void maybeRunAutoSummaries();
            }
        }
    }

    async function generateSummary(item, { manual = false } = {}) {
        if (!materialSummarySupported(item.format)) {
            if (manual) {
                context.toast?.("该文件格式暂不支持摘要", "info");
            }
            return;
        }
        const current = state.summaries.get(item.id);
        if (current?.status === "loading") {
            return;
        }
        if (!manual && (current || !state.activeItems.some((active) => active.id === item.id))) {
            return;
        }
        if (typeof context.summarizeModuleData !== "function") {
            state.summaries.set(item.id, {
                status: "error",
                message: "当前宿主未提供资料摘要接口"
            });
            renderView();
            if (manual) {
                context.toast?.("当前宿主未提供资料摘要接口", "error");
            }
            return;
        }

        state.summaries.set(item.id, {
            status: "loading",
            text: current?.status === "ready" ? current.text : ""
        });
        renderView();
        try {
            const result = await context.summarizeModuleData(item.storagePath, {
                forceRegenerate: manual && current?.status === "ready"
            });
            const text = String(result?.summary ?? "").trim();
            if (!text) {
                throw new Error("模型没有返回可用摘要");
            }
            state.summaries.set(item.id, { status: "ready", text });
        } catch (error) {
            const message = String(error?.message || "摘要生成失败").trim();
            state.summaries.set(item.id, {
                status: "error",
                message: message || "摘要生成失败"
            });
            if (manual) {
                showError(error);
            }
            const rateLimited = error?.status === 429
                || (error?.payload?.code === "AI_PROVIDER_UNAVAILABLE"
                    && message === "模型服务返回 HTTP 429。");
            if (!manual && rateLimited) {
                state.summaries.delete(item.id);
                context.toast?.("摘要请求达到限流，已暂停本轮自动生成", "error");
                return false;
            }
        } finally {
            if (workspace.isConnected) {
                renderView();
            }
        }
    }

    function handleMaterialDragEnter(event) {
        if (!materialHasFileDrag(event.dataTransfer)) {
            return;
        }
        if (materialDialogOpen()) {
            event.preventDefault();
            resetMaterialDragState();
            return;
        }
        if (
            state.view !== "active"
            || uploadInProgress) {
            return;
        }
        event.preventDefault();
        materialDragDepth += 1;
        dropOverlay.hidden = false;
    }

    function handleMaterialDragOver(event) {
        if (!materialHasFileDrag(event.dataTransfer)) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        if (materialDialogOpen()) {
            if (event.dataTransfer) {
                event.dataTransfer.dropEffect = "none";
            }
            resetMaterialDragState();
            return;
        }
        const canUpload = state.view === "active" && !uploadInProgress;
        if (event.dataTransfer) {
            event.dataTransfer.dropEffect = canUpload ? "copy" : "none";
        }
        if (canUpload) {
            dropOverlay.hidden = false;
        }
    }

    function handleMaterialDragLeave(event) {
        if (!materialHasFileDrag(event.dataTransfer)) {
            return;
        }
        event.preventDefault();
        materialDragDepth = Math.max(0, materialDragDepth - 1);
        if (materialDragDepth === 0) {
            dropOverlay.hidden = true;
        }
    }

    function handleMaterialDrop(event) {
        if (!materialHasFileDrag(event.dataTransfer)) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
        resetMaterialDragState();

        if (materialDialogOpen()) {
            return;
        }
        if (state.view !== "active") {
            context.toast?.("请先切换到资料库再拖入文件", "info");
            return;
        }
        if (uploadInProgress) {
            context.toast?.("已有资料正在上传，请等待或取消当前上传", "info");
            return;
        }
        const files = Array.from(event.dataTransfer?.files ?? []);
        if (!files.length) {
            context.toast?.("没有读取到可上传的文件", "error");
            return;
        }
        void startImmediateUploads(files);
    }

    function resetMaterialDragState() {
        materialDragDepth = 0;
        dropOverlay.hidden = true;
    }

    function materialDialogOpen() {
        return materialDialogBlocksDrop(root);
    }

    async function startImmediateUploads(files) {
        const accepted = [];
        const rejected = [];
        files.forEach((file) => {
            const issue = materialUploadIssue(file);
            if (issue) {
                rejected.push({ file, issue });
            } else {
                accepted.push(file);
            }
        });
        const skipped = rejected.length
            ? `已跳过 ${rejected.length} 个文件；${rejected[0].file.name}：${rejected[0].issue}`
            : "";
        if (!accepted.length) {
            if (skipped) context.toast?.(skipped, "error");
            return;
        }
        if (typeof context.stageModuleUpload !== "function"
            || typeof context.cleanupModuleUpload !== "function"
            || typeof context.executeAction !== "function") {
            context.toast?.("当前宿主未提供资料上传接口", "error");
            return;
        }

        uploadInProgress = true;
        uploadCancelRequested = false;
        uploadController = null;
        let completed = 0;
        const failures = [];
        let cleanupPending = false;
        showUploadAlert(
            "正在上传资料",
            `准备上传 ${accepted.length} 个文件${skipped ? `，跳过 ${rejected.length} 个` : ""}`
        );

        for (let index = 0; index < accepted.length; index += 1) {
            if (uploadCancelRequested) {
                break;
            }
            const file = accepted[index];
            const extension = materialFileExtension(file.name);
            const uploadPath = `uploads/${createUploadId()}.${extension}`;
            const uploadFile = normalizeFileType(file, extension);
            const importArguments = {
                uploadPath,
                fileName: file.name,
                title: materialDropTitle(file.name),
                category: "",
                tags: "",
                description: "",
                contentType: uploadFile.type
            };
            uploadController = new AbortController();
            uploadAlert.cancel.hidden = false;
            uploadAlert.cancel.disabled = false;
            uploadAlert.alert.setAttribute("aria-busy", "true");
            updateUploadAlert(
                `正在上传 ${index + 1}/${accepted.length}`,
                file.name
            );
            try {
                await context.stageModuleUpload(
                    {
                        uploadPath,
                        contentType: uploadFile.type,
                        confirmed: true
                    },
                    uploadFile,
                    { signal: uploadController.signal }
                );
                uploadController = null;
                if (uploadCancelRequested) {
                    if (!(await cleanupStagedUpload(uploadPath))) {
                        cleanupPending = true;
                    }
                    break;
                }
                uploadAlert.cancel.hidden = true;
                updateUploadAlert(
                    `正在导入 ${index + 1}/${accepted.length}`,
                    file.name
                );
                try {
                    await context.executeAction(
                        "materials.import",
                        importArguments,
                        true
                    );
                    completed += 1;
                } catch (error) {
                    if (!(await cleanupStagedUpload(uploadPath))) {
                        cleanupPending = true;
                    }
                    failures.push(`${file.name}：${error?.message || "导入失败"}`);
                }
            } catch (error) {
                if (uploadCancelRequested || error?.name === "AbortError") {
                    if (!uploadCancelRequested) {
                        failures.push(`${file.name}：${error?.message || "上传意外中断"}`);
                    }
                    if (!(await cleanupStagedUpload(uploadPath))) {
                        cleanupPending = true;
                    }
                    break;
                }
                if (!(await cleanupStagedUpload(uploadPath))) {
                    cleanupPending = true;
                }
                failures.push(`${file.name}：${error?.message || "上传失败"}`);
            } finally {
                uploadController = null;
            }
        }

        const canceled = uploadCancelRequested;
        uploadInProgress = false;
        uploadCancelRequested = false;
        if (!workspace.isConnected) {
            return;
        }

        // 本批文件的结果已经确定。先反馈再刷新，避免较慢的上次刷新覆盖下一批进度。
        if (failures.length || skipped) {
            const notes = [`已导入 ${completed} 个文件`];
            if (failures.length) notes.push(`${failures.length} 个失败：${failures[0]}`);
            if (skipped) notes.push(skipped);
            const remaining = accepted.length - completed - failures.length;
            if (canceled) notes.push("已取消剩余上传");
            else if (remaining > 0) notes.push(`${remaining} 个未继续上传`);
            if (cleanupPending) notes.push("部分暂存将在过期后清理");
            finishUploadAlert(completed ? "部分资料未上传" : "资料上传失败", notes.join("；"), "error");
        } else if (canceled) {
            finishUploadAlert(
                "已取消上传请求",
                `已导入 ${completed} 个文件；` + (cleanupPending
                    ? "暂存清理将在宿主过期检查时完成"
                    : "剩余文件未继续，暂存文件已清理"),
                "cancelled"
            );
        } else {
            finishUploadAlert("资料上传完成", `已导入 ${completed} 个文件`, "success");
        }
        await refreshData();
    }

    function createUploadAlert() {
        const alert = make("section", "materials-ui-upload-alert");
        alert.hidden = true;
        alert.dataset.state = "idle";
        alert.setAttribute("aria-label", "资料上传");
        // 常驻播报区不放进 hidden 或 aria-busy 的进度卡片。文件名和逐项进度可随时查阅。
        const status = make("span", "materials-ui-upload-announcement");
        status.setAttribute("role", "status");
        status.setAttribute("aria-live", "polite");
        status.setAttribute("aria-atomic", "true");
        const failure = make("span", "materials-ui-upload-announcement");
        failure.setAttribute("role", "alert");
        failure.setAttribute("aria-atomic", "true");
        const indicator = make("span", "materials-ui-upload-indicator");
        indicator.setAttribute("aria-hidden", "true");
        const copy = make("div", "materials-ui-upload-copy");
        const title = make("strong", "materials-ui-upload-title");
        const detail = make("span", "materials-ui-upload-detail");
        copy.append(title, detail);
        const cancel = make("button", "materials-ui-upload-cancel", "取消上传");
        cancel.type = "button";
        cancel.addEventListener("click", cancelActiveUpload);
        alert.append(indicator, copy, cancel);
        return { alert, title, detail, cancel, status, failure };
    }

    function showUploadAlert(title, detail) {
        if (uploadAlertTimer !== null) {
            window.clearTimeout(uploadAlertTimer);
            uploadAlertTimer = null;
        }
        uploadAlert.alert.hidden = false;
        uploadAlert.alert.dataset.state = "uploading";
        uploadAlert.failure.textContent = "";
        uploadAlert.status.textContent = `${title}，${detail}`;
        uploadAlert.alert.setAttribute("aria-busy", "true");
        uploadAlert.title.textContent = title;
        uploadAlert.detail.textContent = detail;
        uploadAlert.cancel.hidden = false;
        uploadAlert.cancel.disabled = false;
    }

    function updateUploadAlert(title, detail) {
        uploadAlert.title.textContent = title;
        uploadAlert.detail.textContent = detail;
    }

    function cancelActiveUpload() {
        if (!uploadInProgress) {
            return;
        }
        uploadCancelRequested = true;
        uploadAlert.cancel.disabled = true;
        updateUploadAlert("正在取消上传", "正在中止当前请求，已完成文件会保留");
        uploadAlert.status.textContent = "正在取消上传，已完成文件会保留";
        uploadController?.abort();
    }

    async function cleanupStagedUpload(uploadPath) {
        try {
            await context.cleanupModuleUpload(uploadPath);
            return true;
        } catch {
            return false;
        }
    }

    function finishUploadAlert(title, detail, state) {
        uploadAlert.alert.hidden = false;
        uploadAlert.alert.dataset.state = state;
        updateUploadAlert(title, detail);
        uploadAlert.alert.setAttribute("aria-busy", "false");
        if (state === "error") uploadAlert.status.textContent = "";
        const announcement = state === "error" ? uploadAlert.failure : uploadAlert.status;
        announcement.textContent = `${title}，${detail}`;
        uploadAlert.cancel.hidden = true;
        if (uploadAlertTimer !== null) {
            window.clearTimeout(uploadAlertTimer);
        }
        uploadAlertTimer = window.setTimeout(() => {
            uploadAlertTimer = null;
            uploadAlert.alert.hidden = true;
        }, state === "error" ? 6500 : state === "success" ? 2200 : 4200);
    }

    async function localTextDialog() {
        const dialog = make("dialog", "materials-ui-dialog materials-ui-search-dialog");
        const form = make("form", "materials-ui-dialog-form");
        const scope = field("检索范围 · 当前进程、当前版本", "select");
        const keyword = field("正文关键词", "input");
        keyword.control.maxLength = 100;
        keyword.control.required = true;
        const fields = make("div", "materials-ui-search-fields");
        const controls = make("div", "materials-ui-dialog-footer");
        const message = make("p", "materials-ui-muted");
        message.setAttribute("role", "status");
        const results = make("div", "materials-ui-search-results");
        const grant = make("button", "materials-ui-secondary", "授权此范围");
        const revoke = make("button", "materials-ui-secondary", "撤销授权");
        const close = make("button", "materials-ui-secondary", "关闭");
        const find = make("button", "materials-ui-primary", "查找");
        grant.type = revoke.type = close.type = "button";
        find.type = "submit";
        fields.append(scope.field, keyword.field);
        controls.append(close, grant, revoke, find);
        form.append(make("h2", "materials-ui-dialog-title", "正文检索"),
            make("p", "materials-ui-muted", "仅在本机内存检索 PDF 文字层、UTF-8 的 TXT 或 MD。不含 OCR；不上传原文。每范围最多 256 份、单份 8 MiB，总计最多 64 MiB。授权时本地核对原件指纹，首次查找时建立索引；退出或撤权清除。"),
            fields, controls, message, results);
        dialog.append(form);
        const key = (item) => JSON.stringify([item.category, item.format]);
        const entries = new Map();
        for (const row of state.activeItems) {
            if (!row.category || !["MD", "TXT", "PDF"].includes(row.format)) continue;
            const old = entries.get(key(row));
            entries.set(key(row), { category: row.category, format: row.format, count: (old?.count || 0) + 1 });
        }
        let grants = [];
        let pending = false;
        const selected = () => entries.get(scope.control.value);
        function refresh() {
            const target = selected();
            const active = grants.find((item) => key(item) === scope.control.value);
            results.replaceChildren();
            grant.textContent = active ? "更新授权" : "授权此范围";
            grant.disabled = !target?.count;
            revoke.disabled = find.disabled = !active;
            message.textContent = active ? "已授权 " + active.count + " 份。新增或变更后须更新授权。" :
                target ? "此范围尚未授权。" : "没有可索引的已分类 PDF、TXT 或 MD 资料。";
        }
        function populate(payload) {
            const current = scope.control.value;
            grants = payload.scopes || [];
            grants.forEach((entry) => {
                if (!entries.has(key(entry))) entries.set(key(entry), { ...entry, count: 0 });
            });
            scope.control.replaceChildren();
            for (const entry of entries.values()) {
                const active = grants.some((item) => key(item) === key(entry));
                const option = make("option", "", entry.category + " / " + entry.format + " · " +
                    entry.count + " 份" + (active ? " · 已授权" : ""));
                option.value = key(entry);
                scope.control.append(option);
            }
            if (entries.has(current)) scope.control.value = current;
            refresh();
        }
        async function manage(enable) {
            const target = selected();
            if (pending || !target) return;
            const prompt = enable ? "允许本机核对原件指纹，按关键词检索当前版本？仅返回命中题名，不返回正文。" :
                "立即停止检索并清除这个范围的内存索引？";
            if (!window.confirm(target.category + " / " + target.format + " · " + target.count + " 份。 " + prompt)) return;
            pending = true;
            results.replaceChildren();
            message.textContent = enable ? "正在本机核对当前版本…" : "正在撤销授权…";
            try {
                populate(await context.localTextScopes({ category: target.category, format: target.format, enable }));
            } catch (error) {
                try { populate(await context.localTextScopes()); }
                catch { populate({ scopes: [] }); }
                message.textContent = error.message || "未能变更授权，请重新核对当前范围。";
            } finally {
                pending = false;
            }
        }
        grant.addEventListener("click", () => void manage(true));
        revoke.addEventListener("click", () => void manage(false));
        close.addEventListener("click", () => dialog.close());
        dialog.addEventListener("close", () => dialog.remove(), { once: true });
        form.addEventListener("input", refresh);
        form.addEventListener("submit", async (event) => {
            event.preventDefault();
            const target = selected();
            if (pending || !target || find.disabled) return;
            const word = keyword.control.value.trim();
            if (!word) return;
            pending = true;
            message.textContent = "正在本机检索…";
            results.replaceChildren();
            try {
                const result = await context.query("materials.fulltext", {
                    category: target.category, format: target.format, keyword: word
                });
                if (!dialog.open || selected() !== target || word !== keyword.control.value.trim()) return;
                message.textContent = fullTextNotice(result);
                if (!result.authorized) return;
                for (const item of result.items) {
                    const button = make("button", "materials-ui-search-result", item.title + " · #" + item.id.slice(-8));
                    button.type = "button";
                    button.addEventListener("click", () => {
                        if (!state.activeItems.some((row) => row.id === item.id)) {
                            message.textContent = "资料已变化，请刷新后重新查询。";
                            return;
                        }
                        dialog.close();
                        resetBatchSelection();
                        state.category = state.format = "ALL";
                        state.keyword = searchInput.value = "";
                        state.selectedId = item.id;
                        renderView();
                        list.querySelector('.materials-ui-row[data-selected="true"]')?.scrollIntoView({ block: "nearest" });
                    });
                    results.append(button);
                }
            } catch (error) {
                message.textContent = error.message || "检索未完成。";
            } finally {
                pending = false;
            }
        });
        populate(await context.localTextScopes());
        if (!workspace.isConnected) return;
        workspace.append(dialog);
        showDialog(dialog);
    }

    function createSearchDialog() {
        const pager = createMaterialSearchPager((id, args) => context.query(id, args));
        const dialog = make("dialog", "materials-ui-dialog materials-ui-search-dialog");
        dialog.setAttribute("aria-label", "精准查找资料");
        const form = make("form", "materials-ui-dialog-form");
        const fields = make("div", "materials-ui-search-fields");
        const inputs = {};
        for (const [name, label, max] of [
            ["keyword", "关键词", 255], ["title", "完整标题", 200], ["category", "分类", 80],
            ["tag", "单个标签", 40], ["format", "格式（如 PDF）", 16], ["sort", "排序", 0]
        ]) {
            const input = field(label, max ? "input" : "select");
            if (max) input.control.maxLength = max;
            else for (const option of sortSelect.options) input.control.append(option.cloneNode(true));
            fields.append(input.field);
            inputs[name] = input.control;
        }
        const controls = make("div", "materials-ui-dialog-footer");
        const button = (label, type = "button") => {
            const node = make("button", type === "submit" ? "materials-ui-primary" : "materials-ui-secondary", label);
            node.type = type;
            controls.append(node);
            return node;
        };
        const close = button("关闭");
        const previous = button("上一页");
        const next = button("下一页");
        const search = button("查询", "submit");
        const message = make("p", "materials-ui-muted");
        message.setAttribute("role", "status");
        const listbox = make("div", "materials-ui-search-results");
        form.append(make("h2", "materials-ui-dialog-title", "精准查找资料"), fields, controls, message, listbox);
        dialog.append(form);
        function clear() {
            pager.reset();
            listbox.replaceChildren();
            message.textContent = "条件已更新，请查询。";
            previous.disabled = next.disabled = true;
            search.disabled = false;
        }
        async function load(direction) {
            previous.disabled = next.disabled = search.disabled = true;
            message.textContent = "正在查询资料…";
            listbox.replaceChildren();
            try {
                const filters = Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, input.value]));
                const result = await pager.load(direction, filters);
                if (!result || !workspace.isConnected) return;
                message.textContent = result.total
                    ? "第 " + (result.offset + 1) + "–" + (result.offset + result.count) + " 项，共 " + result.total
                        + " 项" + (result.byteLimited ? " · 本页已按大小缩减" : "")
                        + (result.hasMore ? " · 还有下一页" : "") + "。选择一项查看详情。"
                    : "没有符合条件的有效资料。";
                for (const item of result.items) {
                    const row = make("button", "materials-ui-search-result");
                    row.type = "button";
                    row.append(make("strong", "", item.title),
                        make("small", "", [item.category || "未分类", item.fileName, item.format,
                            context.formatDate?.(item.updatedAt), "#" + item.id.slice(-8)].filter(Boolean).join(" · ")));
                    row.addEventListener("click", () => {
                        if (!state.activeItems.some((entry) => entry.id === item.id)) {
                            message.textContent = "资料列表已变化，请刷新后重试。";
                            return;
                        }
                        closeDialog();
                        resetBatchSelection();
                        state.category = state.format = "ALL";
                        state.keyword = searchInput.value = "";
                        state.selectedId = item.id;
                        renderView();
                        list.querySelector('.materials-ui-row[data-selected="true"]')
                            ?.scrollIntoView({ block: "nearest" });
                    });
                    listbox.append(row);
                }
                listbox.scrollTop = 0;
                previous.disabled = !result.canPrevious;
                next.disabled = !result.hasMore;
                search.disabled = false;
            } catch (error) {
                clear();
                message.textContent = error?.message || "资料查询失败，请重新查询。";
            }
        }
        dialog.addEventListener("close", clear);
        fields.addEventListener("input", clear);
        close.addEventListener("click", closeDialog);
        previous.addEventListener("click", () => void load("prev"));
        next.addEventListener("click", () => void load("next"));
        form.addEventListener("submit", (event) => {
            event.preventDefault();
            void load("first");
        });
        return { dialog, open() {
            form.reset();
            inputs.keyword.value = state.keyword;
            inputs.category.value = state.category === "ALL" ? "" : state.category;
            inputs.format.value = state.format === "ALL" ? "" : state.format;
            inputs.sort.value = state.sort;
            showDialog(dialog);
            void load("first");
        } };
    }

    function createImportDialog() {
        const dialog = make("dialog", "materials-ui-dialog");
        const form = make("form", "materials-ui-dialog-form");
        const dialogTitle = make("h2", "materials-ui-dialog-title", "导入资料");
        const fileInput = field("文件", "input").control;
        fileInput.type = "file";
        fileInput.accept = MATERIAL_ACCEPT;
        fileInput.required = true;
        const titleInput = field("标题", "input").control;
        titleInput.required = true;
        titleInput.maxLength = 200;
        const categoryInput = field("分类", "input").control;
        categoryInput.maxLength = 80;
        const tagsInput = field("标签", "input").control;
        tagsInput.placeholder = "多个标签用逗号分隔";
        tagsInput.maxLength = 1000;
        const descriptionInput = field("说明", "textarea").control;
        descriptionInput.maxLength = 2000;
        const error = make("p", "materials-ui-dialog-error");
        const footer = make("footer", "materials-ui-dialog-footer");
        const cancel = make("button", "materials-ui-secondary", "取消");
        cancel.type = "button";
        const submit = make("button", "materials-ui-primary", "导入");
        submit.type = "submit";
        footer.append(cancel, submit);
        form.append(
            dialogTitle,
            fileInput.closest("label"),
            titleInput.closest("label"),
            categoryInput.closest("label"),
            tagsInput.closest("label"),
            descriptionInput.closest("label"),
            error,
            footer
        );
        dialog.append(form);
        cancel.addEventListener("click", closeDialog);
        fileInput.addEventListener("change", () => {
            const file = fileInput.files?.[0];
            if (file && !titleInput.value.trim()) {
                titleInput.value = file.name.replace(/\.[^.]+$/, "");
            }
        });
        form.addEventListener("submit", async (event) => {
            event.preventDefault();
            error.textContent = "";
            const file = fileInput.files?.[0];
            if (!file) {
                error.textContent = "请选择资料文件。";
                return;
            }
            if (file.size > MAX_UPLOAD_BYTES) {
                error.textContent = "文件不能超过 64 MB。";
                return;
            }
            const extension = file.name.split(".").pop()?.toLowerCase() || "";
            if (!SUPPORTED_FORMATS.has(extension)) {
                error.textContent = "该文件格式暂不支持。";
                return;
            }
            submit.disabled = true;
            try {
                const uploadPath = `uploads/${createUploadId()}.${extension}`;
                const uploadFile = normalizeFileType(file, extension);
                await context.executeActionWithFile(
                    "materials.import",
                    {
                        uploadPath,
                        fileName: file.name,
                        title: titleInput.value.trim(),
                        category: categoryInput.value.trim(),
                        tags: tagsInput.value.trim(),
                        description: descriptionInput.value.trim(),
                        contentType: uploadFile.type
                    },
                    uploadFile,
                    true
                );
                closeDialog();
                context.toast?.("资料已导入", "success");
                await refreshData();
            } catch (uploadError) {
                error.textContent = uploadError?.message || "资料导入失败";
            } finally {
                submit.disabled = false;
            }
        });
        return {
            dialog,
            open() {
                form.reset();
                error.textContent = "";
                showDialog(dialog);
                window.setTimeout(() => fileInput.focus(), 0);
            }
        };
    }

    function createEditDialog() {
        const dialog = make("dialog", "materials-ui-dialog");
        const form = make("form", "materials-ui-dialog-form");
        const dialogTitle = make("h2", "materials-ui-dialog-title", "编辑资料");
        const titleInput = field("标题", "input").control;
        titleInput.required = true;
        titleInput.maxLength = 200;
        const categoryInput = field("分类", "input").control;
        categoryInput.maxLength = 80;
        const tagsInput = field("标签", "input").control;
        tagsInput.maxLength = 1000;
        const descriptionInput = field("说明", "textarea").control;
        descriptionInput.maxLength = 2000;
        const error = make("p", "materials-ui-dialog-error");
        const footer = make("footer", "materials-ui-dialog-footer");
        const cancel = make("button", "materials-ui-secondary", "取消");
        cancel.type = "button";
        const submit = make("button", "materials-ui-primary", "保存");
        submit.type = "submit";
        footer.append(cancel, submit);
        form.append(
            dialogTitle,
            titleInput.closest("label"),
            categoryInput.closest("label"),
            tagsInput.closest("label"),
            descriptionInput.closest("label"),
            error,
            footer
        );
        dialog.append(form);
        let editingId = "";
        cancel.addEventListener("click", closeDialog);
        form.addEventListener("submit", async (event) => {
            event.preventDefault();
            error.textContent = "";
            submit.disabled = true;
            try {
                await context.executeAction("materials.update", {
                    id: editingId,
                    title: titleInput.value.trim(),
                    category: categoryInput.value.trim(),
                    tags: tagsInput.value.trim(),
                    description: descriptionInput.value.trim()
                }, true);
                closeDialog();
                context.toast?.("资料信息已更新", "success");
                await refreshData();
            } catch (updateError) {
                error.textContent = updateError?.message || "资料更新失败";
            } finally {
                submit.disabled = false;
            }
        });
        return {
            dialog,
            open(item) {
                editingId = item.id;
                error.textContent = "";
                titleInput.value = item.title || "";
                categoryInput.value = item.category || "";
                tagsInput.value = Array.isArray(item.tags) ? item.tags.join(", ") : "";
                descriptionInput.value = item.description || "";
                showDialog(dialog);
                window.setTimeout(() => titleInput.focus(), 0);
            }
        };
    }

    function createRelationDialog() {
        const dialog = make("dialog", "materials-ui-dialog materials-ui-relation-dialog");
        const form = make("form", "materials-ui-dialog-form");
        const dialogTitle = make("h2", "materials-ui-dialog-title", "新增资料关系");
        const sourceField = field("起点资料", "select");
        const targetField = field("目标资料", "select");
        const typeField = field("关系类型", "select");
        RELATION_TYPES.forEach((definition) => {
            const option = make("option", "", definition.label);
            option.value = definition.value;
            typeField.control.append(option);
        });
        const noteField = field("关系说明", "textarea").control;
        noteField.maxLength = 400;
        noteField.placeholder = "可选，说明为何存在关系";
        const error = make("p", "materials-ui-dialog-error");
        const footer = make("footer", "materials-ui-dialog-footer");
        const cancel = make("button", "materials-ui-secondary", "取消");
        cancel.type = "button";
        const submit = make("button", "materials-ui-primary", "保存关系");
        submit.type = "submit";
        footer.append(cancel, submit);
        form.append(
            dialogTitle,
            sourceField.field,
            targetField.field,
            typeField.field,
            noteField.closest("label"),
            error,
            footer
        );
        dialog.append(form);
        let editId = "";
        cancel.addEventListener("click", closeRelationDialog);
        dialog.addEventListener("cancel", (event) => {
            event.preventDefault();
            closeRelationDialog();
        });
        form.addEventListener("submit", async (event) => {
            event.preventDefault();
            error.textContent = "";
            submit.disabled = true;
            try {
                if (editId) {
                    await context.executeAction("materials.relation.update", {
                        id: editId,
                        relationType: typeField.control.value,
                        note: noteField.value.trim()
                    }, true);
                    context.toast?.("资料关系已更新", "success");
                } else {
                    await context.executeAction("materials.relation.create", {
                        sourceId: sourceField.control.value,
                        targetId: targetField.control.value,
                        relationType: typeField.control.value,
                        note: noteField.value.trim()
                    }, true);
                    context.toast?.("资料关系已保存", "success");
                }
                closeRelationDialog();
                await refreshData();
            } catch (relationError) {
                error.textContent = relationError?.message || "资料关系保存失败";
            } finally {
                submit.disabled = false;
            }
        });

        function closeRelationDialog() {
            state.connectionSourceId = "";
            if (dialog.open) {
                dialog.close();
            }
            if (workspace.isConnected) {
                renderView();
            }
        }

        function fillNodes(nodes) {
            const options = nodes.map((item) => {
                const option = make(
                    "option",
                    "",
                    item.title || item.fileName || item.id
                );
                option.value = item.id;
                return option;
            });
            sourceField.control.replaceChildren(...options.map((option) => option.cloneNode(true)));
            targetField.control.replaceChildren(...options.map((option) => option.cloneNode(true)));
        }

        return {
            dialog,
            openCreate(sourceId, targetId, nodes, defaults = {}) {
                editId = "";
                dialogTitle.textContent = "新增资料关系";
                submit.textContent = "保存关系";
                sourceField.control.disabled = false;
                targetField.control.disabled = false;
                fillNodes(nodes);
                sourceField.control.value = sourceId;
                targetField.control.value = targetId;
                typeField.control.value = defaults.relationType || "related";
                noteField.value = defaults.note || "";
                error.textContent = "";
                showDialog(dialog);
            },
            openEdit(relation, nodes) {
                editId = relation.id;
                dialogTitle.textContent = "编辑资料关系";
                submit.textContent = "保存修改";
                fillNodes(nodes);
                sourceField.control.value = relation.sourceItemId;
                targetField.control.value = relation.targetItemId;
                sourceField.control.disabled = true;
                targetField.control.disabled = true;
                typeField.control.value = relation.relationType || "related";
                noteField.value = relation.note || "";
                error.textContent = "";
                showDialog(dialog);
            }
        };
    }

    function createGraphLabelDialog() {
        const dialog = make("dialog", "materials-ui-dialog");
        const form = make("form", "materials-ui-dialog-form");
        const title = make("h2", "materials-ui-dialog-title");
        const input = field("显示文字", "input");
        input.control.maxLength = 80;
        input.control.placeholder = "留空恢复默认显示";
        const footer = make("footer", "materials-ui-dialog-footer");
        const cancel = make("button", "materials-ui-secondary", "取消");
        cancel.type = "button";
        cancel.addEventListener("click", () => dialog.close());
        const save = make("button", "materials-ui-primary", "保存");
        save.type = "submit";
        footer.append(cancel, save);
        form.append(title, input.field, footer);
        dialog.append(form);
        let apply;
        form.addEventListener("submit", (event) => {
            event.preventDefault();
            const value = input.control.value.trim();
            dialog.close();
            apply(value);
        });
        return {
            dialog,
            open(heading, value, onSave) {
                title.textContent = heading;
                dialog.setAttribute("aria-label", heading);
                input.control.value = value;
                apply = onSave;
                showDialog(dialog);
                input.control.select();
            }
        };
    }

    async function exportOriginal(item) {
        const payload = await context.fileRoots.list();
        const roots = payload.roots.filter((entry) => entry.write && entry.read);
        if (!roots.length) throw new Error("请先在文件模块授权一个可写目录。");
        const dialog = make("dialog", "materials-ui-dialog");
        const form = make("form", "materials-ui-dialog-form");
        const target = field("可写授权目录", "select");
        const name = field("目标相对路径（含文件名，保留原格式）", "input");
        name.control.value = item.fileName || "";
        name.control.required = target.control.required = true;
        const empty = make("option", "", "请选择目标目录");
        empty.value = "";
        target.control.append(empty);
        roots.forEach((entry) => {
            const option = make("option", "", entry.label + " · " + entry.id.slice(-8));
            option.value = entry.id;
            target.control.append(option);
        });
        const status = make("p", "materials-ui-confirm-message", "保留资料原件。同名时不覆盖，请更换目标名称。");
        status.setAttribute("role", "status");
        const footer = make("footer", "materials-ui-dialog-footer");
        const cancel = make("button", "materials-ui-secondary", "取消");
        cancel.type = "button";
        const submit = make("button", "materials-ui-primary", "预览导出");
        submit.type = "submit";
        footer.append(cancel, submit);
        form.append(make("h2", "materials-ui-dialog-title", "导出原件 · " + item.title),
            target.field, name.field, status, footer);
        dialog.append(form);
        root.append(dialog);
        let ticket = null;
        function reset() {
            ticket = null;
            submit.textContent = "预览导出";
            status.textContent = "请预览并核对目标，确认后才会复制。";
        }
        form.addEventListener("input", reset);
        cancel.addEventListener("click", () => dialog.close());
        dialog.addEventListener("close", () => dialog.remove(), { once: true });
        dialog.addEventListener("cancel", (event) => { if (submit.disabled) event.preventDefault(); });
        form.addEventListener("submit", async (event) => {
            event.preventDefault();
            if (submit.disabled) return;
            const controls = [name.control, target.control, cancel, submit];
            controls.forEach((control) => { control.disabled = true; });
            try {
                if (!ticket) {
                    ticket = await context.originals.preview("materials.exportOriginal", {
                        id: item.id, rootId: target.control.value, path: name.control.value
                    });
                    status.textContent = ticket.description;
                    submit.textContent = "确认导出";
                    return;
                }
                const record = await context.originals.confirm(ticket.token);
                if (record.status !== "COMPLETED") throw new Error(record.steps?.[0]?.message || "导出未完成，请核对目标");
                context.toast?.("已导出原件：" + name.control.value, "success");
                dialog.close();
            } catch (error) {
                reset();
                status.textContent = error.message || "导出未完成，请核对后重试。";
            } finally {
                controls.forEach((control) => { control.disabled = false; });
            }
        });
        showDialog(dialog);
    }

    function createConfirmDialog() {
        const dialog = make("dialog", "materials-ui-dialog materials-ui-confirm-dialog");
        const wrapper = make("div", "materials-ui-dialog-form");
        const dialogTitle = make("h2", "materials-ui-dialog-title", "确认操作");
        const message = make("p", "materials-ui-confirm-message");
        const footer = make("footer", "materials-ui-dialog-footer");
        const cancel = make("button", "materials-ui-secondary", "取消");
        cancel.type = "button";
        const confirm = make("button", "materials-ui-danger", "确认");
        confirm.type = "button";
        footer.append(cancel, confirm);
        wrapper.append(dialogTitle, message, footer);
        dialog.append(wrapper);
        let resolveResult = null;
        cancel.addEventListener("click", () => finish(false));
        confirm.addEventListener("click", () => finish(true));
        dialog.addEventListener("cancel", (event) => {
            event.preventDefault();
            finish(false);
        });
        function finish(result) {
            if (dialog.open) {
                dialog.close();
            }
            resolveResult?.(result);
            resolveResult = null;
        }
        return {
            dialog,
            ask(title, copy, confirmText) {
                dialogTitle.textContent = title;
                message.textContent = copy;
                confirm.textContent = confirmText;
                showDialog(dialog);
                return new Promise((resolve) => {
                    resolveResult = resolve;
                });
            }
        };
    }

    function field(label, tagName) {
        const wrapper = make("label", "materials-ui-field");
        const caption = make("span", "materials-ui-field-label", label);
        const control = make(tagName, "materials-ui-field-control");
        wrapper.append(caption, control);
        return { field: wrapper, control };
    }

    function showError(error) {
        context.toast?.(error?.message || "资料操作失败", "error");
    }

    function cleanupRefresh() {
        if (refreshTimer !== null) {
            window.clearTimeout(refreshTimer);
            refreshTimer = null;
        }
        if (uploadInProgress || uploadController) {
            uploadCancelRequested = true;
            uploadController?.abort();
        }
        if (uploadAlertTimer !== null) {
            window.clearTimeout(uploadAlertTimer);
            uploadAlertTimer = null;
        }
        uploadAlert.alert.remove();
        document.removeEventListener("pointerdown", dismissMoreMenu, true);
        document.removeEventListener("scroll", closeMoreMenu, true);
        window.removeEventListener("resize", closeMoreMenu);
        closeMoreMenu();
        window.removeEventListener("dragend", resetMaterialDragState);
        window.removeEventListener("blur", resetMaterialDragState);
        autoSummaryRunVersion += 1;
        refreshRequested = false;
        unsubscribeEvents?.();
        unsubscribeEvents = null;
    }

    function iconNode(appContext, name, size) {
        const marker = make("span", "materials-ui-icon");
        marker.innerHTML = appContext.icon(name, size);
        return marker;
    }

    function iconButton(appContext, name, label) {
        const button = make("button", "materials-ui-icon-button");
        button.type = "button";
        button.title = label;
        button.setAttribute("aria-label", label);
        button.append(iconNode(appContext, name, 18));
        return button;
    }

    function iconTextButton(appContext, name, label, className) {
        const button = make("button", className);
        button.type = "button";
        button.append(iconNode(appContext, name, 18), make("span", "", label));
        return button;
    }

    function showDialog(dialog) {
        resetMaterialDragState();
        if (typeof dialog.showModal === "function") {
            dialog.showModal();
        } else {
            dialog.setAttribute("open", "");
        }
    }

    function closeDialog() {
        const dialog = root.querySelector("dialog[open]");
        if (!dialog) {
            return;
        }
        if (typeof dialog.close === "function") {
            dialog.close();
        } else {
            dialog.removeAttribute("open");
        }
    }
}

export function fullTextNotice(result) {
    if (!result?.authorized) return result?.notice || "未取得授权或结果不完整。";
    return "已检查 " + result.checked + " 份，命中 " + result.matched + " 份，跳过 " + result.skipped +
        " 份；" + (result.complete ? "" : "不完整。") + result.notice;
}

function materialFileExtension(fileName) {
    const name = String(fileName ?? "").trim();
    const dot = name.lastIndexOf(".");
    return dot > -1 ? name.slice(dot + 1).toLowerCase() : "";
}

function createUploadId() {
    if (typeof globalThis.crypto?.randomUUID === "function") {
        return globalThis.crypto.randomUUID();
    }
    return `${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function normalizeFileType(file, extension) {
    if (file.type) {
        return file;
    }
    const type = {
        pdf: "application/pdf",
        docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        txt: "text/plain",
        md: "text/markdown",
        csv: "text/csv",
        json: "application/json",
        png: "image/png",
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        webp: "image/webp",
        mp4: "video/mp4",
        webm: "video/webm"
    }[extension] || "application/octet-stream";
    try {
        return new File([file], file.name, { type });
    } catch {
        return file;
    }
}
