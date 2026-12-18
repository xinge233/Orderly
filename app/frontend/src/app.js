import { createChronicleViewTransition } from "./chronicle-view-transition.js";
import { bindChronicleFeatherFlight, chronicleFeatherFlight, chronicleFeatherFlightForeground } from "./chronicle-feather-flight.js";
import { bindChronicleFallingBirds, chronicleFallingBirds } from "./chronicle-falling-birds.js";
import { bindChronicleFlock } from "./chronicle-flock.js";
import { bindChronicleInscriptions } from "./chronicle-inscriptions.js";
import { bindChronicleNodeField } from "./chronicle-node-field.js";
import { bindChronicleReticle } from "./chronicle-reticle.js";
import { bindChronicleSignal, chronicleStarChart } from "./chronicle-star-chart.js";
import { funkierryBlueprint } from "./chronicle-funkierry-plate.js";
import { renderRecycleBin } from "./history-recycle.js";
/**
 * 框架级前端外壳。
 *
 * 职责：维护应用导航、总览、历史、设置弹窗与模块挂载点，并把宿主 API 的契约数据
 * 投射为统一界面；具体业务视图只通过模块 UI 清单和挂载函数接入。
 *
 * 状态来源：可执行事实与治理状态来自本地 Java 宿主；主题选择、动效档位和总览卡片
 * 顺序来自 SettingsStore。前端不保存第二套模块或主题清单，也不直接判定授权。
 *
 * 模块隔离：单个模块的清单、样式或脚本失败只降级当前视图；框架不得为具体业务模块
 * 增加分支，模块之间也不得借此共享内部状态。
 */
import { ApiError, OrderlyApi } from "./api.js";
import { executionCompletedModules, mountAiDialog } from "./ai-dialog.js";
import { createSidebarNoticeController } from "./sidebar-notice.js";
import { mountMusicPlayer } from "./music-player.js";
import { permanentCapacity, permanentKey, permanentReplacement } from "./ai-memory.js";
import {
    AI_MODES,
    normalizeAiSettings,
    validateAiSettingsDraft
} from "./ai-settings.js";
import {
    AI_ICON_OPTIONS,
    hydrateIcons,
    icon,
    paintAiIcon,
    paintModuleIcon
} from "./icons.js";
import {
    EVENT_ORIGIN,
    EVENT_ORIGIN_LABEL,
    RISK_LABEL,
    STATUS_LABEL,
    flattenText,
    formatDate,
    inferEventOrigin,
    mergeEvents,
    normalizeEvent,
    normalizeExecutionRecord,
    normalizePlan,
    requiresDeletePhrase,
    statusLabel,
    unwrapList,
    validateConfirmation
} from "./models.js";
import {
    HISTORY_STATUS_FILTERS,
    executionDurationLabel,
    filterHistoryEvents,
    filterHistoryRuns,
    groupHistoryEventsByDay,
    hasActiveHistoryFilters,
    historyClockLabel,
    historyEventTitle,
    historyStatusGroup,
    normalizeHistoryFilters
} from "./history.js";
import {
    createModuleMountContext,
    hasSystemAdminPrivilege,
    isBusinessModule,
    isModuleVisible,
    moveModuleOrder,
    moveVisibleModuleOrder,
    moduleBuildStatusLabel,
    normalizeModuleBuildSnapshot,
    normalizeModuleCatalogs,
    normalizeModulePreferences,
    normalizeModuleUi,
    pendingModuleBuilds,
    readCount,
    reconcileModulePreferences,
    reorderBefore,
    reorderRelative,
    resolveModuleUiCatalog,
    sortModules
} from "./modules.js";
import {
    MOTION_OPTIONS,
    normalizeAiPlanFeature,
    normalizeBuildSettings,
    normalizeThemeCatalog,
    normalizePlanningFeature,
    reconcileAppliedTheme,
    reconcileSettingsForCatalog,
    resolveThemeAiIconUrls,
    SettingsStore,
    ThemeManager
} from "./settings.js";
import { createNavigationSequencer } from "./navigation.js";

const api = new OrderlyApi();
const settingsStore = new SettingsStore();
const themeManager = new ThemeManager();
const navigationSequencer = createNavigationSequencer();
const themeSelectionSequencer = createNavigationSequencer();
let finishInitialTheme;
const initialThemeReady = new Promise((resolve) => { finishInitialTheme = resolve; });
const NAV_DRAG_HOLD_MS = 320;
const NAV_DRAG_MOVE_TOLERANCE = 7;
const MOBILE_NAV_QUERY = "(max-width: 820px)";
const DESKTOP_SIDEBAR_QUERY = "(min-width: 821px)";
const SIDEBAR_POINTER_QUERY = "(min-width: 821px) and (hover: hover) and (pointer: fine)";
const SIDEBAR_EXPAND_DELAY_MS = 40;
const SIDEBAR_COLLAPSE_DELAY_MS = 120;
const AI_MODULE_RESULT_HOLD_MS = 2800;
const AI_MODULE_RESULT_EXIT_MS = 180;
const AI_ANONYMOUS_STEP = Symbol("ai-anonymous-step");
const INTERNAL_MODULE_DRAG_MIME = "application/x-orderly-module-card";
const aiModuleActivities = new Map();
let aiModuleResultLayerBound = false;
let settingHelpSequence = 0;

const NAV_SECTIONS = Object.freeze([
    {
        id: "workspace",
        label: "工作空间",
        items: [
            { id: "overview", label: "总览", caption: "计划与执行", icon: "home" }
        ]
    },
    {
        id: "activity",
        label: "活动",
        items: [
            { id: "history", label: "历史记录", caption: "事件与运行摘要", icon: "history" }
        ]
    }
]);

const HISTORY_VIEWS = new Set(["timeline", "summary", "recycle"]);
const historyRecycle = { payload: null, error: "", loading: false, volume: "", expanded: false };
const HISTORY_EVENT_LIMIT = 30;
const HISTORY_REFRESH_DELAY_MS = 240;

function normalizeInterfaceFlagMap(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
        return {};
    }
    return Object.fromEntries(Object.entries(input).flatMap(([moduleId, values]) => {
        if (!/^[a-z][a-z0-9_-]{0,63}$/.test(moduleId)
            || !values
            || typeof values !== "object"
            || Array.isArray(values)) {
            return [];
        }
        const flags = Object.fromEntries(Object.entries(values)
            .filter(([, enabled]) => typeof enabled === "boolean"));
        return [[moduleId, flags]];
    }));
}

function normalizeModuleInterfaceState(input) {
    const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
    return {
        actionAiCallableEnabled: normalizeInterfaceFlagMap(source.actionAiCallableEnabled),
        queryAiCallableEnabled: normalizeInterfaceFlagMap(source.queryAiCallableEnabled),
        inUseActions: Array.isArray(source.inUseActions)
            ? [...new Set(source.inUseActions.filter((key) => typeof key === "string" && key))]
            : []
    };
}

/**
 * 规范化宿主返回的模块移除状态。
 *
 * <p>只接受合法业务模块 ID；缺失条目视为正常状态，非法条目被丢弃，避免单个状态
 * 损坏阻断整个模组管理页。</p>
 */
function normalizeModuleRemovalState(input) {
    const source = input?.state && typeof input.state === "object"
        ? input.state
        : input && typeof input === "object" ? input : {};
    const items = Array.isArray(source.modules)
        ? source.modules
        : Array.isArray(source.items) ? source.items : [];
    const result = {};
    items.forEach((item) => {
        if (!item || typeof item !== "object") return;
        const moduleId = String(item.moduleId ?? "").trim();
        if (!/^module_[a-z0-9_]+$/.test(moduleId) || moduleId.startsWith("module_system_")) {
            return;
        }
        result[moduleId] = {
            moduleId,
            status: String(item.status ?? "NONE").trim().toUpperCase() || "NONE",
            canRemove: item.canRemove === true,
            reason: String(item.reason ?? ""),
            trashId: String(item.trashId ?? ""),
            requestedAt: String(item.requestedAt ?? ""),
            previousEnabled: item.previousEnabled === true
        };
    });
    return result;
}

/**
 * 框架共享视图状态。这里保存的是宿主快照、界面派生数据和临时交互状态；只有
 * SettingsStore 持有的外观项与卡片顺序会进入浏览器本地存储。
 */
const state = {
    activeView: "overview",
    health: null,
    planningEnabled: false,
    planningFeatureLoading: true,
    planningFeatureSaving: false,
    aiPlanEnabled: true,
    aiChatEnabled: false,
    aiChatFeatureSaving: false,
    aiPlanFeatureLoading: true,
    aiPlanFeatureSaving: false,
    buildSettings: normalizeBuildSettings({}, 2),
    buildSettingsLoading: true,
    buildSettingsSaving: false,
    buildSettingsError: "",
    aiSettings: normalizeAiSettings({}),
    aiSettingsLoading: true,
    aiSettingsSaving: false,
    aiSettingsTesting: false,
    aiSettingsError: "",
    shutdownRequested: false,
    modules: [],
    moduleBuilds: normalizeModuleBuildSnapshot({}),
    moduleBuildLoading: true,
    modulePreferences: normalizeModulePreferences({}),
    moduleInterfaceState: normalizeModuleInterfaceState({}),
    moduleRemovalState: normalizeModuleRemovalState({}),
    moduleCatalogIssues: [],
    moduleRefreshIssues: [],
    themes: [],
    themeAiIconUrls: {},
    themeIssues: [],
    builtInFallbackActive: true,
    plan: null,
    planBusy: false,
    executing: false,
    confirmed: false,
    deletePhrase: "",
    currentRun: null,
    events: [],
    historyView: "timeline",
    historyLoading: false,
    historyRefreshing: false,
    historyLoadedAt: "",
    historyRuns: [],
    historySource: "",
    historyIssues: [],
    historyFilters: normalizeHistoryFilters(),
    historyEventLimit: HISTORY_EVENT_LIMIT,
    historyRunLimit: HISTORY_EVENT_LIMIT,
    historyStreamState: "connecting",
    historyHasNewEvents: false,
    historyDetailCache: {},
    historyDetailLoadingId: "",
    historyDetailErrors: {},
    historyRollbackTarget: null,
    rollbackFailures: {},
    rollbackBusyId: "",
    settingsSection: "appearance",
    moduleUi: {},
    moduleErrors: {},
    moduleCounts: {},
    dragModuleId: null,
    moduleAssetVersion: String(Date.now())
};

const systemAdminApi = createSystemAdminApi();
// 这些句柄跨越异步事件与动画帧，统一留在模块作用域，便于切换视口或离开页面时清理。
const frameworkEventListeners = new Set();
let eventStream = null;
let eventRenderQueued = false;
let historyRefreshTimer = null;
let historyDialogTrigger = null;
let navigationDrag = null;
let navigationHoldTimer = null;
let suppressNavigationClickUntil = 0;
let sidebarOrderRequestGeneration = 0;
let moduleBuildPollTimer = null;
let moduleBuildReloadInFlight = false;
let moduleBuildRefreshError = "";
let aiDialog = null;
const chronicleViewTransition = createChronicleViewTransition();
const CHRONICLE_THEME = "living-chronicle";
let sidebarNoticeController = null;
let musicPlayer = null;
const desktopSidebar = {
    active: false,
    expanded: false,
    pointerInside: false,
    timer: null,
    attentionTimer: null
};

/**
 * 创建简单元素。
 *
 * @param {string} tag 标签
 * @param {string} className 类名
 * @param {string} text 文本
 * @returns {HTMLElement} 元素
 */
function element(tag, className = "", text = "") {
    const node = document.createElement(tag);
    if (className) {
        node.className = className;
    }
    if (text) {
        node.textContent = text;
    }
    return node;
}

function emitFrameworkEvent(event) {
    frameworkEventListeners.forEach((listener) => {
        try {
            listener(event);
        } catch {
            // 单个模块的事件监听失败不能阻断框架事件流。
        }
    });
}

function subscribeFrameworkEvents(listener) {
    if (typeof listener !== "function") {
        throw new TypeError("模块事件监听器必须是函数");
    }
    frameworkEventListeners.add(listener);
    return () => frameworkEventListeners.delete(listener);
}

function escapeHtml(value) {
    return String(value ?? "")
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;")
        .replaceAll("'", "&#39;");
}

/**
 * 设置一个节点文本。
 *
 * @param {ParentNode} root 根
 * @param {string} selector 选择器
 * @param {unknown} value 文本
 */
function setText(root, selector, value) {
    const node = root.querySelector(selector);
    if (node) {
        node.textContent = flattenText(value);
    }
}

/** 只在当前提示仍代表这条消息时退场，避免旧计时器隐藏新的结果。 */
function hideToast(node) {
    window.clearTimeout(toast.timer);
    node.classList.remove("is-visible");
    node.dataset.motionState = "idle";
    node.dataset.motionPhase = "idle";
    delete node.dataset.feedbackSource;
}

/**
 * 兼容模块的字符串级别和框架的选项对象。普通提示不替代确认或权限弹窗。
 * @param {string} message 消息
 * @param {{error?: boolean, tone?: string, source?: string} | string} options 配置
 */
function toast(message, options = {}) {
    const node = document.querySelector("#toast");
    if (!node) return;
    const error = options === "error" || options?.error === true || options?.tone === "error";
    const tone = error ? "error" : options === "success" || options?.tone === "success" ? "success" : "info";
    const text = String(message ?? "");
    const source = options?.source ?? "";
    if (!error && node.dataset.motionState === tone && node.lastElementChild?.textContent === text) return;

    const mark = element("span", "toast__icon");
    mark.setAttribute("aria-hidden", "true");
    mark.innerHTML = icon(error ? "alert" : tone === "success" ? "check-plain" : "info", 16);
    node.dataset.motionScope = "feedback";
    node.dataset.motionState = tone;
    node.dataset.motionPhase = "active";
    node.dataset.feedbackSource = source;
    node.replaceChildren(mark, element("span", "", text));
    node.classList.toggle("is-error", error);
    node.classList.add("is-visible");
    window.clearTimeout(toast.timer);
    toast.timer = window.setTimeout(() => hideToast(node), error ? 5200 : 3200);
}

// 后台每秒轮询一次。一次连续故障只播报一次，原因变更或恢复后再失败则重新提示。
function reportBuildRefresh(message) {
    if (message === moduleBuildRefreshError) return;
    moduleBuildRefreshError = message;
    if (message) {
        toast(message, { error: true, source: "build-refresh" });
    } else {
        const node = document.querySelector("#toast");
        if (node?.dataset.feedbackSource === "build-refresh") hideToast(node);
    }
}

/**
 * 规范化 API 错误。
 *
 * @param {unknown} error 错误
 * @returns {string} 消息
 */
function errorMessage(error) {
    if (error instanceof ApiError) {
        return error.message;
    }
    return error?.message || "发生未知错误";
}

/**
 * 应用由宿主持有的计划功能状态。
 *
 * @param {boolean} enabled 是否启用
 * @param {{render?: boolean, resetPlan?: boolean}} options 渲染配置
 */
function applyPlanningFeatureState(enabled, { render = true, resetPlan = true } = {}) {
    const next = enabled === true;
    state.planningEnabled = next;
    document.documentElement.dataset.planning = next ? "enabled" : "disabled";
    if (!next && resetPlan) {
        state.plan = null;
        state.planBusy = false;
        state.executing = false;
        state.confirmed = false;
        state.deletePhrase = "";
        state.currentRun = null;
    }
    if (render) {
        if (state.activeView === "overview"
            && !document.querySelector(".loading-panel")) {
            renderOverview();
        }
    }
}

/**
 * 更新设置弹窗内的状态反馈。
 *
 * @param {string} message 消息
 * @param {{error?: boolean}} options 配置
 */
function setSettingsStatus(message, { error = false } = {}) {
    const status = document.querySelector("#settings-status");
    if (!status) {
        return;
    }
    status.textContent = message;
    status.classList.toggle("is-error", error);
}

/** 动效编辑预览的受限跨来源消息通道。 */
const MOTION_PREVIEW_CHANNEL = "orderly-motion-preview";

function motionPreviewRequest() {
    const parameters = new URLSearchParams(globalThis.location?.search ?? "");
    const inline = parameters.get("moduleMirror") === "1";
    if (!inline && parameters.get("motionEditor") !== "1") return null;
    return {
        moduleId: parameters.get("motionPreviewModule") ?? "",
        sessionId: parameters.get("motionPreviewSession") ?? "",
        inline
    };
}

function motionPreviewMode() {
    return document.body.classList.contains("motion-preview-mode");
}

function motionTracedElement(...args) {
    const node = element(...args);
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return node;
    const source = String(new Error().stack ?? "")
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.includes("/api/modules/") && line.includes("/ui/module.js"));
    if (source) node.dataset.orderlyMotionSource = source.slice(0, 220);
    return node;
}

function startMotionPreviewBridge(request) {
    const nodeIds = new WeakMap();
    let sequence = 0;
    let selectMode = true;
    let highlighted = null;

    const moduleRoot = () => document.querySelector(
        `[data-module-view="${CSS.escape(request.moduleId)}"]`
    );
    const scopeRoot = () => moduleRoot() ?? document.querySelector("#main-content");
    const boundedText = (value, limit) => String(value ?? "").trim().slice(0, limit);
    const normalizedRect = (node) => {
        const rect = node.getBoundingClientRect();
        return {
            x: rect.left / Math.max(1, globalThis.innerWidth),
            y: rect.top / Math.max(1, globalThis.innerHeight),
            width: rect.width / Math.max(1, globalThis.innerWidth),
            height: rect.height / Math.max(1, globalThis.innerHeight)
        };
    };
    const candidates = () => {
        const root = scopeRoot();
        if (!root) return [];
        return [
            root,
            ...root.querySelectorAll(
                "section,article,nav,form,header,footer,button,input,textarea,select,"
                + "[role],h1,h2,h3,li,img,canvas"
            )
        ]
            .filter((node) => {
                const rect = node.getBoundingClientRect();
                const style = getComputedStyle(node);
                return rect.width >= 8
                    && rect.height >= 8
                    && style.display !== "none"
                    && style.visibility !== "hidden";
            })
            .slice(0, 120);
    };
    const nodeId = (node) => {
        let id = nodeIds.get(node);
        if (id) return id;
        sequence += 1;
        id = `motion-node-${sequence}`;
        nodeIds.set(node, id);
        node.dataset.orderlyMotionNode = id;
        return id;
    };
    const describe = (node) => ({
        node: nodeId(node),
        selector: `[data-orderly-motion-node="${node.dataset.orderlyMotionNode}"]`,
        tag: node.tagName.toLowerCase(),
        role: boundedText(node.getAttribute("role"), 40),
        classes: boundedText(node.className, 160),
        text: boundedText(
            node.getAttribute("aria-label")
                || node.getAttribute("title")
                || node.getAttribute("placeholder"),
            120
        ),
        sourceHint: boundedText(node.dataset.orderlyMotionSource, 220),
        rect: normalizedRect(node)
    });
    const inventory = () => candidates().map(describe);
    const publish = (type, payload = {}) => {
        globalThis.parent?.postMessage({
            channel: MOTION_PREVIEW_CHANNEL,
            type,
            sessionId: request.sessionId,
            moduleId: request.moduleId,
            ...payload
        }, "*");
    };
    const regionNodes = (points) => {
        if (!Array.isArray(points) || !points.length) return [];
        const xs = points.map((point) => Number(point?.[0])).filter(Number.isFinite);
        const ys = points.map((point) => Number(point?.[1])).filter(Number.isFinite);
        if (!xs.length || !ys.length) return [];
        const pointRadius = xs.length < 2 || ys.length < 2 ? 0.035 : 0;
        const left = Math.max(0, Math.min(...xs) - pointRadius);
        const right = Math.min(1, Math.max(...xs) + pointRadius);
        const top = Math.max(0, Math.min(...ys) - pointRadius);
        const bottom = Math.min(1, Math.max(...ys) + pointRadius);
        const area = Math.max(0.0001, (right - left) * (bottom - top));
        return candidates()
            .map((node) => {
                const rect = normalizedRect(node);
                const width = Math.max(0, Math.min(right, rect.x + rect.width) - Math.max(left, rect.x));
                const height = Math.max(0, Math.min(bottom, rect.y + rect.height) - Math.max(top, rect.y));
                return { node, overlap: (width * height) / area };
            })
            .filter((entry) => entry.overlap > 0.03)
            .sort((leftEntry, rightEntry) => rightEntry.overlap - leftEntry.overlap)
            .slice(0, 8)
            .map((entry) => ({ ...describe(entry.node), overlap: Number(entry.overlap.toFixed(3)) }));
    };

    document.addEventListener("click", (event) => {
        if (!selectMode || !(event.target instanceof Element)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        publish("select", { node: describe(event.target.closest(
            "button,input,textarea,select,section,article,nav,form,header,footer,[role],main,div"
        ) ?? event.target) });
    }, true);

    globalThis.addEventListener("message", (event) => {
        if (event.source !== globalThis.parent) return;
        const payload = event.data;
        if (!payload || payload.channel !== MOTION_PREVIEW_CHANNEL) return;
        if (request.sessionId && payload.sessionId !== request.sessionId) return;
        if (payload.type === "scan") {
            publish("nodes", { requestId: payload.requestId, nodes: inventory() });
        } else if (payload.type === "region") {
            publish("region-result", {
                requestId: payload.requestId,
                annotationId: payload.annotationId,
                nodes: regionNodes(payload.points)
            });
        } else if (payload.type === "highlight") {
            highlighted?.classList.remove("orderly-motion-preview-highlight");
            highlighted = payload.selector
                ? document.querySelector(String(payload.selector))
                : null;
            highlighted?.classList.add("orderly-motion-preview-highlight");
        } else if (payload.type === "mode") {
            selectMode = payload.mode !== "interact";
        }
    });

    document.body.classList.add("motion-preview-mode");
    document.body.dataset.motionPreviewSession = request.sessionId;
    globalThis.setTimeout(() => publish("ready", { nodes: inventory() }), 0);
}

/**
 * 启动框架外壳。
 *
 * 先建立独立 AI Dock 与设置入口，再并行读取宿主目录；有依赖关系的设置只能在这些
 * 快照归一化之后应用。随后连接事件流并加载默认视图。
 *
 * 副作用：注册全局事件、读取宿主 API、写入模块作用域状态、驱动首屏渲染，并建立
 * 页面卸载时的流清理。单个目录请求失败会保留安全降级状态，不阻断其他区域启动。
 */
async function bootstrap() {
    applyPlanningFeatureState(false, { render: false, resetPlan: false });
    hydrateIcons();
    bindGlobalControls();
    musicPlayer = mountMusicPlayer({
        api,
        openSettings: () => openSettings("music"),
        notice: (message, options) => toast(message, options),
        allowOpening: !motionPreviewRequest()
    });
    sidebarNoticeController = createSidebarNoticeController({
        layer: document.querySelector("#module-sidebar-notice-layer"),
        enterModule: async (moduleId) => {
            const module = state.modules.find((entry) =>
                entry.moduleId === moduleId && isModuleVisible(entry));
            if (!module) {
                throw new TypeError("通知对应的模块当前不可用");
            }
            await navigate(moduleNavigationItem(module).id, { focusView: true });
        },
        onChange: reconcileDesktopSidebarForNoticeChange,
        onError: (error) => toast(errorMessage(error), { error: true })
    });
    aiDialog = mountAiDialog({
        dock: document.querySelector("#ai-dock"),
        callLayer: document.querySelector("#ai-call-layer"),
        getModules: () => state.modules.filter(isModuleVisible),
        getAiSettings: () => state.aiSettings,
        saveAiSettings: (settings) => api.saveAiSettings(settings),
        clearAiSettings: () => api.clearAiSettings(),
        testAiSettings: () => api.testAiSettings(),
        interpretGoal: (payload) => api.interpretAiTurn(payload),
        sendChat: (payload) => api.chat(payload),
        previewChatAttachment: (file, signal) => api.previewChatAttachment(file, signal),
        loadChatAttachmentDestination: () => api.getAiSettings(),
        resetChat: (conversationId) => api.resetAiChat(conversationId),
        openChatSettings: () => openSettings("ai"),
        confirmAiPlan: (planId) => api.confirmAiPlan(planId),
        confirmAiActions: (actions, memoryTurn) => api.confirmAiActions(actions, { memoryTurn }),
        loadMemoryGreeting: () => api.aiMemory("/greeting"),
        acknowledgeMemoryGreeting: (id) => api.aiMemory("/greeting/seen", "POST", { id }),
        revokeMemoryGreeting: (notice) => api.aiMemory("/entry", "POST", { kind: "short", key: notice.key, value: notice.value }),
        loadMemory: () => api.aiMemory(),
        proposeMemory: (payload) => api.aiMemory("/proposal", "POST", payload),
        confirmMemory: (payload) => api.aiMemory("/proposal/confirm", "POST", payload),
        openMemorySettings: () => openSettings("ai-memory"),
        beforeAiTurn: waitForModulesBeforeAiTurn,
        getAiPanelWidth: () => settingsStore.getSnapshot().aiPanelWidth,
        onAiPanelWidthChange: (aiPanelWidth) => {
            settingsStore.update({ aiPanelWidth });
        },
        onModuleActivity: applyAiModuleActivity,
        onAiSettingsChanged: (settings) => {
            state.aiSettings = normalizeAiSettings(settings);
            globalThis.dispatchEvent(new Event("orderly-ai-settings-changed"));
            state.aiSettingsError = "";
        },
        onExecutionFinished: refreshAfterAiExecution,
        onClearTaskNotice: () => {
            const node = document.querySelector("#toast");
            if (node?.dataset.feedbackSource === "ai-task-preview") hideToast(node);
        },
        onNotice: (message, options) => toast(message, options)
    });
    bindSettingsDialog();
    bindHistoryDialogs();
    const previewRequest = motionPreviewRequest();

    // 目录、偏好、主题、功能开关和模块构建状态彼此独立；使用 allSettled 隔离失败来源，
    // 避免一个可选能力不可用拖垮整个本地工作台。
    const [
        moduleResult,
        systemModuleResult,
        preferenceResult,
        themeResult,
        featureResult,
        moduleBuildResult
    ] = await Promise.allSettled([
        api.getModules(),
        api.getSystemModules(),
        api.getModulePreferences(),
        api.getThemes(),
        api.getSystemFeatures(),
        api.getModuleBuilds()
    ]);
    const catalogs = normalizeModuleCatalogs(
        moduleResult.status === "fulfilled" ? moduleResult.value : [],
        systemModuleResult.status === "fulfilled" ? systemModuleResult.value : []
    );
    state.modules = catalogs.modules;
    state.moduleCatalogIssues = [
        ...catalogIssues(moduleResult.status === "fulfilled" ? moduleResult.value : {}),
        ...catalogIssues(systemModuleResult.status === "fulfilled" ? systemModuleResult.value : {})
    ];
    state.modulePreferences = reconcileModulePreferences(
        state.modules,
        preferenceResult.status === "fulfilled" ? preferenceResult.value : {}
    );
    state.moduleBuilds = normalizeModuleBuildSnapshot(
        moduleBuildResult.status === "fulfilled" ? moduleBuildResult.value : {}
    );
    state.moduleBuildLoading = false;
    const themeCatalog = normalizeThemeCatalog(
        themeResult.status === "fulfilled" ? themeResult.value : {}
    );
    state.themes = themeCatalog.items;
    state.themeIssues = themeCatalog.issues;
    state.builtInFallbackActive = themeCatalog.builtInFallbackActive;
    themeManager.setCatalog(themeCatalog);
    state.planningFeatureLoading = false;
    state.aiPlanFeatureLoading = false;
    applyPlanningFeatureState(
        normalizePlanningFeature(
            featureResult.status === "fulfilled" ? featureResult.value : {},
            false
        ),
        { render: false }
    );
    state.aiPlanEnabled = normalizeAiPlanFeature(
        featureResult.status === "fulfilled" ? featureResult.value : {},
        true
    );

    state.aiChatEnabled = featureResult.status === "fulfilled" && featureResult.value?.aiChatEnabled === true;
    aiDialog?.setChatEnabled(state.aiChatEnabled);

    await loadModuleUis();
    const reconciled = reconcileSettingsForCatalog(
        settingsStore.getSnapshot(),
        state.modules.filter(isBusinessModule),
        state.themes
    );
    settingsStore.update(reconciled);
    settingsStore.subscribe(applySettings);
    applySettings(settingsStore.getSnapshot());
    renderSettings();
    if (document.querySelector("#settings-dialog")?.open) {
        renderSettings();
    }

    // 动效预览通常会在同一页面叠加两个 iframe；预览进程不占长连接，避免浏览器
    // 用完全部同源 HTTP 连接后让初始化请求和真实模块资源排队。
    if (!previewRequest) {
        connectEventStream();
    }
    void loadInitialSettings();
    void loadInitialHealthAndEvents();

    if (moduleResult.status === "rejected") {
        toast(`模块目录读取失败：${errorMessage(moduleResult.reason)}`, { error: true });
    }
    if (systemModuleResult.status === "rejected") {
        toast(`系统模块读取失败：${errorMessage(systemModuleResult.reason)}`, { error: true });
    }
    if (preferenceResult.status === "rejected") {
        toast(`模块偏好读取失败：${errorMessage(preferenceResult.reason)}`, { error: true });
    }
    if (themeResult.status === "rejected") {
        toast(`主题目录读取失败：${errorMessage(themeResult.reason)}`, { error: true });
    }
    if (featureResult.status === "rejected") {
        toast(`计划功能状态读取失败，已按关闭处理：${errorMessage(featureResult.reason)}`, {
            error: true
        });
    }
    if (moduleBuildResult.status === "rejected") {
        toast(`模块构建状态读取失败：${errorMessage(moduleBuildResult.reason)}`, {
            error: true
        });
    }

    if (previewRequest) {
        document.body.classList.add("motion-preview-mode");
        const previewModule = state.modules.find(
            (module) => module.moduleId === previewRequest.moduleId
        );
        const hasModule = Boolean(previewModule && state.moduleUi[previewModule.moduleId]);
        if (hasModule) {
            await navigate(moduleNavigationItem(previewModule).id);
        } else {
            await navigate("overview");
        }
        if (previewRequest.inline) {
            const mounted = hasModule && document.querySelector(
                `[data-module-view="${CSS.escape(previewRequest.moduleId)}"] > [data-module-mounted]`
            );
            const postMirror = (type) => globalThis.parent?.postMessage({
                channel: "orderly-module-mirror", type,
                sessionId: previewRequest.sessionId, moduleId: previewRequest.moduleId
            }, "*");
            postMirror(mounted ? "ready" : "unavailable");
            globalThis.addEventListener("keydown", (event) => {
                if (event.key === "Escape" && !event.defaultPrevented && !document.querySelector("dialog:modal")) {
                    postMirror("close-enlarged");
                }
            });
        } else {
            startMotionPreviewBridge(previewRequest);
        }
    } else {
        void navigate("overview");
    }
    if (!previewRequest) {
        scheduleModuleBuildPoll();
    }
}

async function loadInitialSettings() {
    const [buildSettingsResult, aiSettingsResult] = await Promise.allSettled([
        api.getBuildSettings(),
        api.getAiSettings()
    ]);
    state.buildSettingsLoading = false;
    state.aiSettingsLoading = false;
    if (buildSettingsResult.status === "fulfilled") {
        state.buildSettings = normalizeBuildSettings(buildSettingsResult.value, 2);
        state.buildSettingsError = "";
    } else {
        state.buildSettings = normalizeBuildSettings({}, 2);
        state.buildSettingsError = errorMessage(buildSettingsResult.reason);
    }
    if (aiSettingsResult.status === "fulfilled") {
        state.aiSettings = normalizeAiSettings(aiSettingsResult.value);
        state.aiSettingsError = "";
        aiDialog?.setAiSettings?.(state.aiSettings);
    } else {
        state.aiSettingsError = errorMessage(aiSettingsResult.reason);
    }
    if (buildSettingsResult.status === "rejected") {
        toast(`模块构建设置读取失败，后台将使用两路并发：${errorMessage(buildSettingsResult.reason)}`, {
            error: true
        });
    }
    if (document.querySelector("#settings-dialog")?.open) renderSettings();
}

async function loadInitialHealthAndEvents() {
    try {
        const [health, events] = await Promise.all([
            api.health(),
            api.getEvents().catch(() => [])
        ]);
        state.health = health && typeof health === "object" ? health : {};
        state.events = mergeEvents(state.events, unwrapList(events, ["events"]));
        updateHealth();
    } catch (error) {
        updateHealth(error);
        toast(errorMessage(error), { error: true });
    }
}

/**
 * 并行读取模块自带 UI 清单并记录逐模块错误。
 *
 * 副作用：写入 state.moduleUi 与 state.moduleErrors。失败项会进入模块管理信息和通用
 * 降级视图，其他模块仍继续加载。
 */
async function loadModuleUis() {
    const results = await Promise.allSettled(state.modules.map(async (module) => {
        const payload = await api.getModuleUi(module.moduleId);
        return [module.moduleId, normalizeModuleUi(module.moduleId, payload)];
    }));
    const loaded = [];
    results.forEach((result, index) => {
        const moduleId = state.modules[index]?.moduleId;
        if (!moduleId) {
            return;
        }
        if (result.status === "fulfilled") {
            loaded.push({ moduleId, ui: result.value[1] });
        } else {
            loaded.push({ moduleId, error: errorMessage(result.reason) });
        }
    });
    const resolved = resolveModuleUiCatalog(state.modules, loaded);
    state.moduleUi = resolved.moduleUi;
    state.moduleErrors = resolved.moduleErrors;
}

function catalogIssues(payload) {
    if (!payload || typeof payload !== "object" || !Array.isArray(payload.issues)) {
        return [];
    }
    return payload.issues
        .filter((issue) => issue && typeof issue === "object")
        .map((issue) => ({ ...issue }));
}

/**
 * 重新读取业务与系统模块目录，并合并到当前偏好状态。
 *
 * 模块治理 Action 可能由 AI 直接执行，不经过模组设置自己的保存回调；因此任何读取
 * 管理快照或 AI 执行结束的路径都必须重新读取宿主的 enabled 事实，不能只复用
 * 启动时缓存的模块数组。
 *
 * @returns {Promise<object>} 规范化后的模块目录
 */
async function refreshModuleCatalogState() {
    const [businessPayload, systemPayload] = await Promise.all([
        api.getModules(),
        api.getSystemModules()
    ]);
    const catalogs = normalizeModuleCatalogs(businessPayload, systemPayload);
    state.moduleCatalogIssues = [
        ...catalogIssues(businessPayload),
        ...catalogIssues(systemPayload)
    ];
    applyCatalogState(catalogs, state.modulePreferences);
    return catalogs;
}

/** 重新读取业务模组的待移除状态。 */
async function refreshModuleRemovalState() {
    state.moduleRemovalState = normalizeModuleRemovalState(
        await api.getModuleRemovals()
    );
    return state.moduleRemovalState;
}

function issuesForModule(moduleId) {
    return state.moduleCatalogIssues.filter((issue) =>
        String(issue.id ?? issue.moduleId ?? "") === moduleId);
}

function moduleSettings(moduleId) {
    return { ...(state.modulePreferences.moduleSettings[moduleId] ?? {}) };
}

function managementModules() {
    return sortModules(
        state.modules,
        state.modulePreferences.managementOrder
    );
}

function managementModuleEntries() {
    return managementModules().map((module, managementOrder) => {
        const ui = state.moduleUi[module.moduleId] ?? null;
        const settings = moduleSettings(module.moduleId);
        const removal = state.moduleRemovalState[module.moduleId] ?? {};
        const issues = [
            ...issuesForModule(module.moduleId),
            ...(state.moduleErrors[module.moduleId]
                ? [{
                    id: module.moduleId,
                    code: "MODULE_UI_LOAD_FAILED",
                    message: state.moduleErrors[module.moduleId]
                }]
                : [])
        ];
        const issue = issues.map((item) => item.message || item.code).filter(Boolean).join("；");
        return {
            moduleId: module.moduleId,
            title: module.title,
            description: module.description,
            order: module.order,
            managementOrder,
            enabled: module.enabled !== false,
            system: module.system ?? null,
            removalStatus: removal.status ?? "NONE",
            removalMessage: removal.reason ?? "",
            canRemove: isBusinessModule(module)
                && module.system == null
                && removal.canRemove === true,
            removalTrashId: removal.trashId ?? "",
            removalRequestedAt: removal.requestedAt ?? "",
            module: { ...module, ui },
            ui,
            settings,
            moduleSettings: settings,
            issue,
            issues
        };
    });
}

function systemAdminSnapshot(extra = {}) {
    return {
        modules: managementModuleEntries(),
        settingValues: { ...state.modulePreferences.moduleSettings },
        interfaceState: { ...state.moduleInterfaceState },
        removalState: normalizeModuleRemovalState({ modules: Object.values(state.moduleRemovalState) }),
        issues: [
            ...state.moduleCatalogIssues,
            ...state.moduleRefreshIssues,
            ...moduleUiIssues()
        ],
        ...extra
    };
}

function moduleUiIssues() {
    return state.modules
        .filter(isBusinessModule)
        .filter((module) => state.moduleErrors[module.moduleId])
        .map((module) => ({
            id: module.moduleId,
            code: "MODULE_UI_LOAD_FAILED",
            message: state.moduleErrors[module.moduleId]
        }));
}

function businessModuleOrThrow(moduleId) {
    const id = String(moduleId ?? "").trim();
    const module = state.modules.find((item) =>
        isBusinessModule(item) && item.moduleId === id);
    if (!module) {
        throw new TypeError(`未找到业务模块：${id || "(empty)"}`);
    }
    return module;
}

function requirePlainObject(value, label) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new TypeError(`${label}必须是对象`);
    }
    return value;
}

function replaceModule(moduleId, patch) {
    state.modules = state.modules.map((module) =>
        module.moduleId === moduleId ? { ...module, ...patch } : module);
}

function applyCatalogState(catalogs, preferences) {
    state.modules = catalogs.modules;
    state.modulePreferences = reconcileModulePreferences(catalogs.modules, preferences);
    sidebarNoticeController?.syncModules(
        catalogs.modules.filter(isModuleVisible).map((module) => module.moduleId)
    );
}

function activeViewBecameUnavailable() {
    if (state.activeView === "overview" || state.activeView === "history") {
        return false;
    }
    const buildSource = buildViewSource(state.activeView);
    if (buildSource) {
        return !pendingBuildEntry(buildSource);
    }
    return !moduleForView(state.activeView);
}

function refreshVisibleFrameworkViews() {
    renderNavigation(document.querySelector("#nav-search")?.value ?? "");
    if (state.activeView === "overview" && document.querySelector("#module-card-grid")) {
        void loadOverviewCounts();
        renderModuleCards();
    }
    if (document.querySelector("#settings-dialog")?.open) {
        renderSettings();
    }
}

function buildViewSource(view) {
    const text = String(view ?? "");
    return text.startsWith("build:") ? text.slice("build:".length) : "";
}

function buildViewId(sourceName) {
    return `build:${sourceName}`;
}

function pendingBuildEntry(sourceName) {
    return pendingModuleBuilds(state.moduleBuilds, state.modules)
        .find((entry) => entry.sourceName === sourceName) ?? null;
}

function refreshModuleBuildViews() {
    renderNavigation(document.querySelector("#nav-search")?.value ?? "");
    const sourceName = buildViewSource(state.activeView);
    if (sourceName) {
        renderModuleBuildView(sourceName);
    }
    if (state.activeView === "overview" && document.querySelector("#module-build-strip")) {
        renderModuleBuildOverview();
    }
}

/**
 * 轮询后台构建快照，并在模块就绪后重新读取宿主目录。
 *
 * @returns {Promise<void>}
 */
async function refreshModuleBuilds() {
    if (moduleBuildReloadInFlight) {
        return;
    }
    moduleBuildReloadInFlight = true;
    try {
        const payload = await api.getModuleBuilds();
        state.moduleBuilds = normalizeModuleBuildSnapshot(payload);
        state.moduleBuildLoading = false;
        const readySources = pendingModuleBuilds(state.moduleBuilds, state.modules)
            .filter((entry) => entry.status === "READY")
            .map((entry) => entry.sourceName);
        if (readySources.length > 0) {
            const activeSource = buildViewSource(state.activeView);
            await reloadModuleCatalogAfterRefresh({});
            const loaded = state.modules.find((module) =>
                readySources.includes(module.moduleId));
            if (loaded && activeSource && readySources.includes(activeSource)) {
                reportBuildRefresh("");
                await navigate(moduleNavigationItem(loaded).id);
                return;
            }
        }
        refreshModuleBuildViews();
        reportBuildRefresh("");
    } catch (error) {
        state.moduleBuildLoading = false;
        reportBuildRefresh(`模块构建状态刷新失败：${errorMessage(error)}`);
    } finally {
        moduleBuildReloadInFlight = false;
    }
}

function scheduleModuleBuildPoll() {
    if (moduleBuildPollTimer != null) {
        window.clearTimeout(moduleBuildPollTimer);
        moduleBuildPollTimer = null;
    }
    const pending = pendingModuleBuilds(state.moduleBuilds, state.modules);
    const active = pending.some((entry) =>
        entry.status === "QUEUED" || entry.status === "BUILDING");
    if (state.moduleBuilds.mode !== "background" || (!active && !buildViewSource(state.activeView))) {
        return;
    }
    moduleBuildPollTimer = window.setTimeout(async () => {
        moduleBuildPollTimer = null;
        await refreshModuleBuilds();
        scheduleModuleBuildPoll();
    }, 1000);
}

async function openModuleBuild(sourceName, { focusView = false } = {}) {
    const entry = pendingBuildEntry(sourceName);
    if (!entry) {
        toast("该模块已不在后台构建队列中，正在刷新目录。");
        await refreshModuleBuilds();
        return;
    }
    try {
        const payload = await api.prioritizeModuleBuild(sourceName);
        state.moduleBuilds = normalizeModuleBuildSnapshot(payload);
        toast(`已将 ${entry.title} 移到优先构建位置。`, { tone: "success" });
    } catch (error) {
        toast(`优先构建请求失败：${errorMessage(error)}`, { error: true });
        return;
    }
    await navigate(buildViewId(sourceName), { focusView });
    scheduleModuleBuildPoll();
}

function renderModuleBuildView(sourceName) {
    const main = document.querySelector("#main-content");
    if (!main) {
        return;
    }
    const entry = pendingBuildEntry(sourceName);
    if (!entry) {
        return;
    }
    const panel = element("section", "panel module-build-panel");
    panel.dataset.buildStatus = entry.status;
    const header = element("header", "panel__header");
    const copy = element("div");
    copy.append(
        element("p", "eyebrow", "MODULE BUILD"),
        element("h1", "", entry.title),
        element("p", "", entry.caption || "该模块正在由后台准备。")
    );
    header.append(copy, element(
        "span",
        `status-chip module-build-chip module-build-chip--${entry.status.toLowerCase()}`,
        moduleBuildStatusLabel(entry.status)
    ));
    const body = element("div", "module-build-panel__body");
    body.append(
        element(
            "p",
            "module-build-message",
            entry.message || "后台构建器将在当前模块完成后自动启用它。"
        ),
        element(
            "p",
            "muted",
            entry.status === "FAILED"
                ? "可点击“重试并优先构建”重新排队；失败模块不会提供任何动作或查询。"
                : "框架和其他已加载模块可继续使用；此页面不会伪造模块能力。"
        )
    );
    const actions = element("div", "module-build-actions");
    const retry = element(
        "button",
        "primary-button",
        entry.status === "FAILED" ? "重试并优先构建" : "优先构建此模块"
    );
    retry.type = "button";
    retry.addEventListener(
        "click",
        (event) => void openModuleBuild(sourceName, { focusView: event.detail === 0 })
    );
    const back = element("button", "text-button", "返回总览");
    back.type = "button";
    back.addEventListener(
        "click",
        (event) => void navigate("overview", { focusView: event.detail === 0 })
    );
    actions.append(retry, back);
    body.append(actions);
    panel.append(header, body);
    main.replaceChildren(panel);
}

/**
 * AI 请求前等待全部业务模块完成构建。
 *
 * 用户明确取消等待时返回 false；存在失败模块或等待超时会抛出错误，调用方不会提交
 * 半套工具目录给模型。等待阶段不产生任何 Action 或执行记录。
 *
 * @returns {Promise<boolean>} 是否继续 AI 回合
 */
async function waitForModulesBeforeAiTurn() {
    const pending = pendingModuleBuilds(state.moduleBuilds, state.modules);
    if (pending.length === 0) {
        return true;
    }
    const waiting = pending.filter((entry) =>
        entry.status === "QUEUED" || entry.status === "BUILDING" || entry.status === "READY");
    const failed = pending.filter((entry) => entry.status === "FAILED");
    if (waiting.length === 0 && failed.length > 0) {
        throw new Error("仍有模块构建失败，请先在模块导航中重试或打开模块设置。");
    }
    if (!window.confirm(
        `还有 ${pending.length} 个模块尚未全部就绪。AI 将在模块构建完成后继续本次指令。是否等待？`
    )) {
        toast("已取消本次 AI 指令；模块不会因此停止构建。");
        return false;
    }

    toast("AI 已暂存本次指令，等待模块全部就绪后继续。");
    const deadline = Date.now() + (10 * 60 * 1000);
    while (Date.now() < deadline) {
        const current = pendingModuleBuilds(state.moduleBuilds, state.modules);
        if (current.length === 0) {
            return true;
        }
        const currentFailed = current.filter((entry) => entry.status === "FAILED");
        if (currentFailed.length > 0
            && current.every((entry) => entry.status === "FAILED")) {
            throw new Error(
                `模块构建失败：${currentFailed.map((entry) => entry.title).join("、")}`
            );
        }
        await new Promise((resolve) => window.setTimeout(resolve, 1000));
        await refreshModuleBuilds();
    }
    throw new Error("等待模块构建完成超时，请稍后重试。");
}

/**
 * 在 AI 动作完成后刷新受影响数据，不绑定具体业务模块。
 *
 * @param {object | null} execution 执行记录
 */
async function refreshAfterAiExecution(execution) {
    const changedModules = executionCompletedModules(execution);
    if (changedModules.length === 0) {
        return;
    }
    try {
        await refreshModuleCatalogState();
        refreshVisibleFrameworkViews();
        if (activeViewBecameUnavailable()) {
            await navigate("overview");
            return;
        }
    } catch {
        // 目录刷新是执行完成后的辅助同步；失败时仍尝试重载当前受影响模块。
    }
    const activeModule = moduleForView(state.activeView);
    if (activeModule && changedModules.includes(activeModule.moduleId)) {
        await navigate(state.activeView);
    }
}

/**
 * 宿主刷新模块目录后的前端重建流程。
 *
 * 操作顺序刻意保持为“读取新目录 -> 合并偏好 -> 重载 UI -> 保存被纠正的顺序 ->
 * 重新渲染”。若当前视图随模块停用而失效，则回到总览；刷新失败保留现有可用视图。
 */
async function reloadModuleCatalogAfterRefresh(refreshPayload) {
    const [moduleResult, systemModuleResult, preferenceResult, buildResult] = await Promise.allSettled([
        api.getModules(),
        api.getSystemModules(),
        api.getModulePreferences(),
        api.getModuleBuilds()
    ]);
    if (moduleResult.status === "rejected" || systemModuleResult.status === "rejected") {
        const failure = moduleResult.status === "rejected"
            ? moduleResult.reason
            : systemModuleResult.reason;
        throw new Error(`模块目录重新读取失败：${errorMessage(failure)}`);
    }
    const catalogs = normalizeModuleCatalogs(moduleResult.value, systemModuleResult.value);
    state.moduleCatalogIssues = [
        ...catalogIssues(moduleResult.value),
        ...catalogIssues(systemModuleResult.value)
    ];
    state.moduleRefreshIssues = Array.isArray(refreshPayload?.issues)
        ? refreshPayload.issues.filter((issue) => issue && typeof issue === "object")
        : [];
    const fetchedPreferences = preferenceResult.status === "fulfilled"
        ? normalizeModulePreferences(preferenceResult.value)
        : normalizeModulePreferences({});
    const preservedPreferences = {
        sidebarOrder: state.modulePreferences.sidebarOrder.length
            ? state.modulePreferences.sidebarOrder
            : fetchedPreferences.sidebarOrder,
        managementOrder: state.modulePreferences.managementOrder.length
            ? state.modulePreferences.managementOrder
            : fetchedPreferences.managementOrder,
        moduleSettings: preferenceResult.status === "fulfilled"
            ? fetchedPreferences.moduleSettings
            : state.modulePreferences.moduleSettings
    };
    applyCatalogState(catalogs, preservedPreferences);
    if (buildResult.status === "fulfilled") {
        state.moduleBuilds = normalizeModuleBuildSnapshot(buildResult.value);
        state.moduleBuildLoading = false;
    }
    await loadModuleUis();
    state.moduleAssetVersion = String(Date.now());

    const persistIssues = [];
    if (preferenceResult.status === "rejected") {
        persistIssues.push({
            code: "MODULE_PREFERENCES_LOAD_FAILED",
            message: errorMessage(preferenceResult.reason)
        });
    }
    const orderJobs = [];
    if (!sameStringArray(
        state.modulePreferences.sidebarOrder,
        fetchedPreferences.sidebarOrder
    )) {
        orderJobs.push(api.saveSidebarModuleOrder(state.modulePreferences.sidebarOrder));
    }
    if (!sameStringArray(
        state.modulePreferences.managementOrder,
        fetchedPreferences.managementOrder
    )) {
        orderJobs.push(api.saveManagementModuleOrder(state.modulePreferences.managementOrder));
    }
    const orderResults = await Promise.allSettled(orderJobs);
    orderResults.forEach((result) => {
        if (result.status === "rejected") {
            persistIssues.push({
                code: "MODULE_ORDER_SAVE_FAILED",
                message: errorMessage(result.reason)
            });
        }
    });

    if (activeViewBecameUnavailable()) {
        await navigate("overview");
    } else {
        refreshVisibleFrameworkViews();
    }
    scheduleModuleBuildPoll();
    const source = refreshPayload && typeof refreshPayload === "object"
        ? refreshPayload
        : {};
    const issues = [
        ...state.moduleCatalogIssues,
        ...state.moduleRefreshIssues,
        ...moduleUiIssues(),
        ...persistIssues
    ];
    return {
        ...systemAdminSnapshot(),
        added: Array.isArray(source.added) ? source.added : [],
        issues,
        revision: source.revision ?? null,
        needsBuild: issues.some((issue) => String(issue?.code ?? "").includes("NOT_BUILT"))
    };
}

function sameStringArray(left, right) {
    return left.length === right.length && left.every((value, index) => value === right[index]);
}

function createSystemAdminApi() {
    return Object.freeze({
        async getState() {
            await Promise.all([
                refreshModuleCatalogState(),
                systemAdminApi.getInterfaceState(),
                refreshModuleRemovalState().catch(() => {
                    state.moduleRemovalState = normalizeModuleRemovalState({});
                })
            ]);
            return systemAdminSnapshot();
        },

        async getInterfaceState() {
            const normalized = normalizeModuleInterfaceState(
                await api.getModuleInterfaceState()
            );
            state.moduleInterfaceState = normalized;
            return normalized;
        },

        listManagementModules() {
            return managementModuleEntries();
        },

        listModules() {
            return managementModuleEntries();
        },

        async setModuleEnabled(moduleId, enabled) {
            const module = businessModuleOrThrow(moduleId);
            const payload = await api.setModuleEnabled(module.moduleId, enabled === true);
            const applied = payload && typeof payload === "object"
                && typeof payload.enabled === "boolean"
                ? payload.enabled
                : enabled === true;
            replaceModule(module.moduleId, { enabled: applied });
            if (activeViewBecameUnavailable()) {
                await navigate("overview");
            } else {
                refreshVisibleFrameworkViews();
            }
            return {
                ...systemAdminSnapshot(),
                moduleId: module.moduleId,
                enabled: applied
            };
        },

        refreshModules() {
            return api.refreshSystemModules()
                .then((payload) => reloadModuleCatalogAfterRefresh(payload));
        },

        openModuleFolder() {
            return api.openModuleFolder();
        },

        getModuleCatalog() {
            return api.getModuleCatalog();
        },

        installModule(moduleId) {
            return api.installModule(moduleId);
        },

        getModuleInstallStatus(jobId) {
            return api.getModuleInstallStatus(jobId);
        },

        retryModuleBuild(sourceName) {
            return api.prioritizeModuleBuild(sourceName);
        },

        async removeModule(moduleId) {
            const module = businessModuleOrThrow(moduleId);
            const result = await api.removeModule(module.moduleId);
            await Promise.all([
                refreshModuleCatalogState(),
                refreshModuleRemovalState()
            ]);
            return systemAdminSnapshot({ removal: result });
        },

        async undoModuleRemoval(moduleId) {
            const module = businessModuleOrThrow(moduleId);
            const result = await api.undoModuleRemoval(module.moduleId);
            await Promise.all([
                refreshModuleCatalogState(),
                refreshModuleRemovalState()
            ]);
            return systemAdminSnapshot({ removal: result });
        },

        async saveManagementOrder(moduleIds) {
            const ids = Array.isArray(moduleIds) ? moduleIds : [];
            const next = reconcileModulePreferences(state.modules, {
                ...state.modulePreferences,
                managementOrder: ids
            });
            await api.saveManagementModuleOrder(next.managementOrder);
            state.modulePreferences = {
                ...state.modulePreferences,
                managementOrder: next.managementOrder
            };
            return systemAdminSnapshot();
        },

        async saveModuleSettings(moduleId, values) {
            const module = businessModuleOrThrow(moduleId);
            const nextValues = requirePlainObject(values, "模块设置值");
            const payload = await api.saveModuleSettings(module.moduleId, nextValues);
            const saved = payload && typeof payload === "object" && !Array.isArray(payload)
                ? { ...payload }
                : { ...nextValues };
            state.modulePreferences = {
                ...state.modulePreferences,
                moduleSettings: {
                    ...state.modulePreferences.moduleSettings,
                    [module.moduleId]: saved
                }
            };
            return { ...saved };
        },

        async resetModuleSettings(moduleId) {
            const module = businessModuleOrThrow(moduleId);
            const payload = await api.resetModuleSettings(module.moduleId);
            const reset = payload && typeof payload === "object" && !Array.isArray(payload)
                ? { ...payload }
                : {};
            state.modulePreferences = {
                ...state.modulePreferences,
                moduleSettings: {
                    ...state.modulePreferences.moduleSettings,
                    [module.moduleId]: reset
                }
            };
            return { ...reset };
        },

        async setInterfaceAiCallable(moduleId, kind, interfaceId, aiCallable) {
            const module = businessModuleOrThrow(moduleId);
            const normalizedKind = kind === "query" ? "query" : "action";
            state.moduleInterfaceState = normalizeModuleInterfaceState(
                await api.setInterfaceAiCallable(
                    module.moduleId,
                    normalizedKind,
                    interfaceId,
                    aiCallable === true
                )
            );
            return systemAdminSnapshot({
                moduleId: module.moduleId,
                kind: normalizedKind,
                interfaceId,
                aiCallable: aiCallable === true
            });
        },

        getManagementOrder() {
            return [...state.modulePreferences.managementOrder];
        }
    });
}

/**
 * 绑定框架级按钮、快捷键和指针入口。
 *
 * 副作用：向 window/document/sidebar 注册监听器。只在当前页面生命周期内有效，
 * pagehide 会终止侧栏拖动和事件流，避免异步回调在页面离开后继续更新 DOM。
 */
function bindGlobalControls() {
    document.querySelector("#open-settings")?.addEventListener("click", openSettings);
    document.querySelector("#exit-orderly")?.addEventListener(
        "click",
        () => void requestHostShutdown()
    );
    syncExitTrigger();
    document.querySelector("#mobile-menu")?.addEventListener("click", openMobileNav);
    document.querySelector("#mobile-scrim")?.addEventListener("click", () => closeMobileNav());

    const search = document.querySelector("#nav-search");
    search?.addEventListener("pointerdown", () => expandDesktopSidebarImmediately());
    search?.addEventListener("focus", () => expandDesktopSidebarImmediately());
    search?.addEventListener("click", () => expandDesktopSidebarImmediately());
    search?.addEventListener("input", () => {
        renderNavigation(search.value);
        if (search.value.trim()) {
            expandDesktopSidebarImmediately();
        } else {
            reconcileDesktopSidebar();
        }
    });
    search?.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
            search.value = "";
            renderNavigation("");
            search.blur();
            reconcileDesktopSidebar();
        }
    });

    document.addEventListener("keydown", (event) => {
        const tagName = document.activeElement?.tagName;
        const isTyping = ["INPUT", "TEXTAREA", "SELECT"].includes(tagName);
        if (event.key === "/" && !isTyping) {
            event.preventDefault();
            focusDesktopSidebarSearch();
        }
    });
    document.addEventListener("keydown", (event) => {
        const settingsDialog = document.querySelector("#settings-dialog");
        const sidebar = document.querySelector("#sidebar");
        if (event.key !== "Escape" || settingsDialog?.open) {
            return;
        }
        if (!window.matchMedia(MOBILE_NAV_QUERY).matches
            || !sidebar?.classList.contains("is-open")) {
            return;
        }
        event.preventDefault();
        closeMobileNav();
    }, { capture: true });

    bindDesktopSidebarControls();
    bindSidebarViewport();
    bindExternalDragPolicy();

    document.addEventListener("pointermove", moveNavigationDrag, { passive: false });
    document.addEventListener("pointerup", finishNavigationDrag);
    document.addEventListener("pointercancel", cancelNavigationDrag);

    window.addEventListener("pagehide", () => {
        cancelNavigationDrag();
        window.clearTimeout(historyRefreshTimer);
        sidebarNoticeController?.destroy();
        eventStream?.close();
    }, { once: true });
}

/**
 * 封闭 WebView2 的外部拖入默认行为，只允许框架或模块明确声明的文件拖拽区接收文件。
 * 内部卡片排序通过专用 MIME 标记，不依赖也不放行外部文本或 URL。
 */
function bindExternalDragPolicy() {
    ["dragenter", "dragover", "drop"].forEach((eventName) => {
        document.addEventListener(eventName, guardExternalDrag, { capture: true });
    });
}

function guardExternalDrag(event) {
    const types = Array.from(event.dataTransfer?.types ?? []);
    if (types.includes(INTERNAL_MODULE_DRAG_MIME)) {
        return;
    }
    const fileDrag = types.includes("Files");
    const dropZone = event.target instanceof Element
        ? event.target.closest("[data-orderly-file-drop-zone]")
        : null;
    if (fileDrag && dropZone) {
        event.preventDefault();
        if (event.dataTransfer) {
            event.dataTransfer.dropEffect = "copy";
        }
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (fileDrag && event.dataTransfer) {
        event.dataTransfer.dropEffect = "none";
    }
}

/**
 * 绑定历史记录视图切换栏。
 */
function bindHistoryViewRail() {
    document.querySelectorAll("[data-history-view]").forEach((button) => {
        button.addEventListener("click", () => {
            const view = String(button.dataset.historyView ?? "");
            if (!HISTORY_VIEWS.has(view) || state.historyView === view) {
                return;
            }
            state.historyView = view;
            state.historyEventLimit = HISTORY_EVENT_LIMIT;
            state.historyRunLimit = HISTORY_EVENT_LIMIT;
            state.historyHasNewEvents = false;
            updateHistoryView();
            if (view === "recycle") void loadHistoryRecycle();
        });
    });
}

/**
 * 同步选中态、筛选提示和当前视图的数据。
 */
function updateHistoryView() {
    const rail = document.querySelector("#history-view-rail");
    if (!rail) {
        return;
    }
    rail.dataset.view = state.historyView;
    rail.querySelectorAll("[data-history-view]").forEach((button) => {
        button.setAttribute(
            "aria-pressed",
            String(button.dataset.historyView === state.historyView)
        );
    });
    const content = document.querySelector("#history-content");
    content.setAttribute("aria-labelledby", `history-view-${state.historyView}`);
    const recycle = state.historyView === "recycle";
    rail.closest(".history-surface").classList.toggle("history-surface--recycle", recycle);
    const search = document.querySelector("#history-search");
    search.placeholder = state.historyView === "timeline"
        ? "搜索事件消息、模块或动作"
        : "搜索执行目标或标识";
    search.setAttribute("aria-label", search.placeholder);
    const origin = document.querySelector("#history-origin-filter");
    const options = historyOriginOptions();
    if (origin.length !== options.length
        || options.some((option, index) => origin.options[index].value !== option.value)) {
        origin.replaceChildren();
        appendHistorySelectOptions(origin, options, state.historyFilters.origin);
    }
    renderHistoryIssues();
    renderHistorySyncStatus();
    renderHistoryContent();
    if (recycle && !historyRecycle.payload && !historyRecycle.error) void loadHistoryRecycle();
}

/**
 * 绑定桌面侧栏的悬停、焦点与指针精度变化。
 *
 * 侧栏展开不是独立页面状态：指针离开、焦点离开、搜索有值、正在排序或设置弹窗打开
 * 都会阻止收起。所有延迟统一走 desktopSidebar.timer，确保只保留一个待执行状态。
 */
function bindDesktopSidebarControls() {
    const sidebar = document.querySelector("#sidebar");
    if (!sidebar) {
        return;
    }

    sidebar.addEventListener("pointerenter", () => {
        if (!desktopSidebar.active
            || !window.matchMedia(SIDEBAR_POINTER_QUERY).matches) {
            return;
        }
        desktopSidebar.pointerInside = true;
        scheduleDesktopSidebarExpansion();
    });
    // A direct move into the song list must not race the sidebar hover delay.
    sidebar.querySelector("#sidebar-music")?.addEventListener("pointerenter", (event) => {
        if (desktopSidebar.pointerInside && !desktopSidebar.expanded
            && (event.pointerType === "mouse" || event.pointerType === "pen")
            && document.documentElement.dataset.theme === CHRONICLE_THEME) {
            expandDesktopSidebarImmediately();
        }
    });
    sidebar.addEventListener("pointerleave", () => {
        if (!desktopSidebar.active) {
            return;
        }
        desktopSidebar.pointerInside = false;
        reconcileDesktopSidebar();
    });
    sidebar.addEventListener("focusin", () => {
        if (desktopSidebar.active) {
            expandDesktopSidebarImmediately();
        }
    });
    sidebar.addEventListener("focusout", () => {
        window.queueMicrotask(reconcileDesktopSidebar);
    });

    const pointerViewport = window.matchMedia(SIDEBAR_POINTER_QUERY);
    pointerViewport.addEventListener("change", () => {
        desktopSidebar.pointerInside = false;
        reconcileDesktopSidebar();
    });
}

/**
 * 根据当前视口在桌面图标态和移动抽屉态之间重置侧栏。
 */
function bindSidebarViewport() {
    const mobileViewport = window.matchMedia(MOBILE_NAV_QUERY);
    mobileViewport.addEventListener("change", (event) => {
        const sidebar = document.querySelector("#sidebar");
        if (event.matches) {
            deactivateDesktopSidebar();
            if (sidebar?.contains(document.activeElement)) {
                document.querySelector("#mobile-menu")?.focus({ preventScroll: true });
            }
            syncMobileSidebarAvailability();
            return;
        }
        closeMobileNav({ restoreFocus: false });
        activateDesktopSidebar();
    });

    if (mobileViewport.matches) {
        deactivateDesktopSidebar();
        syncMobileSidebarAvailability();
    } else {
        activateDesktopSidebar();
    }
}

function activateDesktopSidebar() {
    const sidebar = document.querySelector("#sidebar");
    if (!sidebar || !window.matchMedia(DESKTOP_SIDEBAR_QUERY).matches) {
        return;
    }
    desktopSidebar.active = true;
    desktopSidebar.pointerInside = false;
    setDesktopSidebarExpansion(false);
    refreshAllAiModuleActivities();
    sidebar.inert = false;
    sidebar.removeAttribute("aria-hidden");
}

// 切换到移动抽屉时必须清掉桌面侧栏的延迟和注意状态，避免旧定时器继续写桌面几何状态。
function deactivateDesktopSidebar() {
    clearDesktopSidebarTimer();
    clearSidebarAttention();
    desktopSidebar.active = false;
    desktopSidebar.pointerInside = false;
    desktopSidebar.expanded = false;
    const sidebar = document.querySelector("#sidebar");
    sidebar?.classList.remove("is-expanded");
    if (sidebar && !sidebar.classList.contains("is-open")) {
        sidebar.dataset.motionState = "collapsed";
        sidebar.dataset.motionPhase = "active";
    }
    refreshAllAiModuleActivities();
}

// 展开与收起共用同一个状态入口；结果气泡固定在侧栏可见右缘外侧并同步换位。
function setDesktopSidebarExpansion(expanded) {
    const sidebar = document.querySelector("#sidebar");
    if (!sidebar || !desktopSidebar.active) {
        return;
    }
    desktopSidebar.expanded = expanded;
    sidebar.classList.toggle("is-expanded", expanded);
    if (desktopSidebar.attentionTimer == null) {
        sidebar.dataset.motionState = expanded ? "expanded" : "collapsed";
    }
    sidebar.dataset.motionPhase = "active";
    positionAiModuleResults();
    sidebarNoticeController?.positionAll();
}

function expandDesktopSidebarImmediately() {
    if (!desktopSidebar.active) {
        return;
    }
    clearDesktopSidebarTimer();
    setDesktopSidebarExpansion(true);
}

function focusDesktopSidebarSearch() {
    const search = document.querySelector("#nav-search");
    if (!desktopSidebar.active) {
        return;
    }
    expandDesktopSidebarImmediately();
    search?.focus({ preventScroll: true });
}

function scheduleDesktopSidebarExpansion() {
    if (!desktopSidebar.active || desktopSidebar.expanded) {
        clearDesktopSidebarTimer();
        return;
    }
    scheduleDesktopSidebarTransition(
        () => setDesktopSidebarExpansion(true),
        SIDEBAR_EXPAND_DELAY_MS
    );
}

function desktopSidebarCollapseBlocked() {
    const sidebar = document.querySelector("#sidebar");
    const search = document.querySelector("#nav-search");
    const dialog = document.querySelector("#settings-dialog");
    return desktopSidebar.pointerInside
        || Boolean(sidebar?.contains(document.activeElement))
        || Boolean(search?.value.trim())
        || navigationDrag?.active === true
        || document.body.classList.contains("is-navigation-dragging")
        || sidebarNoticeController?.hasVisible() === true
        || dialog?.open === true;
}

function reconcileDesktopSidebar() {
    if (!desktopSidebar.active) {
        return;
    }
    if (desktopSidebarCollapseBlocked()) {
        clearDesktopSidebarTimer();
        return;
    }
    if (!desktopSidebar.expanded) {
        clearDesktopSidebarTimer();
        return;
    }
    scheduleDesktopSidebarTransition(
        collapseDesktopSidebarIfAllowed,
        SIDEBAR_COLLAPSE_DELAY_MS
    );
}

function collapseDesktopSidebarIfAllowed() {
    if (desktopSidebarCollapseBlocked()) {
        return;
    }
    setDesktopSidebarExpansion(false);
}

function reconcileDesktopSidebarForNoticeChange() {
    if (!desktopSidebar.active || !desktopSidebar.expanded) {
        return;
    }
    reconcileDesktopSidebar();
}

function scheduleDesktopSidebarTransition(callback, delay) {
    clearDesktopSidebarTimer();
    desktopSidebar.timer = window.setTimeout(() => {
        desktopSidebar.timer = null;
        callback();
    }, delay);
}

function clearDesktopSidebarTimer() {
    if (desktopSidebar.timer == null) {
        return;
    }
    window.clearTimeout(desktopSidebar.timer);
    desktopSidebar.timer = null;
}

function clearSidebarAttention() {
    if (desktopSidebar.attentionTimer == null) {
        return;
    }
    window.clearTimeout(desktopSidebar.attentionTimer);
    desktopSidebar.attentionTimer = null;
}

/**
 * 应用设置，但不重建设置面板或改变当前焦点。
 *
 * @param {object} settings 设置快照
 */
function applySettings(settings) {
    if (document.documentElement.dataset.motion !== settings.motion
        || document.documentElement.dataset.theme !== settings.theme) {
        chronicleViewTransition.cancel();
    }
    if (document.documentElement.dataset.motion !== settings.motion) {
        aiDialog?.cancelWorkspaceFlight();
    }
    document.documentElement.dataset.motion = settings.motion;
    aiDialog?.setIcon(settings.aiIcon);
    aiDialog?.setPanelWidth(settings.aiPanelWidth);
    syncSettingControls(settings);
    syncAiIconPreviews();
    // 首屏可能遇到主题改选或失败回退。只由最后一次选择结束等待，旧请求不能抢先放行。
    const isCurrentTheme = themeSelectionSequencer.begin();
    void applyThemeSelection(settings.theme, isCurrentTheme).catch((error) => {
        if (isCurrentTheme()) updateSettingsStatus(`主题应用失败：${errorMessage(error)}`);
    }).finally(() => {
        if (isCurrentTheme()) finishInitialTheme();
    });
    renderNavigation(document.querySelector("#nav-search")?.value ?? "");
    if (state.activeView === "overview" && document.querySelector("#module-card-grid")) {
        renderModuleCards();
    }
}

/**
 * 应用目录主题，并把实际生效主题回写到本地设置。
 *
 * ThemeManager 用请求代次阻止慢响应覆盖新选择；这里再次比对 settingsStore 的当前值，
 * 防止用户在一次异步主题切换期间又选择了其他主题。副作用：插入/移除主题样式和元信息，
 * 更新设置状态文本，必要时生成局部切换告警。
 *
 * @param {string} themeId 目标主题
 * @param {() => boolean} isCurrentTheme 判断本次应用是否仍是最新选择
 */
async function applyThemeSelection(themeId, isCurrentTheme) {
    const requested = String(themeId ?? "");
    updateSettingsStatus(requested ? "正在应用主题样式…" : "当前使用内置安全外观。");
    const theme = await themeManager.apply(requested);
    if (!isCurrentTheme() || settingsStore.getSnapshot().theme !== requested) {
        return;
    }
    applyThemeAiIcons(theme);
    const chronicleSelected = theme?.id === CHRONICLE_THEME;
    const overview = document.querySelector('#main-content [data-motion-scope="overview"]');
    if (state.activeView === "overview" && overview
        && overview.classList.contains("chronicle-workspace") !== chronicleSelected) {
        renderOverview();
        if (!chronicleSelected) void loadOverviewCounts();
    }
    if (!chronicleSelected) aiDialog?.leaveWorkspaceTheme();
    const patch = reconcileAppliedTheme(requested, theme);
    if (patch) {
        const actualId = patch.theme;
        const actualLabel = state.themes.find((item) => item.id === actualId)?.label || actualId;
        const message = actualId
            ? `请求的主题不可用，已应用“${actualLabel}”。`
            : "请求的主题不可用，已回退内置安全外观。";
        updateSettingsStatus(message);
        if (requested) {
            showThemeSwitchAlert(message);
        }
        settingsStore.update(patch);
        return;
    }
    if (theme && typeof theme.id === "string") {
        const label = state.themes.find((item) => item.id === theme.id)?.label || theme.id;
        updateSettingsStatus(`主题“${label}”已应用；目录变更需重启宿主后生效。`);
    } else if (!requested) {
        updateSettingsStatus("没有可用目录主题，当前使用内置安全外观。");
    } else if (state.themes.length > 0) {
        updateSettingsStatus("主题样式加载失败，已保留当前有效外观。");
    } else {
        updateSettingsStatus("没有可用目录主题，当前使用内置安全外观。");
    }
}

/**
 * 将当前主题的 AI 图标资源同步到 Dock 与设置预览。
 *
 * @param {object | null} theme 实际应用的主题详情
 * @returns {void}
 */
function applyThemeAiIcons(theme) {
    state.themeAiIconUrls = resolveThemeAiIconUrls(theme);
    aiDialog?.setIconAssets(state.themeAiIconUrls);
    syncAiIconPreviews();
}

/**
 * 用当前主题资源重绘设置页中的四个 AI 图标预览。
 *
 * @returns {void}
 */
function syncAiIconPreviews() {
    document.querySelectorAll("[data-ai-icon-preview]").forEach((preview) => {
        const iconId = preview.dataset.aiIconPreview;
        paintAiIcon(preview, iconId, {
            url: state.themeAiIconUrls[iconId],
            size: 20
        });
    });
}

/**
 * 更新设置弹窗专用状态文本。
 *
 * @param {string} message 消息
 */
function updateSettingsStatus(message) {
    if (document.querySelector("#settings-dialog")?.open
        && state.settingsSection !== "appearance") {
        return;
    }
    const status = document.querySelector("#settings-status");
    if (status) {
        status.textContent = message;
    }
}

/**
 * 仅在实际主题切换失败时创建局部告警。
 *
 * @param {string} message 消息
 */
function showThemeSwitchAlert(message) {
    const panel = document.querySelector("#settings-panel");
    if (!panel || state.settingsSection !== "appearance") {
        return;
    }
    let alert = document.querySelector("#theme-switch-alert");
    if (!alert || alert.parentElement !== panel) {
        alert = element("div", "theme-switch-alert");
        alert.id = "theme-switch-alert";
        alert.setAttribute("role", "alert");
        const header = panel.querySelector(".settings-panel__header");
        if (header) {
            header.after(alert);
        } else {
            panel.prepend(alert);
        }
    }
    alert.replaceChildren(
        element("strong", "", "主题切换未完成"),
        element("p", "", message)
    );
}

function clearThemeSwitchAlert() {
    document.querySelector("#theme-switch-alert")?.remove();
}

/**
 * 原地同步设置控件，避免表单重建导致焦点丢失。
 *
 * @param {object} settings 设置快照
 */
function syncSettingControls(settings) {
    document.querySelectorAll('#settings-panel input[name="theme"]').forEach((input) => {
        input.checked = input.value === settings.theme;
    });
    document.querySelectorAll('#settings-panel input[name="motion"]').forEach((input) => {
        input.checked = input.value === settings.motion;
    });
    document.querySelectorAll('#settings-panel input[name="aiIcon"]').forEach((input) => {
        input.checked = input.value === settings.aiIcon;
    });
    document.querySelectorAll("#settings-panel input[data-setting-key]").forEach((input) => {
        const key = input.dataset.settingKey;
        if (key === "notifications") {
            input.checked = settings.notifications;
        }
    });
}

/**
 * 更新本地服务和计划器状态。
 *
 * @param {unknown} error 连接错误
 */
function safeWorkspacePath() {
    return ".orderly-data/workspace";
}

function updateHealth(error = null) {
    const workspacePathNode = document.querySelector("#workspace-path");
    const planner = document.querySelector("#planner-badge");
    const online = !error && String(state.health?.status ?? "").toUpperCase() === "UP";
    if (workspacePathNode) {
        workspacePathNode.textContent = online ? safeWorkspacePath() : "工作区暂不可用";
        workspacePathNode.classList.toggle("typography-path", online);
    }
    if (planner) {
        const plannerStatus = String(state.health?.planner ?? "LOCAL_RULES").toUpperCase();
        planner.textContent = plannerStatus === "LOCAL_RULES"
            ? "本地规则计划器 · 未连接外部模型"
            : `${String(state.health?.planner ?? "计划器状态未知")} · 外部模型连接状态未声明`;
    }
}

function syncExitTrigger() {
    const button = document.querySelector("#exit-orderly");
    if (!button) {
        return;
    }
    button.disabled = state.executing || state.shutdownRequested;
    button.setAttribute("aria-busy", state.shutdownRequested ? "true" : "false");
    button.title = state.shutdownRequested
        ? "归序正在退出"
        : state.executing
            ? "执行中的任务完成后再退出"
            : "退出归序并停止本地服务";
}

/**
 * 请求宿主安全退出。
 *
 * 前端只负责确认和状态提示；执行互锁、审计和进程退出由宿主保证。宿主接受请求后，
 * start.ps1 会检测 Java 退出并清理 AI 服务与后台模块构建器。
 *
 * @returns {Promise<void>}
 */
async function requestHostShutdown() {
    if (state.shutdownRequested) {
        return;
    }
    if (state.executing) {
        toast("当前仍有 Action 或计划正在执行，完成后再退出。", { error: true });
        return;
    }
    const pendingBuilds = pendingModuleBuilds(state.moduleBuilds, state.modules)
        .filter((entry) => ["QUEUED", "BUILDING", "READY"].includes(entry.status));
    const buildNotice = pendingBuilds.length > 0
        ? `后台仍有 ${pendingBuilds.length} 个模块未完成构建，退出后将在下次启动时继续。\n`
        : "";
    if (!window.confirm(
        `退出归序将停止 Java 宿主、AI 服务和后台模块构建。\n${buildNotice}确认退出？`
    )) {
        return;
    }

    // 只有正式窗口在受信任主文档注入此单一能力；浏览器保持原 HTTP 退出。
    // 原生端负责去重及确认失败后的恢复，不把页面永久置于 stopping。
    if (typeof window.orderlyRequestDesktopExit === "function") {
        window.orderlyRequestDesktopExit();
        return;
    }
    state.shutdownRequested = true;
    syncExitTrigger();
    document.querySelector(".app-shell")?.setAttribute("data-host-state", "stopping");
    setSettingsStatus("正在停止本地宿主与相关进程…");
    toast("正在退出归序，本地服务停止后此页面将无法继续操作。");
    try {
        const response = await api.shutdownHost();
        const message = response?.message || "正在停止本地宿主与相关进程";
        setSettingsStatus(message);
        toast(message);
    } catch (error) {
        state.shutdownRequested = false;
        document.querySelector(".app-shell")?.removeAttribute("data-host-state");
        syncExitTrigger();
        const message = `退出失败：${errorMessage(error)}`;
        setSettingsStatus(message, { error: true });
        toast(message, { error: true });
    }
}

/**
 * 渲染侧边栏导航，并应用搜索和模块显示偏好。
 *
 * @param {string} query 搜索词
 */
function renderNavigation(query = "") {
    cancelNavigationDrag();
    const container = document.querySelector("#primary-nav");
    if (!container) {
        return;
    }
    const normalizedQuery = String(query).trim().toLocaleLowerCase("zh-CN");
    const moduleItems = sortModules(state.modules, state.modulePreferences.sidebarOrder)
        .filter(isModuleVisible)
        .map((module) => moduleNavigationItem(module));
    const buildItems = pendingModuleBuilds(state.moduleBuilds, state.modules)
        .map((entry) => moduleBuildNavigationItem(entry));
    const sections = [
        {
            ...NAV_SECTIONS[0],
            items: [...NAV_SECTIONS[0].items, ...moduleItems, ...buildItems]
        },
        NAV_SECTIONS[1]
    ];
    container.replaceChildren();

    sections.forEach((section) => {
        const visibleItems = section.items.filter((item) => {
            const haystack = `${item.label} ${item.caption} ${item.buildStatus ?? ""}`
                .toLocaleLowerCase("zh-CN");
            return !normalizedQuery || haystack.includes(normalizedQuery);
        });
        if (!visibleItems.length) {
            return;
        }

        const group = element("section", "nav-group");
        group.append(element("h2", "nav-group__label", section.label));
        const list = element("div", "nav-list");
        visibleItems.forEach((item) => {
            const button = element(
                "button",
                `nav-item${state.activeView === item.id ? " is-active" : ""}`
            );
            button.type = "button";
            button.dataset.view = item.id;
            button.setAttribute(
                "aria-label",
                `${item.label}，${item.caption}`
            );
            if (state.activeView === item.id) {
                button.setAttribute("aria-current", "page");
            }
            if (item.moduleId) {
                button.classList.add("nav-item--module");
                button.dataset.moduleId = item.moduleId;
                button.title = "长按拖动调整顺序；Alt+↑/↓ 也可排序";
                button.setAttribute("aria-keyshortcuts", "Alt+ArrowUp Alt+ArrowDown");
            }
            if (item.buildSource) {
                button.classList.add("nav-item--build");
                button.dataset.buildStatus = item.buildStatus;
                button.title = `${item.caption}；${moduleBuildStatusLabel(item.buildStatus)}`;
            }
            const iconNode = element("span", "nav-icon");
            paintModuleIconNode(
                iconNode,
                item.icon,
                item.moduleId,
                item.iconAssets,
                18
            );
            button.append(iconNode);
            if (item.moduleId) {
                const handle = element("span", "nav-drag-handle", "⋮");
                handle.setAttribute("aria-hidden", "true");
                button.prepend(handle);
            }
            const copy = element("span", "nav-copy");
            copy.append(element("strong", "", item.label));
            if (item.buildSource) {
                copy.append(element(
                    "small",
                    "nav-build-state",
                    moduleBuildStatusLabel(item.buildStatus)
                ));
            }
            button.append(copy);
            if (item.moduleId) {
                syncAiModuleActivity(button, item.moduleId);
            }
            button.addEventListener("click", (event) => {
                if (performance.now() < suppressNavigationClickUntil) {
                    event.preventDefault();
                    return;
                }
                if (item.buildSource) {
                    void openModuleBuild(item.buildSource, { focusView: event.detail === 0 });
                } else {
                    void navigate(item.id, { focusView: event.detail === 0 });
                }
            });
            if (item.moduleId) {
                button.addEventListener("pointerdown", (event) => {
                    beginNavigationDrag(event, button, item.moduleId);
                });
                // 键盘排序只交换可见模块在宿主顺序中的相对位置，隐藏模块的槽位保持不变。
                button.addEventListener("keydown", (event) => {
                    if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
                    event.preventDefault();
                    changeSidebarModuleOrder(item.moduleId, event.key === "ArrowUp" ? -1 : 1);
                });
            }
            list.append(button);
        });
        group.append(list);
        if (section.id === "workspace"
            && state.modules.length === 0
            && buildItems.length === 0) {
            group.append(element("p", "empty-state empty-state--nav", "尚未安装功能模块"));
        }
        container.append(group);
    });

    if (!container.childElementCount) {
        container.append(element("p", "empty-state", "没有匹配的功能"));
    }
    sidebarNoticeController?.positionAll();
}

function beginNavigationDrag(event, button, moduleId) {
    if (event.button !== 0 || event.isPrimary === false || button.disabled) return;
    cancelNavigationDrag();
    suppressNavigationClickUntil = 0;
    navigationDrag = {
        active: false,
        after: false,
        element: button,
        moduleId,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        targetId: null
    };
    navigationHoldTimer = window.setTimeout(activateNavigationDrag, NAV_DRAG_HOLD_MS);
}

// 长按超过阈值后才进入排序态；按住期间的移动超过容差会取消长按，从而保留普通点击。
function activateNavigationDrag() {
    navigationHoldTimer = null;
    if (!navigationDrag) return;
    navigationDrag.active = true;
    expandDesktopSidebarImmediately();
    navigationDrag.element.classList.add("is-nav-dragging");
    document.body.classList.add("is-navigation-dragging");
    try {
        navigationDrag.element.setPointerCapture(navigationDrag.pointerId);
    } catch {
        // 某些浏览器不支持指针捕获时仍可通过文档级 pointermove 完成排序。
    }
    const status = document.querySelector("#navigation-order-status");
    if (status) status.textContent = "正在调整模块顺序。";
}

function moveNavigationDrag(event) {
    if (!navigationDrag || event.pointerId !== navigationDrag.pointerId) return;
    const distance = Math.hypot(
        event.clientX - navigationDrag.startX,
        event.clientY - navigationDrag.startY
    );
    if (!navigationDrag.active) {
        if (distance > NAV_DRAG_MOVE_TOLERANCE) cancelNavigationDrag();
        return;
    }

    event.preventDefault();
    autoScrollNavigation(event.clientY);
    clearNavigationDropTargets();
    const target = document.elementFromPoint(event.clientX, event.clientY)
        ?.closest(".nav-item--module[data-module-id]");
    if (!target || target.dataset.moduleId === navigationDrag.moduleId) {
        navigationDrag.targetId = null;
        return;
    }
    const rect = target.getBoundingClientRect();
    navigationDrag.targetId = target.dataset.moduleId;
    navigationDrag.after = event.clientY > rect.top + (rect.height / 2);
    target.classList.add(navigationDrag.after ? "is-drop-after" : "is-drop-before");
}

function finishNavigationDrag(event) {
    if (!navigationDrag || event.pointerId !== navigationDrag.pointerId) return;
    if (!navigationDrag.active) {
        cancelNavigationDrag();
        return;
    }

    event.preventDefault();
    const { after, moduleId, targetId } = navigationDrag;
    const ids = state.modulePreferences.sidebarOrder;
    clearNavigationDrag();
    suppressNavigationClickUntil = performance.now() + 400;
    if (!targetId || targetId === moduleId) return;
    const reordered = reorderRelative(ids, moduleId, targetId, after);
    persistSidebarModuleOrder(reordered, "侧边栏模块顺序已更新。");
}

function cancelNavigationDrag(event) {
    if (event?.pointerId != null
        && navigationDrag
        && event.pointerId !== navigationDrag.pointerId) {
        return;
    }
    clearNavigationDrag();
}

// 排序可能由 pointerup、pointercancel、重渲染或页面隐藏结束，因此清理必须幂等，
// 并同时撤销指针捕获、drop 标记、全局拖动态与侧栏收起判定。
function clearNavigationDrag() {
    if (navigationHoldTimer != null) {
        window.clearTimeout(navigationHoldTimer);
        navigationHoldTimer = null;
    }
    clearNavigationDropTargets();
    if (navigationDrag) {
        navigationDrag.element.classList.remove("is-nav-dragging");
        try {
            navigationDrag.element.releasePointerCapture(navigationDrag.pointerId);
        } catch {
            // 指针已释放或浏览器不支持捕获时无后续处理。
        }
    }
    document.body.classList.remove("is-navigation-dragging");
    navigationDrag = null;
    reconcileDesktopSidebar();
}

function clearNavigationDropTargets() {
    document.querySelectorAll(".nav-item.is-drop-before, .nav-item.is-drop-after")
        .forEach((node) => node.classList.remove("is-drop-before", "is-drop-after"));
}

function autoScrollNavigation(clientY) {
    const scroller = document.querySelector(".sidebar-scroll");
    if (!scroller) return;
    const rect = scroller.getBoundingClientRect();
    const edge = 36;
    if (clientY < rect.top + edge) {
        scroller.scrollTop = Math.max(0, scroller.scrollTop - 14);
    } else if (clientY > rect.bottom - edge) {
        scroller.scrollTop += 14;
    }
}

function changeSidebarModuleOrder(moduleId, offset) {
    const orderIds = state.modulePreferences.sidebarOrder;
    const visibleIds = [...document.querySelectorAll(".nav-item--module[data-module-id]")]
        .map((node) => node.dataset.moduleId)
        .filter(Boolean);
    const ids = moveVisibleModuleOrder(
        orderIds,
        visibleIds,
        moduleId,
        offset
    );
    if (ids.length === orderIds.length && ids.every((id, index) => id === orderIds[index])) {
        return;
    }
    persistSidebarModuleOrder(ids, offset < 0 ? "模块已上移。" : "模块已下移。");
}

function persistSidebarModuleOrder(sidebarModuleOrderIds, message) {
    const previous = state.modulePreferences;
    const next = reconcileModulePreferences(state.modules, {
        ...previous,
        sidebarOrder: sidebarModuleOrderIds
    });
    state.modulePreferences = next;
    renderNavigation(document.querySelector("#nav-search")?.value ?? "");
    const status = document.querySelector("#navigation-order-status");
    if (status) status.textContent = message;
    // 先乐观更新以保持拖动反馈；只有最后一次保存失败才回滚，避免较慢的旧请求覆盖新顺序。
    const generation = ++sidebarOrderRequestGeneration;
    void api.saveSidebarModuleOrder(next.sidebarOrder).catch((error) => {
        if (generation !== sidebarOrderRequestGeneration) {
            return;
        }
        state.modulePreferences = previous;
        renderNavigation(document.querySelector("#nav-search")?.value ?? "");
        toast(`侧边栏顺序保存失败：${errorMessage(error)}`, { error: true });
    });
}

/**
 * 把模块契约转换为导航项。未知模块不需要新增前端分支。
 *
 * @param {object} module 模块契约
 * @returns {object} 导航项
 */
function moduleNavigationItem(module) {
    const ui = state.moduleUi[module.moduleId];
    return {
        id: ui?.view.id ?? `module:${module.moduleId}`,
        label: module.title || module.moduleId,
        caption: ui?.view.caption ?? module.description ?? "扩展模块",
        icon: ui?.view.icon ?? "modules",
        iconAssets: ui?.icons ?? Object.freeze({}),
        moduleId: module.moduleId
    };
}

/**
 * 将模块图标绘制到既有容器；无模块归属时只使用框架内置图标。
 *
 * @param {HTMLElement} element 图标容器
 * @param {string} iconName 清单图标 ID
 * @param {string} [moduleId] 模块 ID
 * @param {Readonly<Record<string, string>>} [icons] 模块本地图标映射
 * @param {number} [size] 图标尺寸
 * @returns {void}
 */
function paintModuleIconNode(
    element,
    iconName,
    moduleId = "",
    icons = Object.freeze({}),
    size = 18
) {
    paintModuleIcon(element, iconName, {
        icons,
        assetUrl: moduleId
            ? (asset) => api.moduleAssetUrl(moduleId, asset)
            : null,
        size
    });
}

function moduleBuildNavigationItem(entry) {
    return {
        id: buildViewId(entry.sourceName),
        label: entry.title,
        caption: `${entry.caption} · ${moduleBuildStatusLabel(entry.status)}`,
        icon: entry.icon,
        buildSource: entry.sourceName,
        buildStatus: entry.status
    };
}

function moduleForView(view) {
    if (view === "overview" || view === "history") {
        return null;
    }
    return state.modules.find((module) =>
        isModuleVisible(module) && moduleNavigationItem(module).id === view) ?? null;
}

function clearAiModuleActivityTimers(activity) {
    if (activity?.resultTimer != null) {
        window.clearTimeout(activity.resultTimer);
        activity.resultTimer = null;
    }
    if (activity?.exitTimer != null) {
        window.clearTimeout(activity.exitTimer);
        activity.exitTimer = null;
    }
}

/**
 * 将 AI 模块调用事件投影为导航行内的短时状态。
 *
 * <p>运行中状态会保留到同一模块的该步骤结束；成功或失败结果停留约三秒后移除。
 * 同一模块并行调用时，只有全部运行中的步骤结束后才显示最终结果。</p>
 *
 * @param {{phase?: string, moduleId?: string, stepId?: string, status?: string}} input 调用状态
 * @returns {void}
 */
function applyAiModuleActivity(input) {
    const phase = String(input?.phase ?? "").trim().toLowerCase();
    if (phase === "reset") {
        aiModuleActivities.forEach(clearAiModuleActivityTimers);
        aiModuleActivities.clear();
        document.querySelector("#nav-ai-result-layer")?.replaceChildren();
        refreshAllAiModuleActivities();
        return;
    }

    const moduleId = String(input?.moduleId ?? "").trim();
    if (!moduleId || !["running", "success", "failure", "settled"].includes(phase)) {
        return;
    }
    const activity = aiModuleActivities.get(moduleId) ?? {
        phase: "",
        running: new Set(),
        resultTimer: null,
        exitTimer: null
    };
    if (phase === "running") {
        clearAiModuleActivityTimers(activity);
        activity.running.add(
            String(input?.stepId ?? "").trim() || AI_ANONYMOUS_STEP
        );
        activity.phase = "running";
        aiModuleActivities.set(moduleId, activity);
        refreshAiModuleActivity(moduleId);
        return;
    }

    const stepId = String(input?.stepId ?? "").trim();
    if (stepId) {
        if (!activity.running.delete(stepId)) {
            activity.running.delete(AI_ANONYMOUS_STEP);
        }
    } else {
        activity.running.clear();
    }
    if (activity.running.size > 0) {
        activity.phase = "running";
        aiModuleActivities.set(moduleId, activity);
        refreshAiModuleActivity(moduleId);
        return;
    }

    clearAiModuleActivityTimers(activity);
    if (phase === "settled") {
        aiModuleActivities.delete(moduleId);
        refreshAiModuleActivity(moduleId);
        return;
    }
    activity.phase = phase;
    aiModuleActivities.set(moduleId, activity);
    refreshAiModuleActivity(moduleId);
    activity.resultTimer = window.setTimeout(() => {
        activity.resultTimer = null;
        activity.phase = "leaving";
        leaveAiModuleResult(moduleId, activity);
    }, AI_MODULE_RESULT_HOLD_MS);
}

/** 在原气泡上淡出，不重建已播报的状态，也不让旧退场事件清除新调用。 */
function leaveAiModuleResult(moduleId, activity) {
    const result = [...document.querySelectorAll(
        "#nav-ai-result-layer .nav-ai-result, .nav-item--module[data-module-id] .nav-ai-result"
    )].find((node) => node.dataset.moduleId === moduleId);
    const finish = () => {
        if (aiModuleActivities.get(moduleId) !== activity || activity.phase !== "leaving") return;
        clearAiModuleActivityTimers(activity);
        aiModuleActivities.delete(moduleId);
        refreshAiModuleActivity(moduleId);
    };
    if (!result || document.documentElement.dataset.motion === "none") {
        finish();
        return;
    }
    const fallback = window.setTimeout(finish, AI_MODULE_RESULT_EXIT_MS);
    activity.exitTimer = fallback;
    const onFade = (event) => {
        if (event.target === result && event.propertyName === "opacity" && activity.exitTimer === fallback) {
            finish();
        }
    };
    result.addEventListener("transitionend", onFade);
    result.addEventListener("transitioncancel", onFade);
    result.classList.add("is-leaving");
}

function refreshAiModuleActivity(moduleId) {
    const id = String(moduleId ?? "").trim();
    if (!id) {
        return;
    }
    removeAiModuleResult(id);
    document.querySelectorAll(".nav-item--module[data-module-id]")
        .forEach((button) => {
            if (button.dataset.moduleId !== id) {
                return;
            }
            syncAiModuleActivity(button, id);
        });
}

/**
 * 从固定结果层移除指定模块的气泡。
 *
 * @param {string} moduleId 模块 id
 * @returns {void}
 */
function removeAiModuleResult(moduleId) {
    document.querySelectorAll("#nav-ai-result-layer .nav-ai-result")
        .forEach((result) => {
            if (result.dataset.moduleId === moduleId) {
                result.remove();
            }
        });
}

/**
 * 把结果气泡定位到侧栏当前可见右缘之外，并以对应导航按钮垂直居中。
 *
 * @param {HTMLElement} result 结果气泡
 * @param {HTMLElement} button 模块导航按钮
 * @returns {boolean} 是否已定位到桌面固定层
 */
function positionAiModuleResult(result, button) {
    if (!result || !button?.isConnected
        || !window.matchMedia(DESKTOP_SIDEBAR_QUERY).matches) {
        return false;
    }
    const sidebar = document.querySelector("#sidebar");
    if (!sidebar) {
        return false;
    }
    const sidebarRect = sidebar.getBoundingClientRect();
    const rootStyle = getComputedStyle(document.documentElement);
    const collapsedWidth = Number.parseFloat(rootStyle.getPropertyValue("--sidebar-width"))
        || sidebarRect.width;
    const gap = Number.parseFloat(rootStyle.getPropertyValue("--space-2")) || 8;
    const visibleRight = sidebar.classList.contains("is-expanded")
        ? sidebarRect.right
        : Math.min(sidebarRect.right, sidebarRect.left + collapsedWidth);
    const buttonRect = button.getBoundingClientRect();
    result.style.left = `${visibleRight + gap}px`;
    result.style.top = `${buttonRect.top + buttonRect.height / 2}px`;
    return true;
}

function positionAiModuleResults() {
    document.querySelectorAll("#nav-ai-result-layer .nav-ai-result")
        .forEach((result) => {
            const button = [...document.querySelectorAll(".nav-item--module[data-module-id]")]
                .find((node) => node.dataset.moduleId === result.dataset.moduleId);
            if (!button || !positionAiModuleResult(result, button)) {
                result.remove();
            }
        });
}

function refreshAllAiModuleActivities() {
    document.querySelectorAll(".nav-item--module[data-module-id]")
        .forEach((button) => syncAiModuleActivity(button, button.dataset.moduleId));
}

function bindAiModuleResultLayer() {
    if (aiModuleResultLayerBound) {
        return;
    }
    aiModuleResultLayerBound = true;
    const reposition = () => positionAiModuleResults();
    window.addEventListener("resize", reposition, { passive: true });
    document.querySelector(".sidebar-scroll")?.addEventListener("scroll", reposition, { passive: true });
    window.matchMedia(DESKTOP_SIDEBAR_QUERY).addEventListener?.("change", () => {
        refreshAllAiModuleActivities();
    });
}

/**
 * 同步 AI 调用进度与结果标记。
 *
 * <p>运行进度仍留在导航行内；桌面结果气泡进入固定层，避免被侧栏 clip-path 裁切并贴近侧栏右缘。</p>
 *
 * @param {HTMLElement} button 模块导航按钮
 * @param {string} moduleId 模块 id
 * @returns {void}
 */
function syncAiModuleActivity(button, moduleId) {
    if (!button || !moduleId) {
        return;
    }
    const activity = aiModuleActivities.get(moduleId);
    const progressNode = button.querySelector(".nav-ai-progress");
    if (activity?.phase === "running" && progressNode) return;
    progressNode?.remove();
    button.querySelector(".nav-ai-result")?.remove();
    removeAiModuleResult(moduleId);
    if (!activity) {
        button.removeAttribute("data-ai-activity");
        return;
    }
    button.dataset.aiActivity = activity.phase;
    const moduleLabel = button.querySelector(".nav-copy strong")?.textContent?.trim() || "模块";
    if (activity.phase === "running") {
        const progress = element("span", "nav-ai-progress");
        progress.setAttribute("role", "progressbar");
        progress.setAttribute("aria-label", `AI 正在调用${moduleLabel}`);
        button.append(progress);
        return;
    }
    if (!["success", "failure"].includes(activity.phase)) {
        return;
    }
    const successful = activity.phase === "success";
    const result = element("span", "nav-ai-result");
    const iconNode = element("span", "nav-ai-result__icon");
    const label = successful
        ? `AI 调用${moduleLabel}成功`
        : `AI 调用${moduleLabel}失败`;
    iconNode.innerHTML = icon(successful ? "check-plain" : "close", 12);
    result.append(iconNode, element("span", "sr-only", label));
    result.setAttribute("role", "status");
    result.setAttribute("aria-live", "polite");
    result.dataset.phase = successful ? "success" : "failure";
    result.dataset.moduleId = moduleId;
    if (positionAiModuleResult(result, button)) {
        bindAiModuleResultLayer();
        document.querySelector("#nav-ai-result-layer")?.append(result);
        return;
    }
    button.append(result);
}

/**
 * 切换主视图。
 *
 * @param {string} view 视图名
 * @param {{focusView?: boolean}} options 焦点配置
 */
async function navigate(view, { focusView = false, recycleEntryId = "", referenceId = "" } = {}) {
    chronicleViewTransition.cancel();
    const isCurrent = navigationSequencer.begin();
    const previousView = state.activeView;
    state.activeView = view;
    closeMobileNav();
    renderNavigation(document.querySelector("#nav-search")?.value ?? "");
    const selectedModule = moduleForView(view);
    const buildSource = buildViewSource(view);
    const buildEntry = buildSource ? pendingBuildEntry(buildSource) : null;
    const labels = {
        overview: "总览",
        history: "历史记录"
    };
    const viewTitle = selectedModule?.title ?? buildEntry?.title ?? labels[view] ?? "模块";
    const mobileTitle = document.querySelector("#mobile-view-title");
    if (mobileTitle) {
        mobileTitle.textContent = viewTitle;
    }

    // 只让首次总览保留原加载页。侧栏仍可导航，迟到的主题不得把用户带回首页。
    if (view === "overview" && overviewOpeningEntrancePending) {
        await initialThemeReady;
        if (!isCurrent()) return;
    }
    const main = document.querySelector("#main-content");
    if (!main) {
        return;
    }
    const update = async () => {
        if (!isCurrent()) return;
        aiDialog?.setWorkspace(null, { animate: view !== "overview" });
        main.removeAttribute("data-chronicle-view-presented");
        main.dataset.motionState = "loading";
        main.dataset.motionPhase = "active";
        main.innerHTML = `
            <section class="loading-panel" aria-live="polite">
                <span class="loading-orbit" aria-hidden="true"></span>
                <h1>正在读取本地状态</h1>
                <p>加载 ${selectedModule?.title ?? labels[view] ?? "工作台"}…</p>
            </section>
        `;

        try {
            if (view === "history") {
                await loadHistory({ isCurrent });
            } else if (selectedModule) {
                await mountModule(selectedModule, isCurrent, recycleEntryId, referenceId);
            } else if (buildSource) {
                renderModuleBuildView(buildSource);
            } else {
                await loadOverview(isCurrent, { transferBall: previousView !== "overview" });
            }
        } catch (error) {
            if (!isCurrent()) return;
            renderLoadError(error);
        }
        if (!isCurrent()) return;
        main.dataset.motionState = "view-change";
        main.dataset.motionPhase = "active";
        if (focusView && (!main.querySelector(".chronicle-workspace")
            || window.matchMedia("(max-width: 820px)").matches)) {
            focusViewHeading();
        }
    };
    if (view !== previousView && main.dataset.motionState !== "loading") {
        await chronicleViewTransition.run(main, update);
    } else {
        await update();
    }
}

/**
 * 将键盘导航后的焦点收窄到当前视图标题，避免整块主内容出现全屏焦点轮廓。
 */
function focusViewHeading() {
    const main = document.querySelector("#main-content");
    if (!main) {
        return;
    }
    const heading = main.querySelector("h1, h2, [role='heading']");
    if (heading && !heading.hasAttribute("tabindex")) {
        heading.setAttribute("tabindex", "-1");
    }
    (heading ?? main).focus({ preventScroll: true });
}

/**
 * 渲染通用加载错误。
 *
 * @param {unknown} error 错误
 */
function renderLoadError(error) {
    const main = document.querySelector("#main-content");
    if (!main) {
        return;
    }
    aiDialog?.setWorkspace(null);
    main.dataset.motionState = "error";
    main.dataset.motionPhase = "active";
    const panel = element("section", "panel");
    panel.append(
        element("p", "eyebrow", "LOCAL SERVICE"),
        element("h1", "", "本地数据暂时不可用"),
        element("p", "", errorMessage(error)),
        element("p", "muted", "请确认 Java 宿主运行在 127.0.0.1:8080，然后刷新页面。")
    );
    main.replaceChildren(panel);
}

/**
 * 从模块 JAR 加载并挂载自有视图。
 *
 * 样式和动态 import 完成前保留加载页，避免主内容区短暂变成空容器。每次切换仍建立
 * 独立视图并把有限宿主能力作为 context 注入；任一失败只替换当前模块容器，不污染
 * 其他模块或框架级计划/历史状态。
 *
 * 副作用：向 DOM 添加模块样式和视图，执行受信任的模块脚本，并注册该脚本声明的监听器。
 *
 * @param {object} module 模块契约
 * @param {() => boolean} isCurrent 当前导航令牌是否仍然有效
 * @returns {Promise<void>}
 */
async function mountModule(module, isCurrent = () => true, recycleEntryId = "", referenceId = "") {
    const ui = state.moduleUi[module.moduleId];
    if (!ui) {
        if (isCurrent()) {
            renderGenericModule(module, state.moduleErrors[module.moduleId] || "模块未提供 UI 清单");
        }
        return;
    }
    const main = document.querySelector("#main-content");
    if (!main) return;

    const view = element("div", "view-stack module-view");
    view.dataset.moduleView = module.moduleId;
    const root = element("div", "module-view__root");
    root.id = `module-view-${module.moduleId}`;
    root.dataset.motionNode = ui.view.id;
    root.dataset.motionScope = ui.view.id;
    root.dataset.motionState = "ready";
    root.dataset.motionPhase = "active";
    view.append(root);

    try {
        const styleUrl = `${api.moduleAssetUrl(module.moduleId, ui.style)}?v=${state.moduleAssetVersion}`;
        await loadModuleStyle(module, styleUrl);
        if (!isCurrent()) return;
        const scriptUrl = `${api.moduleAssetUrl(module.moduleId, ui.script)}?v=${state.moduleAssetVersion}`;
        const moduleScript = await import(scriptUrl);
        if (!isCurrent()) return;
        if (typeof moduleScript.default !== "function") {
            throw new TypeError("模块 UI 必须默认导出 mount 函数");
        }
        main.replaceChildren(view);
        const contextElement = motionPreviewMode() ? motionTracedElement : element;
        const baseContext = {
            module,
            ui,
            recycleEntryId,
            referenceId,
            openReference: (moduleId, id) => {
                const target = state.modules.find((entry) => entry.moduleId === moduleId && isModuleVisible(entry));
                if (!isCurrent() || !target || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) {
                    throw new Error("关联的模块或资料不可用。");
                }
                return navigate(moduleNavigationItem(target).id, { referenceId: id, focusView: true });
            },
            moduleCatalog: state.modules.map((entry) => ({ ...entry })),
            themeCatalog: state.themes.map((entry) => ({ ...entry })),
            listMotionScopes: () => [...document.querySelectorAll("[data-motion-scope]")]
                .map((node) => ({
                    scope: node.getAttribute("data-motion-scope") ?? "",
                    state: node.getAttribute("data-motion-state") ?? "",
                    phase: node.getAttribute("data-motion-phase") ?? ""
                }))
                .filter((entry, index, entries) =>
                    entry.scope
                    && entries.findIndex((candidate) =>
                        candidate.scope === entry.scope
                        && candidate.state === entry.state
                        && candidate.phase === entry.phase) === index),
            query: (queryId, parameters = {}) => api.queryModule(
                module.moduleId,
                queryId,
                parameters
            ),
            fileRoots: {
                list: (options) => api.getFileRoots(options),
                authorize: (path, label, allowWrite, allowDelete, options) =>
                    api.authorizeFileRoot(
                        path,
                        label,
                        allowWrite,
                        allowDelete,
                        options
                    ),
                persist: (rootId, options) => api.persistFileRoot(rootId, options),
                revoke: (rootId, options) => api.revokeFileRoot(rootId, options),
                grantRead: (rootId, path, purpose, options) =>
                    api.grantFileRead(rootId, path, purpose, options)
            },
            fileVolumes: {
                list: (options) => api.getFileVolumes(options),
                openReadOnly: (volumeId, options) => api.openFileVolume(volumeId, options),
                authorizeReadOnly: (volumeId, options) =>
                    api.authorizeFileVolume(volumeId, options)
            },
            localRules: (id, operation, planId) => api.localRules(module.moduleId, id, operation, planId),
            localTextScopes: (update) => api.localTextScopes(module.moduleId, update),
            originals: {
                preview: (actionId, args) => api.previewOriginalTransfer({
                    moduleId: module.moduleId, actionId, arguments: args
                }),
                confirm: (token) => api.confirmOriginalTransfer(token)
            },
            fileBrowser: {
                cancelScan: (scanId) => api.cancelFileBrowserScan(scanId),
                prepareMutation: (request) => api.prepareFileBrowserMutation({ ...request, moduleId: module.moduleId }),
                commitMutation: (token, name) => api.commitFileBrowserMutation(token, name),
                getLocation: (options) => api.getFileBrowserLocation(options),
                saveLocation: (volumeId, path, options) =>
                    api.saveFileBrowserLocation(volumeId, path, options),
                clearLocation: (options) => api.clearFileBrowserLocation(options),
                getShortcuts: (options) => api.getFileBrowserShortcuts(options),
                saveShortcuts: (shortcuts, options) => api.saveFileBrowserShortcuts(shortcuts, options)
            },
            aiRiskPolicy: {
                get: (options) => api.getModuleAiRiskLevel(module.moduleId, options),
                set: (actionAiRiskLevel, options) =>
                    api.setModuleAiRiskLevel(module.moduleId, actionAiRiskLevel, options)
            },
            executeAction: (actionId, argumentsValue = {}, confirmed = true, options) =>
                api.executeModuleAction(
                    module.moduleId,
                    actionId,
                    argumentsValue,
                    confirmed,
                    options
                ),
            saveSettings: (values) =>
                systemAdminApi.saveModuleSettings(module.moduleId, values),
            refreshAiSettings: async () => {
                const settings = await api.getAiSettings().catch(() => null);
                if (!settings) return;
                state.aiSettings = normalizeAiSettings(settings);
                state.aiSettingsError = "";
                aiDialog?.setAiSettings?.(state.aiSettings);
            },
            isAiConfigured: async () => {
                const settings = await api.getAiSettings();
                return settings?.configured === true;
            },
            summarizeModuleData: (storagePath, options) =>
                api.summarizeModuleData(module.moduleId, storagePath, options),
            analyzeModuleRelations: (requestValue, options) =>
                api.analyzeModuleRelations(module.moduleId, requestValue, options),
            moduleDataUrl: (relativePath) => api.moduleDataUrl(module.moduleId, relativePath),
            stageModuleUpload: (requestValue, file, options = {}) =>
                api.stageModuleUpload(module.moduleId, requestValue, file, options),
            cleanupModuleUpload: (uploadPath, options = {}) =>
                api.cleanupModuleUpload(module.moduleId, uploadPath, options),
            moduleAssetUrl: (assetId) => {
                const asset = ui.assets?.[String(assetId ?? "")];
                if (!asset) {
                    throw new TypeError(`模块图片资源未登记：${assetId}`);
                }
                return `${api.moduleAssetUrl(module.moduleId, asset)}?v=${state.moduleAssetVersion}`;
            },
            sidebarNotice: Object.freeze({
                show: (options) => {
                    if (!sidebarNoticeController) {
                        throw new TypeError("侧栏通知尚未初始化");
                    }
                    return sidebarNoticeController.show(module, options);
                },
                dismiss: (key) => sidebarNoticeController?.dismiss(module.moduleId, key)
            }),
            executeActionWithFile: (actionId, argumentsValue, file, confirmed = true, options = {}) =>
                api.executeModuleActionWithFile(
                    module.moduleId,
                    actionId,
                    argumentsValue,
                    file,
                    confirmed,
                    options
                ),
            element: contextElement,
            icon,
            moduleIcon: (iconId, size = 18) => {
                const node = element("span", "module-inline-icon");
                paintModuleIconNode(
                    node,
                    iconId,
                    module.moduleId,
                    ui.icons,
                    size
                );
                return node;
            },
            openSettings: (section = "") => openSettings(section),
            toast,
            fillCommand,
            formatDate,
            subscribeEvents: subscribeFrameworkEvents,
            openAiWithText: (text = "") => aiDialog?.openWithText?.(text)
        };
        await moduleScript.default(root, createModuleMountContext({
            module,
            context: baseContext,
            settings: moduleSettings(module.moduleId),
            systemAdmin: systemAdminApi
        }));
        root.dataset.moduleMounted = "";
    } catch (error) {
        renderModuleFailure(module, root, error);
        if (isCurrent()) {
            main.replaceChildren(view);
        }
    }
}

/**
 * 加载模块样式；样式加载失败也只影响当前模块。
 *
 * @param {object} module 模块契约
 * @param {string} url 样式地址
 */
function loadModuleStyle(module, url) {
    const loaded = [...document.querySelectorAll("link[data-orderly-module-style]")]
        .find((node) => node.dataset.orderlyModuleStyle === module.moduleId);
    if (loaded) {
        if (loaded.dataset.orderlyModuleUrl === url) {
            return Promise.resolve();
        }
        loaded.remove();
    }
    return new Promise((resolve, reject) => {
        const style = document.createElement("link");
        style.rel = "stylesheet";
        style.href = url;
        style.dataset.orderlyModuleStyle = module.moduleId;
        style.dataset.orderlyModuleUrl = url;
        style.addEventListener("load", () => resolve(), { once: true });
        style.addEventListener("error", () => {
            style.remove();
            reject(new TypeError(`模块样式加载失败：${url}`));
        }, { once: true });
        document.head.append(style);
    });
}

// 模块错误始终保持局部容器和可继续工作的说明，防止单个扩展把主机界面变成空白页。
function renderModuleFailure(module, container, error) {
    const panel = element("section", "panel module-local-error");
    panel.append(
        element("p", "eyebrow", "MODULE UI ERROR"),
        element("h1", "", `${module.title || module.moduleId} 界面加载失败`),
        element("p", "", errorMessage(error)),
        element("p", "muted", "此错误只影响当前模块；其他模块与计划执行仍可使用。")
    );
    container.replaceChildren(panel);
}

/**
 * 根据模块契约渲染通用详情页；模块 UI 缺失时使用此安全降级页。
 *
 * @param {object} module 模块契约
 * @param {string} localError 局部错误
 */
function renderGenericModule(module, localError = "") {
    const main = document.querySelector("#main-content");
    if (!main) {
        return;
    }
    const panel = element("section", "panel");
    const actions = Array.isArray(module.actions) ? module.actions : [];
    panel.append(
        element("p", "eyebrow", "MODULE CONTRACT"),
        element("h1", "", module.title || module.moduleId),
        element("p", "", module.description || "该模块未提供说明。"),
        element("p", "muted", `模块 ID：${module.moduleId} · ${actions.length} 个动作`)
    );
    if (localError) {
        panel.append(element("p", "module-local-error", `模块界面不可用：${localError}`));
    }

    const list = element("div", "data-list");
    if (actions.length === 0) {
        list.append(element("p", "empty-state", "模块契约没有声明动作。"));
    }
    actions.forEach((action) => {
        const card = element("article", "data-card");
        const header = element("header", "data-card__header");
        const copy = element("div");
        copy.append(
            element("strong", "", action.title || action.id || "未命名动作"),
            element("p", "muted", action.description || "未提供动作说明。")
        );
        header.append(copy, element("span", "status-chip", RISK_LABEL[action.risk] ?? action.risk ?? "未知"));
        card.append(header);

        const parameters = Array.isArray(action.parameters) ? action.parameters : [];
        const parameterText = parameters.length
            ? parameters.map((parameter) => `${parameter.name}:${parameter.type}${parameter.required ? "（必填）" : ""}`).join(" · ")
            : "无参数";
        card.append(
            element("p", "muted", `动作 ID：${action.id || "未声明"} · ${parameterText}`),
            element("p", "muted", action.confirmationRequired
                ? `执行前需要计划确认${action.confirmationPhrase ? `，确认词：${action.confirmationPhrase}` : ""}。`
                : "只读动作。")
        );
        list.append(card);
    });
    panel.append(list);
    main.replaceChildren(panel);
}

let overviewOpeningEntrancePending = true;

/** 加载总览和模块声明的摘要查询。 */
async function loadOverview(isCurrent = () => true, { transferBall = false } = {}) {
    if (!isCurrent()) return;
    const playEntrance = overviewOpeningEntrancePending;
    overviewOpeningEntrancePending = false;
    renderNavigation(document.querySelector("#nav-search")?.value ?? "");
    renderOverview({ playEntrance, transferBall });
    void loadOverviewCounts();
}

/**
 * 渲染总览结构。
 */
function renderOverview({ playEntrance = false, transferBall = false } = {}) {
    const main = document.querySelector("#main-content");
    if (!main) {
        return;
    }
    const entranceState = playEntrance ? "opening" : "ready";
    const visibleModuleCount = state.modules.filter(isModuleVisible).length;
    const planningCopy = state.planningEnabled
        ? `
            <p>
                计划审查已开启。你可以先检查风险、影响和步骤，再决定是否执行；
                右下角 AI 入口保持独立，不会绕过确认、快照或回滚。
            </p>
            <div class="hero-tags">
                <span>${icon("shield")} 本地优先</span>
                <span>${icon("route")} 计划先于执行</span>
                <span>${icon("spark")} AI 入口独立</span>
            </div>
        `
        : `
            <p>
                计划功能当前关闭。模块查询、AI 入口和历史记录仍可正常使用；
                任何写入或删除仍由宿主执行确认、快照与回滚担保。
            </p>
            <div class="hero-tags">
                <span>${icon("shield")} 本地优先</span>
                <span>${icon("spark")} AI 入口可用</span>
                <span>${icon("history")} 历史留痕</span>
            </div>
        `;
    const planningRegions = state.planningEnabled
        ? `
            <div class="workflow-grid" data-planning-region="plan">
                <section class="panel">
                    <header class="panel__header">
                        <div>
                            <p class="eyebrow">PLAN PREVIEW</p>
                            <h2>计划预览</h2>
                            <p>使用本地规则计划器生成计划；确认之前不会产生真实变更。</p>
                        </div>
                        <span class="status-chip" id="plan-mode-chip">等待指令</span>
                    </header>
                    <div id="plan-slot"></div>
                </section>
                <aside class="panel">
                    <header class="panel__header">
                        <div>
                            <p class="eyebrow">TRUST LAYER</p>
                            <h2>执行担保</h2>
                        </div>
                        <span class="status-chip status-chip--safe">在线</span>
                    </header>
                    <ul class="assumption-list">
                        <li>写入计划需要明确勾选确认。</li>
                        <li>删除还需键入“删除”，且只会移入项目回收站。</li>
                        <li>中途失败时，宿主会逆序回滚已经完成的步骤。</li>
                        <li>旧版计划预览与独立 AI 计划分离；右下角 AI 对话框连接当前进程内配置的模型。</li>
                    </ul>
                </aside>
            </div>

            <div class="workflow-grid" data-planning-region="execution">
                <section class="panel">
                    <header class="panel__header">
                        <div>
                            <p class="eyebrow">EXECUTION TRACE</p>
                            <h2>执行时间线</h2>
                            <p>状态来自宿主事件流，不使用模拟完成动画。</p>
                        </div>
                        <span class="status-chip" id="timeline-count">0 个事件</span>
                    </header>
                    <ol class="timeline" id="timeline"></ol>
                </section>
                <aside class="panel">
                    <header class="panel__header">
                        <div>
                            <p class="eyebrow">RESULT</p>
                            <h2>结果摘要</h2>
                        </div>
                    </header>
                    <div class="run-summary" id="run-summary"></div>
                </aside>
            </div>
        `
        : "";
    if (document.documentElement.dataset.theme === CHRONICLE_THEME) {
        let workspace = main.querySelector(".chronicle-workspace");
        if (!workspace) {
            main.innerHTML = `
                <section class="chronicle-workspace" data-motion-scope="overview" aria-labelledby="overview-title">
                    <header class="chronicle-header">
                        <span class="chronicle-wordmark">归序</span>
                        <span>本地工作台</span>
                    </header>
                    <div class="chronicle-stage">
                        ${chronicleFeatherFlight}
                        ${chronicleFallingBirds}
                        <div class="chronicle-archive" aria-hidden="true">工作区索引</div>
                        <div class="chronicle-dial">
                            <div class="chronicle-dial__half chronicle-dial__half--upper" aria-hidden="true"></div>
                            <div class="chronicle-dial__half chronicle-dial__half--lower" aria-hidden="true"></div>
                            <div class="chronicle-dial__ring" aria-hidden="true"></div>
                            <div class="chronicle-dial-art" aria-hidden="true">
                                ${chronicleStarChart}
                                <div class="chronicle-reference">
                                    ${funkierryBlueprint}<i class="plate-scanline"></i>
                                </div>
                            </div>
                            <svg class="chronicle-reference-hit" viewBox="0 0 1000 1000" aria-hidden="true">
                                <rect class="chronicle-blueprint-hit" data-scan x="417" y="389" width="166" height="166" />
                            </svg>
                            <h1 id="overview-title" class="sr-only">归序工作台</h1>
                        </div>
                        <div class="chronicle-scale" aria-hidden="true">圣堂星盘</div>
                        ${chronicleFeatherFlightForeground}
                    </div>
                    <div class="chronicle-composer-slot"></div>
                    <div class="chronicle-planning"></div>
                </section>
            `;
            workspace = main.querySelector(".chronicle-workspace");
            const stage = workspace.querySelector(".chronicle-dial");
            // Orderly triggers one upstream-style sweep at the existing centre hit box.
            const finePointer = window.matchMedia("(hover: hover) and (pointer: fine)");
            bindChronicleSignal(workspace, stage);
            bindChronicleReticle(workspace, finePointer);
            bindChronicleNodeField(workspace.querySelector(".chronicle-stage"), finePointer);
            const composerSlot = workspace.querySelector(".chronicle-composer-slot");
            bindChronicleFlock(workspace, stage, composerSlot);
            bindChronicleFallingBirds(workspace, stage, composerSlot);
            bindChronicleFeatherFlight(workspace, stage, composerSlot);
            bindChronicleInscriptions(workspace, stage);
            let pointerFrame = 0;
            let pendingParallax = null;
            const resetParallax = () => {
                cancelAnimationFrame(pointerFrame);
                pointerFrame = 0;
                pendingParallax = null;
            };
            workspace.addEventListener("pointerleave", resetParallax);
            workspace.addEventListener("pointercancel", resetParallax);
            stage.querySelector("[data-scan]").addEventListener("pointerenter", (event) => {
                if (event.pointerType !== "mouse" || !finePointer.matches || !stage.hasAttribute("data-idle")
                    || document.documentElement.dataset.motion !== "gentle" || stage.classList.contains("home-scan")) return;
                stage.classList.add("home-scan");
            });
            const finishScan = (event) => {
                if (event.target === stage && event.animationName === "chronicle-funkierry-scanline") {
                    stage.classList.remove("home-scan");
                }
            };
            // Leaving never cancels a sweep and returning while it runs never queues one.
            stage.addEventListener("animationend", finishScan);
            stage.addEventListener("animationcancel", finishScan);
            workspace.addEventListener("pointermove", (event) => {
                if (event.pointerType !== "mouse" || !finePointer.matches) return;
                pendingParallax = { x: event.clientX, y: event.clientY };
                if (pointerFrame) return;
                pointerFrame = requestAnimationFrame(() => {
                    pointerFrame = 0;
                    const pointer = pendingParallax;
                    pendingParallax = null;
                    if (!pointer || !stage.isConnected || !finePointer.matches) return;
                    if (!stage.hasAttribute("data-idle") || document.documentElement.dataset.motion !== "gentle") return;
                    // Match the reference: viewport-centred coordinates, updated once per frame.
                    if (!window.innerWidth || !window.innerHeight) return;
                    workspace.style.setProperty("--mx", (pointer.x / window.innerWidth - 0.5).toFixed(3));
                    workspace.style.setProperty("--my", (pointer.y / window.innerHeight - 0.5).toFixed(3));
                });
            });
            aiDialog?.setWorkspace({
                stage,
                slot: composerSlot
            }, { animate: transferBall });
        }
        workspace.querySelector(".chronicle-planning").innerHTML = planningRegions;
        hydrateIcons(workspace);
        renderPlan();
        renderTimeline();
        renderRunSummary();
        return;
    }
    aiDialog?.setWorkspace(null);
    main.innerHTML = `
        <div class="view-stack" data-motion-scope="overview" data-motion-state="${entranceState}" data-motion-phase="active">
            <section class="overview-intro" aria-labelledby="overview-title">
                <div class="overview-intro__copy">
                    <div class="overview-intro__meta">
                        <p class="eyebrow">LOCAL WORKSPACE</p>
                        <span class="status-chip status-chip--safe">本地就绪</span>
                    </div>
                    <h1 id="overview-title" data-motion-scope="overview-title" data-motion-state="${entranceState}" data-motion-phase="active">工作台</h1>
                    <div class="overview-intro__details" data-motion-scope="overview-support" data-motion-state="${entranceState}" data-motion-phase="active">
                        ${planningCopy}
                    </div>
                </div>
                <aside class="overview-contract" aria-label="执行担保" data-motion-scope="overview-support" data-motion-state="${entranceState}" data-motion-phase="active">
                    <div class="overview-contract__head">
                        <span class="overview-contract__icon">${icon("shield", 20)}</span>
                        <span>
                            <strong>执行担保在线</strong>
                            <small>${visibleModuleCount} 个模块已启用</small>
                        </span>
                    </div>
                    <ul>
                        <li>
                            <span>01</span>
                            <p><strong>先审查</strong><small>风险、参数与影响先于执行呈现。</small></p>
                        </li>
                        <li>
                            <span>02</span>
                            <p><strong>可恢复</strong><small>写入前留存快照，失败时逆序回滚。</small></p>
                        </li>
                        <li>
                            <span>03</span>
                            <p><strong>留痕迹</strong><small>执行结果进入历史，删除只进项目回收站。</small></p>
                        </li>
                    </ul>
                </aside>
            </section>

            <section class="surface-grid" id="module-card-grid" aria-label="已安装模块摘要"></section>
            <section class="module-build-strip" id="module-build-strip" aria-label="待构建模块" hidden></section>
            <p class="sr-only" id="module-order-status" aria-live="polite"></p>

            ${planningRegions}
        </div>
    `;

    hydrateIcons(main);
    renderModuleCards({ playEntrance });
    renderModuleBuildOverview();
    renderPlan();
    renderTimeline();
    renderRunSummary();
    if (playEntrance) settleOverviewOpening(main);
}

/** 动画结束后清除开屏状态，后续重绘与主题切换都从稳定状态开始。 */
function settleOverviewOpening(main) {
    const delay = Number.parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue("--duration-overview-title")
    ) + Number.parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue("--delay-overview-pause")
    ) + Number.parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue("--delay-overview-stagger-cap")
    ) + Number.parseFloat(
        getComputedStyle(document.documentElement).getPropertyValue("--duration-overview-card")
    );
    const timeoutMs = Number.isFinite(delay) ? delay + 32 : 700;
    window.setTimeout(() => {
        if (state.activeView !== "overview") return;
        main.querySelectorAll('[data-motion-state="opening"]').forEach((node) => {
            node.dataset.motionState = "ready";
        });
    }, timeoutMs);
}

function renderModuleBuildOverview() {
    const strip = document.querySelector("#module-build-strip");
    if (!strip) {
        return;
    }
    const entries = pendingModuleBuilds(state.moduleBuilds, state.modules);
    strip.replaceChildren();
    strip.hidden = entries.length === 0;
    if (entries.length === 0) {
        return;
    }
    const header = element("header", "module-build-strip__header");
    header.append(
        element("div", "module-build-strip__copy"),
        element("span", "status-chip", `${entries.length} 个模块准备中`)
    );
    header.firstElementChild.append(
        element("p", "eyebrow", "MODULE PIPELINE"),
        element("h2", "", "框架已可用，业务模块正在后台就绪"),
        element("p", "", "点击任一模块可请求优先构建；未加载模块不会提供动作或查询。")
    );
    const list = element("div", "module-build-strip__list");
    entries.forEach((entry) => {
        const button = element("button", "module-build-item");
        button.type = "button";
        button.dataset.buildStatus = entry.status;
        const iconNode = element("span", "module-build-item__icon");
        iconNode.innerHTML = icon(entry.icon, 18);
        const copy = element("span", "module-build-item__copy");
        copy.append(
            element("strong", "", entry.title),
            element("small", "", moduleBuildStatusLabel(entry.status))
        );
        button.append(iconNode, copy);
        button.addEventListener("click", () => void openModuleBuild(entry.sourceName));
        list.append(button);
    });
    strip.append(header, list);
}

let overviewCountGeneration = 0;

async function loadOverviewCounts() {
    if (!document.querySelector("#module-card-grid")) return;
    const generation = ++overviewCountGeneration;
    await Promise.all(state.modules.filter(isModuleVisible).map(async (module) => {
        const id = module.moduleId;
        const card = state.moduleUi[id]?.card;
        if (!card?.queryId) return;
        let value;
        try {
            const payload = await api.queryModule(id, card.queryId);
            value = readCount(payload, card.countKey);
        } catch {
            value = "读取失败";
        }
        if (generation !== overviewCountGeneration || state.activeView !== "overview") return;
        state.moduleCounts[id] = value;
        const metric = document.querySelector(`#module-card-grid [data-count-module="${CSS.escape(id)}"]`);
        if (metric) metric.textContent = String(value ?? "—");
    }));
}

function renderModuleCards({ playEntrance = false } = {}) {
    const grid = document.querySelector("#module-card-grid");
    if (!grid) return;
    const settings = settingsStore.getSnapshot();
    const ordered = sortModules(state.modules, settings.moduleOrderIds);
    const visible = ordered.filter(isModuleVisible);
    const displayed = visible.filter((module) =>
        state.moduleUi[module.moduleId]?.card !== null);
    grid.replaceChildren();
    if (!displayed.length) {
        const pendingBuilds = pendingModuleBuilds(state.moduleBuilds, state.modules);
        grid.append(element(
            "div",
            "panel empty-state module-empty-state",
            pendingBuilds.length
                ? "业务模块正在后台构建；可先从左侧选择模块并请求优先构建。"
                : state.modules.length
                ? "当前没有已启用的功能模块；可在模组设置中重新启用。"
                : "尚未安装功能模块；添加 Module/module_* 并重新构建后会显示在这里。"
        ));
        return;
    }

    // 总览顺序是浏览器本地设置，和宿主维护的侧边栏顺序相互独立；拖放与按钮最终都
    // 只调用 persistModuleOrder，避免同一顺序出现两套持久化路径。
    displayed.forEach((module, index) => {
        const ui = state.moduleUi[module.moduleId];
        const card = ui?.card ?? {
            title: module.title || module.moduleId,
            description: state.moduleErrors[module.moduleId] || module.description || "模块摘要不可用。",
            badge: "模块界面异常",
            icon: ui?.view.icon ?? "modules",
            unit: "项"
        };
        const article = element("article", "surface-card module-card");
        article.dataset.motionScope = "module-card";
        article.dataset.motionState = playEntrance ? "opening" : "ready";
        article.dataset.motionPhase = "active";
        article.style.setProperty("--module-card-opening-index", String(Math.min(index, 4)));
        article.draggable = true;
        article.dataset.moduleId = module.moduleId;
        article.tabIndex = 0;
        article.setAttribute("aria-label", `${card.title}，可拖动或使用按钮调整顺序`);
        const top = element("div", "surface-card__top");
        const cardIcon = element("span", "surface-card__icon");
        paintModuleIconNode(
            cardIcon,
            card.icon,
            module.moduleId,
            ui?.icons,
            21
        );
        top.append(cardIcon, element("span", "status-chip", card.badge));
        const content = element("div", "surface-card__content");
        const copy = element("div", "surface-card__copy");
        copy.append(
            element("h2", "", card.title),
            element("p", "", card.description)
        );
        const metric = element("div", "surface-card__metric");
        const value = state.moduleCounts[module.moduleId];
        const count = element("strong", "", ui?.card?.queryId ? String(value ?? "加载中") : "—");
        count.dataset.countModule = module.moduleId;
        metric.append(
            count,
            element("small", "", card.unit)
        );
        content.append(copy, metric);
        const controls = element("div", "module-order-controls");
        const up = element("button", "icon-button", "↑");
        up.type = "button";
        up.disabled = index === 0;
        up.setAttribute("aria-label", `上移 ${card.title}`);
        up.addEventListener("click", () => changeModuleOrder(module.moduleId, -1));
        const down = element("button", "icon-button", "↓");
        down.type = "button";
        down.disabled = index === displayed.length - 1;
        down.setAttribute("aria-label", `下移 ${card.title}`);
        down.addEventListener("click", () => changeModuleOrder(module.moduleId, 1));
        controls.append(up, down);
        article.append(top, content, controls);
        article.addEventListener("dragstart", (event) => {
            state.dragModuleId = module.moduleId;
            article.dataset.motionState = "reordering";
            article.classList.add("is-dragging");
            event.dataTransfer?.setData("text/plain", module.moduleId);
            event.dataTransfer?.setData(INTERNAL_MODULE_DRAG_MIME, module.moduleId);
            if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
        });
        article.addEventListener("dragover", (event) => {
            if (state.dragModuleId && state.dragModuleId !== module.moduleId) {
                event.preventDefault();
                article.classList.add("is-drop-target");
            }
        });
        article.addEventListener("dragleave", () => article.classList.remove("is-drop-target"));
        article.addEventListener("drop", (event) => {
            event.preventDefault();
            const movingId = event.dataTransfer?.getData("text/plain") || state.dragModuleId;
            article.classList.remove("is-drop-target");
            if (!movingId) return;
            const ids = reorderBefore(settingsStore.getSnapshot().moduleOrderIds, movingId, module.moduleId);
            persistModuleOrder(ids, "模块卡片顺序已更新。");
        });
        article.addEventListener("dragend", () => {
            state.dragModuleId = null;
            document.querySelectorAll(".module-card").forEach((node) => {
                node.dataset.motionState = "entering";
                node.classList.remove("is-dragging", "is-drop-target");
            });
        });
        grid.append(article);
    });
}

function changeModuleOrder(moduleId, offset) {
    const ids = moveModuleOrder(settingsStore.getSnapshot().moduleOrderIds, moduleId, offset);
    persistModuleOrder(ids, offset < 0 ? "模块已上移。" : "模块已下移。");
}

function persistModuleOrder(moduleOrderIds, message) {
    settingsStore.update({ moduleOrderIds });
    const status = document.querySelector("#module-order-status");
    if (status) status.textContent = message;
}

/**
 * 渲染旧版计划预览与确认控件。
 *
 * 这里只把已归一化的宿主计划投射为界面，不执行动作。确认门槛由
 * validateConfirmation 决定，执行中或已处理状态另行禁用；删除额外要求精确确认词，
 * 且执行请求仍由宿主再次担保。
 */
function renderPlan() {
    const slot = document.querySelector("#plan-slot");
    if (!slot) {
        return;
    }
    const chip = document.querySelector("#plan-mode-chip");
    slot.replaceChildren();

    if (!state.plan) {
        if (chip) {
            chip.textContent = "等待指令";
        }
        const empty = element("div", "plan-empty");
        const signal = element("span", "plan-empty__signal");
        signal.innerHTML = icon("route", 24);
        const examples = state.modules
            .filter(isModuleVisible)
            .flatMap((module) => state.moduleUi[module.moduleId]?.examples ?? []);
        empty.append(
            signal,
            element("h3", "", "使用本地规则计划器"),
            element(
                "p",
                "",
                examples.length
                    ? "输入已安装模块提供的示例指令。宿主会先返回步骤与风险，不会立即执行。"
                    : "当前没有已安装模块提供可用指令；添加 Module/module_* 并重新构建后再试。"
            )
        );

        const form = element("form", "plan-launch__form");
        const examplesBar = element("div", "plan-launch__examples");
        examples.slice(0, 4).forEach((example) => {
            const button = element("button", "example-chip", example.label);
            button.type = "button";
            button.title = example.text;
            button.addEventListener("click", () => {
                input.value = example.text;
                input.focus();
                input.setSelectionRange(input.value.length, input.value.length);
            });
            examplesBar.append(button);
        });
        const input = document.createElement("textarea");
        input.id = "plan-goal-input";
        input.rows = 1;
        input.maxLength = 600;
        input.setAttribute("aria-label", "计划目标");
        input.placeholder = examples.length
            ? `例如：${examples[0].text}`
            : "请输入已安装模块提供的示例指令";
        const row = element("div", "plan-launch__row");
        const submit = element("button", "primary-button", "生成计划");
        submit.type = "submit";
        submit.id = "plan-goal-submit";
        row.append(input, submit);
        const note = element(
            "p",
            "plan-launch__note",
            "本地规则计划器 · 未连接外部模型"
        );
        note.id = "plan-goal-note";
        form.append(...(examples.length ? [examplesBar] : []), row, note);
        form.addEventListener("submit", (event) => {
            event.preventDefault();
            void draftGoal(input.value);
        });
        input.addEventListener("keydown", (event) => {
            if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                form.requestSubmit();
            }
        });
        empty.append(form);
        slot.append(empty);
        return;
    }

    if (chip) {
        chip.textContent = state.plan.kind === "QUESTION" ? "需要澄清" : `${state.plan.steps.length} 个步骤`;
    }
    const goal = element("div", "plan-goal");
    goal.append(
        element("strong", "", "目标复述"),
        element("p", "", state.plan.goal || "未提供目标复述")
    );
    slot.append(goal);

    if (state.plan.kind === "QUESTION") {
        const question = element("div", "plan-empty");
        question.append(
            element("h3", "", "需要补充信息"),
            element(
                "p",
                "",
                state.plan.message
                || "当前指令无法生成可验证计划，请换用界面中的示例指令。"
            )
        );
        slot.append(question);
        return;
    }

    // 风险展示取整条计划的上限；只读、写入、删除共用同一执行入口，但确认门槛不同。
    const deleteRisk = requiresDeletePhrase(state.plan);
    const writeRisk = state.plan.steps.some((step) => step.risk !== "READ_ONLY");
    const metaGrid = element("div", "plan-meta-grid");
    [
        ["风险", deleteRisk ? "含删除" : writeRisk ? "含写入" : "仅只读"],
        ["影响", state.plan.impact || "以实际执行结果为准"],
        ["置信度", state.plan.confidence > 0
            ? `${Math.round(state.plan.confidence * 100)}%`
            : "规则匹配"]
    ].forEach(([label, value]) => {
        const meta = element("div", "plan-meta");
        meta.append(element("span", "", label), element("strong", "", value));
        metaGrid.append(meta);
    });
    slot.append(metaGrid);

    if (state.plan.assumptions.length) {
        const assumptions = element("ul", "assumption-list");
        state.plan.assumptions.forEach((item) => {
            assumptions.append(element("li", "", item));
        });
        slot.append(assumptions);
    }

    const stepList = element("ol", "step-list");
    state.plan.steps.forEach((step, index) => {
        const row = element("li", "plan-step");
        row.append(element("span", "plan-step__index", String(index + 1).padStart(2, "0")));
        const copy = element("span", "plan-step__copy");
        copy.append(
            element("strong", "", step.title),
            element(
                "small",
                "",
                `${step.moduleId || "framework"} · ${step.actionId || "validated"}`
            )
        );
        const risk = step.risk in RISK_LABEL ? step.risk : "READ_ONLY";
        const chipNode = element("span", "risk-chip", RISK_LABEL[risk]);
        chipNode.dataset.risk = risk;
        row.append(copy, chipNode);
        stepList.append(row);
    });
    slot.append(stepList);

    const confirm = element("div", "plan-confirm");
    const planFinished = Boolean(
        state.currentRun
        && state.currentRun.planId === state.plan.planId
        && state.currentRun.status !== "RUNNING"
    );
    const check = element("label", "checkbox");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = state.confirmed;
    checkbox.disabled = state.executing || planFinished;
    check.append(checkbox, document.createTextNode("我已检查目标、步骤、假设与影响范围"));

    let deleteInput = null;
    if (deleteRisk) {
        const guard = element("div", "delete-confirm");
        guard.append(
            element("strong", "", "高破坏性操作"),
            element(
                "p",
                "",
                "文件不会物理删除；宿主会把它移入项目回收站。请输入“删除”继续。"
            )
        );
        deleteInput = document.createElement("input");
        deleteInput.type = "text";
        deleteInput.autocomplete = "off";
        deleteInput.value = state.deletePhrase;
        deleteInput.placeholder = "键入“删除”";
        deleteInput.disabled = state.executing || planFinished;
        guard.append(deleteInput);
        confirm.append(check, guard);
    } else {
        confirm.append(check);
    }

    const actions = element("div", "confirm-row");
    actions.append(element(
        "small",
        "muted",
        writeRisk ? "写入步骤将在确认后依次执行。" : "只读计划仍需确认后进入统一执行管线。"
    ));
    const button = element(
        "button",
        "primary-button",
        state.executing
            ? "正在执行…"
            : planFinished
                ? "本次计划已处理"
                : "确认并执行"
    );
    button.type = "button";
    button.disabled = state.executing || planFinished || !validateConfirmation(
        state.plan,
        { confirmed: state.confirmed, phrase: state.deletePhrase }
    ).allowed;
    actions.append(button);
    confirm.append(actions);
    slot.append(confirm);

    // 控件状态镜像到 state，用于重渲染后保持勾选与删除确认词；服务端校验不可省略。
    const sync = () => {
        state.confirmed = checkbox.checked;
        state.deletePhrase = deleteInput?.value ?? "";
        button.disabled = state.executing || planFinished || !validateConfirmation(
            state.plan,
            { confirmed: state.confirmed, phrase: state.deletePhrase }
        ).allowed;
    };
    checkbox.addEventListener("change", sync);
    deleteInput?.addEventListener("input", sync);
    button.addEventListener("click", () => void executePlan());
}

/**
 * 生成计划，不执行。
 *
 * @param {string} goal 用户目标
 */
async function draftGoal(goal) {
    if (!state.planningEnabled) {
        toast("计划功能已关闭，请在系统设置中开启。", { error: true });
        return;
    }
    const cleanGoal = String(goal ?? "").trim();
    if (!cleanGoal) {
        toast("请先输入一条工作流目标。");
        document.querySelector("#plan-goal-input")?.focus();
        return;
    }
    if (state.planBusy) {
        return;
    }

    state.planBusy = true;
    document.querySelector(".app-shell")?.setAttribute("data-motion-state", "busy");
    const send = document.querySelector("#plan-goal-submit");
    const note = document.querySelector("#plan-goal-note");
    if (send) {
        send.disabled = true;
    }
    if (note) {
        note.textContent = "正在校验目标并生成结构化计划…";
    }
    try {
        const payload = await api.draftPlan(cleanGoal);
        state.plan = normalizePlan(payload);
        state.confirmed = false;
        state.deletePhrase = "";
        state.currentRun = null;
        state.executing = false;
        await navigate("overview");
        pulsePlanModules();
        toast(state.plan.kind === "QUESTION"
            ? "计划器需要补充信息，未执行任何操作。"
            : `已生成 ${state.plan.steps.length} 步计划，确认前不会执行。`);
    } catch (error) {
        toast(errorMessage(error), { error: true });
    } finally {
        state.planBusy = false;
        document.querySelector(".app-shell")?.setAttribute("data-motion-state", "ready");
        if (send) {
            send.disabled = false;
        }
        if (note) {
            note.textContent = "未连接外部模型；当前使用可审计的本地规则计划器。";
        }
    }
}

/**
 * 执行用户已确认的旧版计划。
 *
 * 客户端校验只负责即时反馈，真正的契约、风险、快照和回滚仍由宿主承担。执行期间
 * 禁止重复提交，并先显示 RUNNING 摘要；失败时保留失败摘要而不是伪造成完成状态。
 *
 * 副作用：更新计划/执行状态、请求宿主执行和事件、重绘总览与结果区域。
 */
async function executePlan() {
    if (!state.planningEnabled || !state.plan || state.executing) {
        return;
    }
    const decision = validateConfirmation(state.plan, {
        confirmed: state.confirmed,
        phrase: state.deletePhrase
    });
    if (!decision.allowed) {
        toast(decision.reason);
        return;
    }

    state.executing = true;
    syncExitTrigger();
    const shell = document.querySelector(".app-shell");
    shell?.setAttribute("data-motion-state", "busy");
    state.currentRun = {
        planId: state.plan.planId,
        executionId: "",
        origin: EVENT_ORIGIN.PLAN,
        status: "RUNNING",
        message: "宿主正在执行并记录事件"
    };
    renderPlan();
    renderRunSummary();
    try {
        const payload = await api.confirmPlan(state.plan.planId, {
            confirmed: true,
            confirmation: requiresDeletePhrase(state.plan) ? state.deletePhrase : ""
        });
        applyRunPayload(payload);
        const latest = await api.getEvents().catch(() => []);
        state.events = mergeEvents(state.events, unwrapList(latest, ["events"]));
        applyRunPayload(payload);
        toast(state.currentRun?.status === "COMPLETED"
            ? "计划已执行完成，可在结果摘要中撤销。"
            : state.currentRun?.message || "执行返回了非完成状态。",
        { error: state.currentRun?.status !== "COMPLETED" });
    } catch (error) {
        state.currentRun = {
            planId: state.plan.planId,
            executionId: "",
            origin: EVENT_ORIGIN.PLAN,
            status: "FAILED",
            message: errorMessage(error),
            canRollback: false
        };
        toast(errorMessage(error), { error: true });
    } finally {
        state.executing = false;
        syncExitTrigger();
        shell?.setAttribute("data-motion-state", "ready");
        renderPlan();
        renderTimeline();
        renderRunSummary();
        void loadOverviewCounts();
    }
}

/**
 * 合并执行返回和事件状态。
 *
 * @param {unknown} payload 执行响应
 */
function applyRunPayload(payload) {
    const source = payload && typeof payload === "object" ? payload : {};
    const returnedEvents = unwrapList(source, ["events"]);
    state.events = mergeEvents(state.events, returnedEvents);
    const status = String(source.status ?? "COMPLETED").toUpperCase();
    state.currentRun = {
        planId: String(source.planId ?? state.plan?.planId ?? ""),
        executionId: String(source.executionId ?? state.currentRun?.executionId ?? ""),
        origin: inferEventOrigin(source),
        status,
        message: String(source.message ?? source.summary ?? statusLabel(status)),
        canRollback: Boolean(source.canRollback ?? ["COMPLETED", "PARTIAL"].includes(status)),
        result: source.result ?? source.output ?? null
    };
    applyEventStatuses();
    renderTimeline();
    renderRunSummary();
    renderPlan();
}

/**
 * 将当前计划范围内的最新事件状态同步回计划步骤。
 *
 * 事件可能乱序或重复到达，mergeEvents 已按序号去重排序；这里只取每个步骤的最新事件，
 * 不根据最终执行摘要猜测未发生步骤的状态。
 */
function applyEventStatuses() {
    if (!state.plan) {
        return;
    }
    const planEvents = planScopedEvents();
    for (const step of state.plan.steps) {
        const matching = planEvents.filter((event) => (
            event.stepId === step.id
            || event.stepId === String(step.id)
        ));
        const latest = matching.at(-1);
        if (latest) {
            step.status = latest.status;
        }
    }
}

/**
 * 当前计划相关事件。
 *
 * @returns {Array<object>} 事件
 */
function planScopedEvents() {
    const planId = state.plan?.planId || state.currentRun?.planId || "";
    if (!planId) {
        return [];
    }
    return state.events.filter((event) => !event.planId || event.planId === planId);
}

/**
 * 渲染事件或执行来源标签。
 *
 * @param {string} origin 来源
 * @returns {HTMLElement} 标签
 */
function originChip(origin) {
    const normalized = String(origin ?? EVENT_ORIGIN.SYSTEM).toUpperCase();
    const chip = element(
        "span",
        "origin-chip",
        EVENT_ORIGIN_LABEL[normalized] ?? EVENT_ORIGIN_LABEL[EVENT_ORIGIN.SYSTEM]
    );
    chip.dataset.origin = normalized;
    return chip;
}

/**
 * 渲染真实执行时间线。
 */
function renderTimeline() {
    const timeline = document.querySelector("#timeline");
    if (!timeline) {
        return;
    }
    const events = planScopedEvents().slice(-30);
    const count = document.querySelector("#timeline-count");
    if (count) {
        count.textContent = `${events.length} 个事件`;
    }
    timeline.replaceChildren();
    if (!events.length) {
        const empty = element("li", "empty-state");
        empty.append(
            element("strong", "", "尚无执行事件"),
            element("p", "", "确认计划后，宿主推送的每一步输入、状态与结果会显示在这里。")
        );
        timeline.append(empty);
        return;
    }

    events.forEach((event, index) => {
        const item = element("li", "timeline-item");
        item.dataset.status = event.status;
        item.append(element(
            "span",
            "timeline-marker",
            String(event.sequence ?? index + 1).slice(-3)
        ));
        const copy = element("span", "timeline-copy");
        const heading = element("span", "timeline-heading");
        heading.append(
            element("strong", "", statusLabel(event.status)),
            originChip(event.origin)
        );
        copy.append(
            heading,
            element("p", "", event.message || event.title)
        );
        item.append(copy);
        item.append(element(
            "span",
            "timeline-time",
            event.timestamp ? formatDate(event.timestamp) : "实时"
        ));
        timeline.append(item);
    });
}

/**
 * 渲染当前执行结果。
 */
function renderRunSummary() {
    const summary = document.querySelector("#run-summary");
    if (!summary) {
        return;
    }
    summary.replaceChildren();
    if (!state.currentRun) {
        summary.append(
            element("strong", "", "等待计划执行"),
            element("p", "muted", "执行完成后，这里会显示状态、事件统计和撤销入口。")
        );
        return;
    }

    const run = state.currentRun;
    const status = run.status.toUpperCase();
    const banner = element(
        "div",
        `summary-banner${status === "ROLLED_BACK" ? " is-rolled-back" : ""}${["FAILED", "REJECTED"].includes(status) ? " is-failed" : ""}`
    );
    banner.append(
        element("span", "", statusLabel(status)),
        element("strong", "", run.message)
    );
    summary.append(banner);

    const scoped = planScopedEvents();
    const stats = element("div", "summary-stats");
    [
        ["成功", scoped.filter((event) => ["COMPLETED", "SUCCESS"].includes(event.status)).length],
        ["异常", scoped.filter((event) => ["FAILED", "REJECTED"].includes(event.status)).length],
        ["事件", scoped.length]
    ].forEach(([label, value]) => {
        const stat = element("div", "summary-stat");
        stat.append(element("span", "", label), element("strong", "", String(value)));
        stats.append(stat);
    });
    summary.append(stats);

    if (["COMPLETED", "PARTIAL", "SUCCESS", "SUCCEEDED"].includes(status) && run.executionId) {
        const rollback = element("button", "danger-button", "回滚本次执行");
        rollback.type = "button";
        rollback.addEventListener("click", () => void rollbackCurrent());
        summary.append(rollback);
    }
}

/**
 * 回滚当前任务。
 */
async function rollbackCurrent() {
    const executionId = state.currentRun?.executionId ?? "";
    if (!executionId) {
        toast("执行记录 ID 尚未返回，暂时无法回滚。", { error: true });
        return;
    }
    try {
        const payload = await api.rollbackExecution(executionId);
        applyRunPayload({
            ...(payload && typeof payload === "object" ? payload : {}),
            executionId,
            status: payload && typeof payload === "object"
                ? payload.status ?? "ROLLED_BACK"
                : "ROLLED_BACK",
            message: payload && typeof payload === "object"
                ? payload.message ?? "任务已逆序回滚"
                : "任务已逆序回滚"
        });
        toast("任务已回滚，原始执行事件仍保留。");
        void loadOverviewCounts();
    } catch (error) {
        toast(errorMessage(error), { error: true });
    }
}

/**
 * 将计划涉及的模块在侧边栏短暂标记。
 */
function pulsePlanModules() {
    const modules = new Set(state.plan?.steps.map((step) => step.moduleId) ?? []);
    const sidebar = document.querySelector(".sidebar");
    clearSidebarAttention();
    if (sidebar && desktopSidebar.active) {
        sidebar.setAttribute("data-motion-state", "attention");
        sidebar.setAttribute("data-motion-phase", "active");
        desktopSidebar.attentionTimer = window.setTimeout(() => {
            desktopSidebar.attentionTimer = null;
            sidebar.setAttribute(
                "data-motion-state",
                desktopSidebar.expanded ? "expanded" : "collapsed"
            );
            sidebar.setAttribute("data-motion-phase", "active");
        }, 2600);
    }
    document.querySelectorAll("[data-view]").forEach((button) => {
        const target = Boolean(button.dataset.moduleId && modules.has(button.dataset.moduleId));
        button.classList.toggle("is-plan-target", target);
        if (target) {
            window.setTimeout(() => button.classList.remove("is-plan-target"), 2600);
        }
    });
}


/**
 * 加载历史事件与运行摘要。
 *
 * 三个来源独立请求：事件失败只影响时间线提示；执行记录失败时才兼容回退到旧 runs
 * 接口，并明确禁用缺少 executionId 的运行摘要回滚，避免把兼容记录当作可回滚事实。
 *
 * 副作用：覆盖历史相关 state 并重绘当前历史视图。
 */
async function loadHistory({
    quiet = false,
    preserveScroll = false,
    isCurrent = () => true
} = {}) {
    const hasSnapshot = Boolean(
        state.historyLoadedAt || state.events.length || state.historyRuns.length
    );
    state.historyLoading = !quiet && !hasSnapshot;
    state.historyRefreshing = quiet || hasSnapshot;
    if (state.activeView === "history") {
        renderHistory({ preserveScroll });
    }
    const [executionResult, runResult, eventResult] = await Promise.allSettled([
        api.getExecutions(),
        api.getRuns(),
        api.getEvents()
    ]);
    state.historyIssues = [];
    let successfulSources = 0;
    if (eventResult.status === "fulfilled") {
        state.events = mergeEvents(
            state.events,
            unwrapList(eventResult.value, ["events"])
        );
        successfulSources += 1;
    } else {
        state.historyIssues.push({
            scope: "events",
            message: "事件记录暂时无法更新，当前显示上次成功读取的结果。",
            detail: errorMessage(eventResult.reason)
        });
    }

    let records = [];
    if (executionResult.status === "fulfilled") {
        state.historySource = "executions";
        records = unwrapList(executionResult.value, ["executions"])
            .filter((item) => item && typeof item === "object");
        successfulSources += 1;
    } else if (runResult.status === "fulfilled") {
        state.historySource = "runs";
        records = unwrapList(runResult.value, ["runs"])
            .filter((item) => item && typeof item === "object");
        successfulSources += 1;
        state.historyIssues.push({
            scope: "summary",
            message: "执行记录暂时无法读取，已显示可用的旧版运行摘要。",
            detail: errorMessage(executionResult.reason)
        });
    } else {
        state.historySource = "";
        state.historyIssues.push({
            scope: "summary",
            message: "运行摘要暂时无法读取。",
            detail: `${errorMessage(executionResult.reason)}；${errorMessage(runResult.reason)}`
        });
    }
    state.historyRuns = records.map((record, index) => {
        const normalized = normalizeExecutionRecord(record, index);
        return state.historySource === "executions"
            ? normalized
            : { ...normalized, executionId: "" };
    });
    if (successfulSources) {
        state.historyLoadedAt = new Date().toISOString();
    }
    state.historyLoading = false;
    state.historyRefreshing = false;
    if (isCurrent() && state.activeView === "history") {
        renderHistory({ preserveScroll });
    }
}

/**
 * 渲染历史记录页及当前选择的视图。
 */
function renderHistory({ preserveScroll = false } = {}) {
    const main = document.querySelector("#main-content");
    if (!main) {
        return;
    }
    const scrollTop = window.scrollY;
    if (!main.querySelector(".history-page")) {
        mountHistory(main);
    }
    main.dataset.motionState = state.historyLoading ? "loading" : "ready";
    main.dataset.motionPhase = "active";
    updateHistoryView();
    if (preserveScroll && window.scrollY !== scrollTop) {
        window.scrollTo({ top: scrollTop });
    }
}

function mountHistory(main) {
    const page = element("div", "view-stack history-page");
    const heading = element("header", "page-heading");
    const headingIcon = element("span", "page-heading__icon");
    headingIcon.innerHTML = icon("history", 25);
    heading.append(headingIcon, element("h1", "", "历史记录"));

    const surface = element("section", "history-surface");
    const header = element("header", "history-surface__head");
    const rail = element("div", "history-view-rail");
    rail.id = "history-view-rail";
    rail.dataset.motionScope = "history-view";
    rail.setAttribute("role", "group");
    rail.setAttribute("aria-label", "历史记录视图");
    [["timeline", "事件时间线"], ["summary", "运行摘要"], ["recycle", "回收站占用"]].forEach(([view, label]) => {
        const button = element("button", "", label);
        button.type = "button";
        button.id = `history-view-${view}`;
        button.dataset.historyView = view;
        button.setAttribute("aria-controls", "history-content");
        rail.append(button);
    });

    const tools = element("div", "history-toolbar");
    tools.setAttribute("role", "group");
    tools.setAttribute("aria-label", "历史记录筛选");
    const searchLabel = element("label", "history-search");
    const searchIcon = element("span", "history-search__icon");
    searchIcon.innerHTML = icon("search", 16);
    const search = element("input");
    search.type = "search";
    search.id = "history-search";
    search.autocomplete = "off";
    search.value = state.historyFilters.query;
    searchLabel.append(searchIcon, search);

    const originSelect = element("select", "history-filter");
    originSelect.id = "history-origin-filter";
    originSelect.setAttribute("aria-label", "按来源筛选");
    const statusSelect = element("select", "history-filter");
    statusSelect.id = "history-status-filter";
    statusSelect.setAttribute("aria-label", "按状态筛选");
    appendHistorySelectOptions(statusSelect, HISTORY_STATUS_FILTERS, state.historyFilters.status);
    const clear = element("button", "text-button history-clear", "清除筛选");
    clear.type = "button";
    clear.id = "history-clear-filters";
    clear.disabled = !hasActiveHistoryFilters(state.historyFilters);
    tools.append(searchLabel, originSelect, statusSelect, clear);

    const syncStatus = element("div", "history-sync");
    syncStatus.id = "history-sync-status";
    syncStatus.setAttribute("role", "status");
    syncStatus.setAttribute("aria-live", "polite");
    const count = element("span", "status-chip history-count");
    count.id = "history-count";
    const meta = element("div", "history-surface__meta");
    meta.append(syncStatus, count);
    header.append(rail, meta);

    const issues = element("div", "history-issues");
    issues.id = "history-issues";
    const content = element("section", "history-content history-surface__body");
    content.id = "history-content";
    surface.append(header, tools, issues, content);
    page.append(heading, surface);
    main.replaceChildren(page);
    hydrateIcons(main);
    bindHistoryViewRail();
    bindHistoryControls();
}

function appendHistorySelectOptions(select, options, current) {
    (Array.isArray(options) ? options : []).forEach((option) => {
        const node = element("option", "", option.label);
        node.value = option.value;
        node.selected = option.value === current;
        select.append(node);
    });
}

function historyOriginOptions() {
    const origins = new Set([
        EVENT_ORIGIN.PLAN,
        EVENT_ORIGIN.AI_DIRECT,
        EVENT_ORIGIN.AI_PLAN,
        EVENT_ORIGIN.AI_QUERY,
        EVENT_ORIGIN.MODULE_CONTROL,
        EVENT_ORIGIN.FILE_BROWSER,
        EVENT_ORIGIN.SYSTEM,
        EVENT_ORIGIN.LEGACY,
        EVENT_ORIGIN.UNKNOWN
    ]);
    [...state.events, ...state.historyRuns].forEach((item) => {
        const origin = String(item?.origin ?? "").toUpperCase();
        if (origin) origins.add(origin);
    });
    return [
        { value: "ALL", label: "全部来源" },
        ...[...origins].map((origin) => ({
            value: origin,
            label: EVENT_ORIGIN_LABEL[origin] ?? EVENT_ORIGIN_LABEL[EVENT_ORIGIN.UNKNOWN]
        }))
    ];
}

function historyIssuesForCurrentView() {
    const scope = state.historyView === "summary" ? "summary" : "events";
    return state.historyIssues.filter((issue) => issue.scope === scope);
}

function renderHistoryIssues() {
    const container = document.querySelector("#history-issues");
    if (!container) return;
    container.replaceChildren();
    const issues = historyIssuesForCurrentView();
    if (!issues.length) return;
    const notice = element("section", "history-notice");
    notice.setAttribute("role", "status");
    notice.append(element("strong", "", "部分历史数据暂时无法更新"));
    issues.forEach((issue) => {
        notice.append(element("p", "", issue.message));
        if (issue.detail) {
            const support = element("details", "history-notice__support");
            support.append(
                element("summary", "", "技术支持信息"),
                element("code", "", issue.detail)
            );
            notice.append(support);
        }
    });
    container.append(notice);
}

function renderHistorySyncStatus() {
    const container = document.querySelector("#history-sync-status");
    if (!container) return;
    container.replaceChildren();
    const stateLabel = state.historyLoading
        ? "正在读取本地记录…"
        : state.historyRefreshing
            ? "正在刷新本地记录…"
            : state.historyLoadedAt
                ? `已更新 ${formatDate(state.historyLoadedAt)}`
                : "尚未读取历史记录";
    const streamLabel = state.historyStreamState === "connected"
        ? "实时更新已连接"
        : state.historyStreamState === "reconnecting"
            ? "实时更新暂停，正在重连"
            : state.historyStreamState === "unavailable"
                ? "实时更新不可用"
                : "正在连接实时更新";
    const sync = element("span", "history-sync__state", stateLabel);
    sync.dataset.state = state.historyRefreshing || state.historyLoading
        ? "busy"
        : state.historyIssues.length ? "degraded" : "ready";
    const stream = element("span", "history-sync__stream", streamLabel);
    stream.dataset.state = state.historyStreamState;
    container.append(sync, stream);
    if (state.historyView === "timeline" && state.historyHasNewEvents) {
        const newEvents = element("button", "text-button history-sync__new", "有新事件");
        newEvents.type = "button";
        newEvents.addEventListener("click", () => {
            state.historyHasNewEvents = false;
            document.querySelector("#history-content")?.scrollIntoView({ block: "start" });
            renderHistorySyncStatus();
            renderHistoryContent();
        });
        container.append(newEvents);
    }
}

function renderHistoryContent() {
    const content = document.querySelector("#history-content");
    if (!content) return;
    const count = document.querySelector("#history-count");
    content.replaceChildren();
    if (state.historyView === "recycle") {
        renderHistoryRecycle(content);
    } else if (state.historyView === "summary") {
        const runs = filterHistoryRuns(state.historyRuns, state.historyFilters);
        const visible = runs.slice(0, state.historyRunLimit);
        count.textContent = `${visible.length} / ${runs.length} 次执行`;
        renderHistoryRuns(content, visible, runs.length);
    } else {
        const events = filterHistoryEvents(state.events, state.historyFilters);
        const visible = events.slice(0, state.historyEventLimit);
        count.textContent = `${visible.length} / ${events.length} 条事件`;
        renderHistoryEvents(content, visible, events.length);
    }
}

async function loadHistoryRecycle() {
    if (historyRecycle.loading) return;
    historyRecycle.loading = true;
    historyRecycle.error = "";
    if (state.activeView === "history" && state.historyView === "recycle") renderHistoryContent();
    try {
        historyRecycle.payload = await api.getRecycleBinUsage();
        if (!historyRecycle.payload.volumes.some((volume) => volume.id === historyRecycle.volume)) {
            historyRecycle.volume = "";
        }
    } catch (error) {
        historyRecycle.error = error.message || "无法读取回收站占用";
    } finally {
        historyRecycle.loading = false;
        if (state.activeView === "history" && state.historyView === "recycle") renderHistoryContent();
    }
}

function renderHistoryRecycle(content) {
    const actionId = "fs.restore";
    const module = state.modules.find((candidate) =>
        isModuleVisible(candidate) && candidate.actions?.some((action) => action.id === actionId));
    renderRecycleBin(content, historyRecycle, {
        refresh: loadHistoryRecycle,
        redraw: renderHistoryContent,
        jump: module && state.moduleUi[module.moduleId] ? (entry) => {
            historyRecycle.payload = null;
            return navigate(moduleNavigationItem(module).id, { recycleEntryId: entry.id });
        } : null,
        restore: module ? async (entry, button) => {
            if (!window.confirm(`确认将“${entry.name}”恢复到原位置？`)) return;
            button.disabled = true;
            try {
                const result = await api.executeModuleAction(module.moduleId, actionId, { trashId: entry.id }, true, {
                    headers: { "X-Orderly-Action": "confirm-file-browser-action" }
                });
                if (result.status !== "COMPLETED") {
                    throw new Error(result.failureReason || result.steps?.[0]?.message || "恢复失败");
                }
                toast("已恢复到原位置");
                if (state.activeView === "history" && state.historyView === "recycle") await loadHistoryRecycle();
            } catch (error) {
                toast(error.message, { error: true });
                button.disabled = false;
            }
        } : null
    }, element);
}

function bindHistoryControls() {
    const search = document.querySelector("#history-search");
    const origin = document.querySelector("#history-origin-filter");
    const status = document.querySelector("#history-status-filter");
    const clear = document.querySelector("#history-clear-filters");
    const update = () => {
        state.historyFilters = normalizeHistoryFilters({
            query: search?.value ?? "",
            origin: origin?.value ?? "ALL",
            status: status?.value ?? "ALL"
        });
        state.historyEventLimit = HISTORY_EVENT_LIMIT;
        state.historyRunLimit = HISTORY_EVENT_LIMIT;
        if (clear) clear.disabled = !hasActiveHistoryFilters(state.historyFilters);
        renderHistoryContent();
        renderHistorySyncStatus();
    };
    search?.addEventListener("input", update);
    origin?.addEventListener("change", update);
    status?.addEventListener("change", update);
    clear?.addEventListener("click", () => {
        state.historyFilters = normalizeHistoryFilters();
        if (search) search.value = "";
        if (origin) origin.value = "ALL";
        if (status) status.value = "ALL";
        state.historyEventLimit = HISTORY_EVENT_LIMIT;
        state.historyRunLimit = HISTORY_EVENT_LIMIT;
        clear.disabled = true;
        renderHistoryContent();
        renderHistorySyncStatus();
        search?.focus({ preventScroll: true });
    });
}

/**
 * 渲染运行记录。
 */
function renderHistoryRuns(container, visibleRuns, total) {
    if (state.historyLoading && !state.historyLoadedAt) {
        const loading = element("div", "history-loading-note", "正在读取运行摘要…");
        loading.setAttribute("role", "status");
        container.append(loading);
        return;
    }
    if (!visibleRuns.length) {
        const filtering = hasActiveHistoryFilters(state.historyFilters);
        const empty = emptyState(
            filtering ? "没有匹配的执行" : "尚无运行摘要",
            filtering
                ? "调整或清除筛选条件后再查看。"
                : "计划或 AI 直接执行完成后会在这里留下执行记录。"
        );
        if (filtering) {
            const reset = element("button", "text-button", "清除筛选");
            reset.type = "button";
            reset.addEventListener("click", () => document.querySelector("#history-clear-filters").click());
            empty.append(reset);
        }
        container.append(empty);
        return;
    }
    const list = element("div", "history-run-list");
    visibleRuns.forEach((run) => {
        const status = String(run.status ?? "COMPLETED").toUpperCase();
        const row = element("article", "history-run");
        row.dataset.status = status;
        const copy = element("div");
        const titleRow = element("div", "history-run__title-row");
        titleRow.append(element("h3", "", run.goal || "未命名执行"));
        const statusChip = element("span", "status-chip history-status", historyStatusText(status));
        statusChip.dataset.status = status;
        titleRow.append(statusChip);
        copy.append(titleRow);
        const meta = element("div", "history-run__meta");
        meta.append(originChip(run.origin));
        const started = run.startedAt || run.createdAt;
        const duration = executionDurationLabel(started, run.completedAt);
        [
            started ? `开始 ${formatDate(started)}` : "",
            run.completedAt ? `完成 ${formatDate(run.completedAt)}` : "",
            duration ? `耗时 ${duration}` : "",
            run.stepCount == null ? "" : `${run.stepCount} 个步骤`
        ].filter(Boolean).forEach((label) => meta.append(element("span", "", label)));
        copy.append(meta);
        if (run.message) {
            copy.append(element("p", "history-run__message", run.message));
        }
        const actions = element("div", "history-run__actions");
        const detail = element("button", "text-button", "查看详情");
        detail.type = "button";
        detail.disabled = !run.executionId;
        detail.addEventListener("click", () => void openHistoryExecutionDetail(run, detail));
        actions.append(detail);
        const decision = executionRollbackDecision(run);
        if (decision.allowed) {
            const button = element(
                "button",
                "text-button history-danger-action",
                state.rollbackBusyId === run.executionId ? "正在回滚…" : "回滚"
            );
            button.type = "button";
            button.disabled = Boolean(state.rollbackBusyId);
            button.addEventListener("click", () => openHistoryRollbackDialog(run, button));
            actions.append(button);
        } else if (decision.reason) {
            copy.append(element("p", "history-run__reason", `不可回滚：${decision.reason}`));
        }
        if (state.rollbackFailures[run.executionId]) {
            copy.append(element(
                "p",
                "inline-error",
                `回滚失败：${state.rollbackFailures[run.executionId]}`
            ));
        }
        row.append(copy, actions);
        list.append(row);
    });
    container.append(list);
    if (total > visibleRuns.length) {
        const more = element("button", "secondary-button history-load-more", "显示更多执行");
        more.type = "button";
        more.addEventListener("click", () => {
            state.historyRunLimit += HISTORY_EVENT_LIMIT;
            renderHistoryContent();
        });
        container.append(more);
    }
}

/**
 * 判断执行记录是否可回滚。
 *
 * @param {object} run 执行记录
 * @returns {{allowed: boolean, reason: string}} 判定
 */
function executionRollbackDecision(run) {
    if (state.historySource !== "executions" || !run?.executionId) {
        return {
            allowed: false,
            reason: "当前兼容运行摘要没有执行记录 ID，无法调用执行回滚。"
        };
    }
    if (!run.canRollback) {
        return {
            allowed: false,
            reason: run.rollbackDisabledReason || "宿主标记当前执行不可回滚。"
        };
    }
    return { allowed: true, reason: "" };
}

function closeHistoryDialog(dialog) {
    if (dialog?.open) dialog.close();
}

function bindHistoryDialogs() {
    const detail = document.querySelector("#history-detail-dialog");
    const rollback = document.querySelector("#history-rollback-dialog");
    document.querySelector("#close-history-detail")?.addEventListener("click", () => {
        closeHistoryDialog(detail);
    });
    document.querySelector("#cancel-history-rollback")?.addEventListener("click", () => {
        closeHistoryDialog(rollback);
    });
    document.querySelector("#dismiss-history-rollback")?.addEventListener("click", () => {
        closeHistoryDialog(rollback);
    });
    document.querySelector("#confirm-history-rollback")?.addEventListener("click", () => {
        const run = state.historyRollbackTarget;
        if (run) void rollbackHistoryExecution(run);
    });
    detail?.addEventListener("click", (event) => {
        if (event.target === detail) closeHistoryDialog(detail);
    });
    rollback?.addEventListener("click", (event) => {
        if (event.target === rollback) closeHistoryDialog(rollback);
    });
    [detail, rollback].forEach((dialog) => {
        dialog?.addEventListener("close", () => {
            dialog.dataset.motionState = "closed";
            dialog.dataset.motionPhase = "idle";
            if (dialog === rollback) state.historyRollbackTarget = null;
            const trigger = historyDialogTrigger;
            historyDialogTrigger = null;
            if (trigger?.isConnected) {
                window.queueMicrotask(() => trigger.focus({ preventScroll: true }));
            }
        });
    });
}

function openHistoryRollbackDialog(run, trigger) {
    const decision = executionRollbackDecision(run);
    if (!decision.allowed) {
        toast(decision.reason, { error: true });
        return;
    }
    const dialog = document.querySelector("#history-rollback-dialog");
    if (!dialog) return;
    historyDialogTrigger = trigger;
    state.historyRollbackTarget = run;
    const title = document.querySelector("#history-rollback-title");
    const copy = document.querySelector("#history-rollback-copy");
    const details = document.querySelector("#history-rollback-details");
    const confirm = document.querySelector("#confirm-history-rollback");
    if (title) title.textContent = "确认回滚这次执行？";
    if (copy) {
        copy.textContent = `“${run.goal || "未命名执行"}”将按已记录步骤逆序执行回滚。原始事件、审计记录和回滚结果仍会保留。`;
    }
    if (details) {
        details.replaceChildren();
        const list = element("dl", "history-dialog__facts");
        appendHistoryDetail(list, "执行状态", historyStatusText(run.status));
        appendHistoryDetail(list, "执行来源", EVENT_ORIGIN_LABEL[run.origin] ?? "来源未知");
        appendHistoryDetail(list, "步骤数量", run.stepCount == null ? "" : `${run.stepCount}`);
        details.append(list);
    }
    if (confirm) {
        confirm.disabled = Boolean(state.rollbackBusyId);
        confirm.textContent = state.rollbackBusyId === run.executionId ? "正在回滚…" : "确认回滚";
    }
    dialog.dataset.motionState = "open";
    dialog.dataset.motionPhase = "active";
    dialog.showModal();
}

async function openHistoryExecutionDetail(run, trigger) {
    const executionId = String(run?.executionId ?? "");
    const dialog = document.querySelector("#history-detail-dialog");
    if (!executionId || !dialog) {
        toast("该运行摘要没有可读取的执行记录 ID。", { error: true });
        return;
    }
    historyDialogTrigger = trigger;
    dialog.dataset.motionState = "open";
    dialog.dataset.motionPhase = "active";
    if (!dialog.open) dialog.showModal();
    setText(document, "#history-detail-title", run.goal || "执行详情");
    setText(document, "#history-detail-subtitle", "读取本次执行的步骤和结果摘要。");
    if (state.historyDetailCache[executionId]) {
        renderHistoryExecutionDetail(executionId);
        return;
    }
    state.historyDetailLoadingId = executionId;
    delete state.historyDetailErrors[executionId];
    renderHistoryExecutionDetail(executionId);
    try {
        const record = await api.getExecution(executionId);
        state.historyDetailCache[executionId] = record && typeof record === "object"
            ? record
            : {};
    } catch (error) {
        state.historyDetailErrors[executionId] = errorMessage(error);
    } finally {
        if (state.historyDetailLoadingId === executionId) {
            state.historyDetailLoadingId = "";
        }
        if (dialog.open) renderHistoryExecutionDetail(executionId);
    }
}

function renderHistoryExecutionDetail(executionId) {
    const container = document.querySelector("#history-detail-content");
    if (!container) return;
    container.replaceChildren();
    const record = state.historyDetailCache[executionId];
    const error = state.historyDetailErrors[executionId];
    const loading = state.historyDetailLoadingId === executionId;
    if (loading && !record) {
        const note = element("div", "history-loading-note", "正在读取执行详情…");
        note.setAttribute("role", "status");
        container.append(note);
        return;
    }
    if (error && !record) {
        const failure = element("section", "history-detail-error");
        failure.append(
            element("strong", "", "执行详情暂时无法读取"),
            element("p", "", error)
        );
        const retry = element("button", "text-button", "重试");
        retry.type = "button";
        retry.addEventListener("click", () => {
            const run = state.historyRuns.find((item) => item.executionId === executionId);
            if (run) void openHistoryExecutionDetail(run, historyDialogTrigger);
        });
        failure.append(retry);
        container.append(failure);
        return;
    }
    if (!record) return;
    if (error) {
        container.append(element("p", "inline-error", `刷新详情失败：${error}`));
    }
    const facts = element("dl", "history-dialog__facts");
    appendHistoryDetail(facts, "目标", record.goal);
    appendHistoryDetail(facts, "状态", historyStatusText(record.status));
    appendHistoryDetail(facts, "来源", EVENT_ORIGIN_LABEL[String(record.origin ?? "").toUpperCase()] ?? "来源未知");
    appendHistoryDetail(facts, "开始", record.startedAt || record.createdAt ? formatDate(record.startedAt || record.createdAt) : "");
    appendHistoryDetail(facts, "完成", record.completedAt ? formatDate(record.completedAt) : "");
    appendHistoryDetail(facts, "耗时", executionDurationLabel(record.startedAt || record.createdAt, record.completedAt));
    container.append(facts);

    const steps = Array.isArray(record.steps) ? record.steps : [];
    const list = element("ol", "history-detail-steps");
    if (!steps.length) {
        list.append(element("li", "history-detail-steps__empty", "没有可展示的步骤。"));
    }
    steps.forEach((step, index) => {
        const status = String(step?.status ?? "WAITING").toUpperCase();
        const item = element("li", "history-detail-step");
        item.dataset.status = status;
        const head = element("div", "history-detail-step__head");
        head.append(element("strong", "", step?.title || `步骤 ${index + 1}`));
        const chip = element("span", "status-chip history-status", historyStatusText(status));
        chip.dataset.status = status;
        head.append(chip);
        const meta = element("div", "history-detail-step__meta");
        [step?.moduleId, step?.actionId, RISK_LABEL[step?.risk] ?? step?.risk]
            .filter(Boolean)
            .forEach((value) => meta.append(element("code", "", String(value))));
        item.append(head, meta);
        if (step?.message) item.append(element("p", "", step.message));
        list.append(item);
    });
    container.append(element("h3", "history-dialog__section-title", "执行步骤"), list);

    const counts = element("p", "history-detail-summary");
    counts.textContent = [
        `执行事件 ${Array.isArray(record.events) ? record.events.length : 0} 条`,
        `输出记录 ${Object.keys(record.outputs ?? {}).length} 项`,
        `快照 ${Object.keys(record.snapshots ?? {}).length} 项`
    ].join(" · ");
    container.append(counts);
}

/**
 * 通过执行记录端点回滚单次执行。
 *
 * @param {object} run 执行记录
 */
async function rollbackHistoryExecution(run) {
    const decision = executionRollbackDecision(run);
    if (!decision.allowed || state.rollbackBusyId) {
        if (decision.reason) {
            toast(decision.reason, { error: true });
        }
        return;
    }
    state.rollbackBusyId = run.executionId;
    closeHistoryDialog(document.querySelector("#history-rollback-dialog"));
    renderHistory({ preserveScroll: true });
    try {
        const options = run.origin === EVENT_ORIGIN.FILE_BROWSER
            ? { headers: { "X-Orderly-Action": "confirm-file-browser-rollback" } }
            : undefined;
        const result = await api.rollbackExecution(run.executionId, options);
        if (result?.status === "PARTIALLY_ROLLED_BACK") {
            throw new Error(result.steps?.find((step) => step.status === "ROLLBACK_FAILED")?.message || "部分步骤未能撤销");
        }
        delete state.rollbackFailures[run.executionId];
        toast("执行记录已回滚，原始事件与历史仍保留。");
        state.rollbackBusyId = "";
        await loadHistory({ quiet: true, preserveScroll: true });
    } catch (error) {
        state.rollbackBusyId = "";
        state.rollbackFailures[run.executionId] = errorMessage(error);
        renderHistory({ preserveScroll: true });
        toast(`回滚失败：${errorMessage(error)}`, { error: true });
    }
}

/**
 * 渲染历史事件。
 */
function renderHistoryEvents(container, events, total) {
    if (state.historyLoading && !state.historyLoadedAt) {
        const loading = element("div", "history-loading-note", "正在读取事件时间线…");
        loading.setAttribute("role", "status");
        container.append(loading);
        return;
    }
    if (!events.length) {
        const filtering = hasActiveHistoryFilters(state.historyFilters);
        const empty = emptyState(
            filtering ? "没有匹配的事件" : "尚无事件",
            filtering
                ? "调整或清除筛选条件后再查看。"
                : "计划、AI 操作和模块控制产生的事件会显示在这里。"
        );
        if (filtering) {
            const reset = element("button", "text-button", "清除筛选");
            reset.type = "button";
            reset.addEventListener("click", () => document.querySelector("#history-clear-filters").click());
            empty.append(reset);
        }
        container.append(empty);
        return;
    }
    const groups = groupHistoryEventsByDay(events);
    groups.forEach((group) => {
        const section = element("section", "history-day");
        const groupHeader = element("header", "history-day__head");
        groupHeader.append(
            element("h3", "", group.label),
            element("span", "", `${group.events.length} 条`)
        );
        const timeline = element("ol", "history-timeline");
        group.events.forEach((event) => {
            const status = String(event.status ?? "COMPLETED").toUpperCase();
            const item = element("li", "history-event");
            item.dataset.status = status;
            item.dataset.origin = event.origin;
            const marker = element("span", "history-event__marker");
            marker.innerHTML = icon(historyStatusIcon(status), 15);
            const details = element("details", "history-event__details");
            const summary = element("summary", "history-event__summary");
            const copy = element("span", "history-event__copy");
            copy.append(element("strong", "", historyEventTitle(event)));
            const meta = element("span", "history-event__meta");
            meta.append(originChip(event.origin));
            const statusChip = element("span", "status-chip history-status", historyStatusText(status));
            statusChip.dataset.status = status;
            meta.append(statusChip);
            [event.moduleId, event.actionId]
                .filter(Boolean)
                .forEach((label) => meta.append(element("code", "", label)));
            copy.append(meta);
            summary.append(copy, element("time", "history-event__time", historyClockLabel(event)));
            const body = element("div", "history-event__body");
            if (event.message && event.message !== historyEventTitle(event)) {
                body.append(element("p", "", event.message));
            }
            const detailList = element("dl", "history-event__details-list");
            [
                ["事件类型", event.type],
                ["模块", event.moduleId],
                ["动作", event.actionId],
                ["计划", event.planId],
                ["步骤", event.stepId],
                ["序号", event.sequence == null ? "" : String(event.sequence)]
            ].forEach(([label, value]) => appendHistoryDetail(detailList, label, value));
            if (detailList.childElementCount) body.append(detailList);
            details.append(summary, body);
            item.append(marker, details);
            timeline.append(item);
        });
        section.append(groupHeader, timeline);
        container.append(section);
    });
    if (total > events.length) {
        const more = element("button", "secondary-button history-load-more", "显示更多事件");
        more.type = "button";
        more.addEventListener("click", () => {
            state.historyEventLimit += HISTORY_EVENT_LIMIT;
            renderHistoryContent();
        });
        container.append(more);
    }
}

function historyStatusIcon(status) {
    const group = historyStatusGroup(status);
    if (group === "SUCCESS") return "check-plain";
    if (group === "FAILED") return "alert";
    if (group === "ATTENTION") return "undo";
    if (group === "RUNNING") return "refresh";
    return "info";
}

function historyStatusText(status) {
    const normalized = String(status ?? "").trim().toUpperCase();
    if (Object.hasOwn(STATUS_LABEL, normalized)) return STATUS_LABEL[normalized];
    const group = historyStatusGroup(normalized);
    if (group === "SUCCESS") return "成功";
    if (group === "FAILED") return "失败";
    if (group === "ATTENTION") return "需要关注";
    if (group === "RUNNING") return "进行中";
    return "已记录";
}

function appendHistoryDetail(list, label, value) {
    const text = String(value ?? "").trim();
    if (!text) return;
    list.append(element("dt", "", label), element("dd", "", text));
}

/**
 * 空状态片段。
 *
 * @param {string} title 标题
 * @param {string} text 描述
 * @returns {HTMLElement} 空状态
 */
function emptyState(title, text) {
    const node = element("div", "empty-state");
    node.append(element("strong", "", title), element("p", "", text));
    return node;
}

/**
 * 将示例填入指令栏。
 *
 * @param {string} command 指令
 */
function fillCommand(command) {
    if (!state.planningEnabled) {
        toast("计划功能已关闭，请在系统设置中开启。", { error: true });
        return;
    }
    const apply = () => {
        const input = document.querySelector("#plan-goal-input");
        if (!input) {
            return;
        }
        input.value = String(command ?? "");
        input.focus({ preventScroll: true });
        input.setSelectionRange(input.value.length, input.value.length);
        input.scrollIntoView({ block: "center" });
    };
    if (state.activeView !== "overview" || !document.querySelector("#plan-goal-input")) {
        void navigate("overview").then(() => window.requestAnimationFrame(apply));
        return;
    }
    window.requestAnimationFrame(apply);
}

/**
 * 连接宿主持久化执行事件流。
 *
 * 收到事件后先尝试驱动当前 AI 回合的模块调用提示，再合并审计数据并通知模块。
 * DOM 更新按动画帧合并，避免高频 SSE 造成多次重排。计划视图只消费当前计划事件；
 * 历史页则保留全部已归一化事件。
 *
 * 副作用：建立 EventSource 等价连接并持续写入 state.events；pagehide 时由全局入口关闭。
 */
function connectEventStream() {
    eventStream = api.streamEvents({
        onEvent: (raw) => {
            const event = normalizeEvent(raw, state.events.length);
            aiDialog?.handleInvocationEvent?.(event);
            state.events = mergeEvents(state.events, [event]);
            emitFrameworkEvent(event);
            if (state.activeView === "history" && state.historyView === "timeline" && state.historyLoadedAt) {
                state.historyHasNewEvents = true;
            }
            if (["COMPLETED", "FAILED", "ROLLED_BACK", "PARTIALLY_ROLLED_BACK",
                "ROLLBACK_FAILED", "FAILED_PARTIALLY_ROLLED_BACK"].includes(event.status)) {
                scheduleHistoryRefresh();
            }
            if (!eventRenderQueued) {
                eventRenderQueued = true;
                window.requestAnimationFrame(() => {
                    eventRenderQueued = false;
                    applyEventStatuses();
                    renderTimeline();
                    if (state.activeView === "history" && state.historyView === "timeline") {
                        renderHistoryContent();
                        renderHistorySyncStatus();
                    }
                });
            }
        },
        onError: () => {
            state.historyStreamState = "reconnecting";
            if (state.activeView === "history") renderHistorySyncStatus();
        }
    });
    state.historyStreamState = eventStream?.source ? "connecting" : "unavailable";
    eventStream?.source?.addEventListener("open", () => {
        state.historyStreamState = "connected";
        if (state.activeView === "history") renderHistorySyncStatus();
    });
}

function scheduleHistoryRefresh() {
    if (state.activeView !== "history") return;
    window.clearTimeout(historyRefreshTimer);
    historyRefreshTimer = window.setTimeout(() => {
        if (state.activeView === "history") {
            void loadHistory({ quiet: true, preserveScroll: true });
        }
    }, HISTORY_REFRESH_DELAY_MS);
}

/**
 * 同步移动侧栏的键盘可交互状态。
 */
function syncMobileSidebarAvailability() {
    const sidebar = document.querySelector("#sidebar");
    if (!sidebar) {
        return;
    }
    const hidden = window.matchMedia(MOBILE_NAV_QUERY).matches
        && !sidebar.classList.contains("is-open");
    sidebar.inert = hidden;
    if (hidden) {
        sidebar.setAttribute("aria-hidden", "true");
    } else {
        sidebar.removeAttribute("aria-hidden");
    }
}

/**
 * 打开移动端侧边栏。
 */
function openMobileNav() {
    if (!window.matchMedia(MOBILE_NAV_QUERY).matches) {
        return;
    }
    const sidebar = document.querySelector(".sidebar");
    const menu = document.querySelector("#mobile-menu");
    sidebar?.classList.add("is-open");
    sidebar?.setAttribute("data-motion-state", "open");
    sidebar?.setAttribute("data-motion-phase", "active");
    menu?.setAttribute("aria-expanded", "true");
    syncMobileSidebarAvailability();
    const scrim = document.querySelector("#mobile-scrim");
    if (scrim) {
        scrim.hidden = false;
    }
    document.querySelector("#nav-search")?.focus({ preventScroll: true });
}

/**
 * 关闭移动端侧边栏。
 *
 * @param {{restoreFocus?: boolean}} options 焦点策略
 */
function closeMobileNav({ restoreFocus = true } = {}) {
    const sidebar = document.querySelector(".sidebar");
    const menu = document.querySelector("#mobile-menu");
    const wasOpen = sidebar?.classList.contains("is-open") ?? false;
    const focusWithinSidebar = Boolean(sidebar?.contains(document.activeElement));
    sidebar?.classList.remove("is-open");
    if (wasOpen) {
        sidebar?.setAttribute("data-motion-state", "collapsed");
        sidebar?.setAttribute("data-motion-phase", "active");
    }
    menu?.setAttribute("aria-expanded", "false");
    const scrim = document.querySelector("#mobile-scrim");
    if (scrim) {
        scrim.hidden = true;
    }
    if (wasOpen
        && restoreFocus
        && focusWithinSidebar
        && window.matchMedia(MOBILE_NAV_QUERY).matches) {
        menu?.focus({ preventScroll: true });
    }
    syncMobileSidebarAvailability();
    reconcileDesktopSidebar();
}

/**
 * 打开设置。
 */
function openSettings(section = "") {
    const dialog = document.querySelector("#settings-dialog");
    if (["appearance", "ai", "ai-memory", "music", "system"].includes(section)) {
        state.settingsSection = section;
    }
    if (dialog && !dialog.open) {
        renderSettings();
        dialog.dataset.motionState = "open";
        dialog.dataset.motionPhase = "active";
        dialog.showModal();
        reconcileDesktopSidebar();
    } else if (dialog?.open && section) {
        renderSettings();
    }
}

/**
 * 绑定设置弹窗的关闭、重置与快捷键。
 *
 * 使用原生 dialog 的模态焦点边界；关闭时先同步 DOM 状态，再在微任务中恢复触发按钮
 * 焦点和桌面侧栏收起判定，避免关闭动画期间焦点落到 inert 内容或抽屉外。
 */
function bindSettingsDialog() {
    const dialog = document.querySelector("#settings-dialog");
    const settingsTrigger = document.querySelector("#open-settings");
    const sidebar = document.querySelector("#sidebar");
    const closeDialog = () => {
        if (!dialog) {
            return;
        }
        dialog.dataset.motionState = "closing";
        dialog.dataset.motionPhase = "idle";
        dialog.close();
    };
    document.querySelector("#close-settings")?.addEventListener("click", closeDialog);
    document.querySelector("#reset-settings")?.addEventListener("click", () => {
        clearThemeSwitchAlert();
        settingsStore.reset();
        toast("设置已恢复默认。");
    });
    dialog?.addEventListener("click", (event) => {
        if (event.target === dialog) {
            closeDialog();
        }
    });
    dialog?.addEventListener("close", () => {
        dialog.dataset.motionState = "closed";
        dialog.dataset.motionPhase = "idle";
        if (sidebar?.classList.contains("is-open")) {
            window.queueMicrotask(() => {
                settingsTrigger?.focus({ preventScroll: true });
            });
        }
        window.queueMicrotask(reconcileDesktopSidebar);
    });
    // Ctrl/Cmd+, 是框架固定入口；单独注册，便于设置弹窗替换内容时不丢失快捷键。
    document.addEventListener("keydown", (event) => {
        if ((event.ctrlKey || event.metaKey) && event.key === ",") {
            event.preventDefault();
            openSettings();
        }
    });
}

/**
 * 渲染设置弹窗。
 */
function renderSettings({ focusPanel = false } = {}) {
    const nav = document.querySelector("#settings-nav");
    const panel = document.querySelector("#settings-panel");
    if (!nav || !panel) {
        return;
    }
    if (!["appearance", "ai", "ai-memory", "music", "system"].includes(state.settingsSection)) {
        state.settingsSection = "appearance";
    }
    const sections = [
        { id: "appearance", label: "外观", note: "主题与动效", icon: "palette" },
        { id: "ai", label: "AI 接入", note: "模型与临时凭据", icon: "spark" },
        { id: "ai-memory", label: "AI 记忆", note: "偏好与升级提案", icon: "spark" },
        { id: "music", label: "音乐", note: "开场歌曲与播放顺序", icon: "music" },
        { id: "system", label: "系统设置", note: "本地运行边界", icon: "shield" }
    ];
    nav.replaceChildren();
    sections.forEach((section) => {
        const button = element(
            "button",
            `settings-nav__item${state.settingsSection === section.id ? " is-active" : ""}`
        );
        button.type = "button";
        button.setAttribute("aria-controls", "settings-panel");
        if (state.settingsSection === section.id) {
            button.setAttribute("aria-current", "page");
        }
        button.innerHTML = `<i>${icon(section.icon, 18)}</i>`;
        const copy = element("span");
        copy.append(
            element("strong", "", section.label),
            element("small", "", section.note)
        );
        button.append(copy);
        button.addEventListener("click", () => {
            state.settingsSection = section.id;
            renderSettings({ focusPanel: true });
        });
        nav.append(button);
    });

    // 只替换内容面板，保留 dialog、导航容器和状态 live region，避免设置切换丢失
    // 无障碍关系或把焦点抛回 body。
    panel.replaceChildren();
    if (state.settingsSection === "appearance") {
        renderAppearanceSettings(panel);
    } else if (state.settingsSection === "ai") {
        renderAiSettings(panel);
    } else if (state.settingsSection === "ai-memory") {
        renderAiMemorySettings(panel);
    } else if (state.settingsSection === "music") {
        musicPlayer?.renderSettings(panel);
    } else {
        renderSystemSettings(panel);
    }
    const heading = panel.querySelector(".settings-panel__header h3");
    if (heading) {
        heading.id = "settings-panel-title";
        heading.tabIndex = -1;
        panel.setAttribute("aria-labelledby", heading.id);
    }
    if (focusPanel) {
        const target = heading ?? panel.querySelector("button, input, select, textarea, [tabindex]");
        target?.focus({ preventScroll: true });
    }
    syncSettingsFooter();
}

/** 让设置页脚只显示当前分区的状态和适用操作。 */
function syncSettingsFooter() {
    const reset = document.querySelector("#reset-settings");
    if (reset) {
        reset.hidden = state.settingsSection !== "appearance";
    }
    if (state.settingsSection === "ai") {
        setSettingsStatus("模型与临时凭据仅由当前 Python AI 服务进程持有。");
        return;
    }
    if (state.settingsSection === "ai-memory") {
        setSettingsStatus("记忆保存在本机。启用后，当前任务相关的偏好随请求发送给已配置的模型。");
        return;
    }
    if (state.settingsSection === "system") {
        setSettingsStatus("系统设置由本地宿主保存；执行期间退出会被阻止。");
        return;
    }
    if (state.settingsSection === "music") {
        setSettingsStatus("");
        return;
    }
    const appliedTheme = themeManager.current;
    const themeId = appliedTheme?.id
        || settingsStore.getSnapshot().theme
        || "";
    const theme = state.themes.find((item) => item.id === themeId);
    setSettingsStatus(theme
        ? `主题“${theme.label || theme.id}”已应用；目录变更需重启宿主后生效。`
        : "当前使用内置安全外观；选择目录主题后会立即应用。");
}

/**
 * 渲染外观设置。
 *
 * @param {HTMLElement} panel 面板
 */
function renderAppearanceSettings(panel) {
    const settings = settingsStore.getSnapshot();
    const header = element("header", "settings-panel__header");
    header.append(
        element("p", "eyebrow", "APPEARANCE"),
        element("h3", "", "外观"),
        element("p", "", "主题以目录包提供 CSS 与动效；增删主题后重启宿主生效，不支持主题 JavaScript。")
    );
    panel.append(header);

    if (state.themeIssues.length > 0) {
        const issues = element("section", "theme-issues");
        issues.setAttribute("aria-labelledby", "theme-issues-title");
        issues.append(element("h4", "", "部分主题未加载"));
        issues.firstElementChild.id = "theme-issues-title";
        const list = element("ul", "");
        state.themeIssues.forEach((issue) => {
            list.append(element(
                "li",
                "",
                `${issue.id || "themes"} · ${issue.code || "THEME_ISSUE"} · ${issue.message || "主题不可用"}`
            ));
        });
        issues.append(list);
        panel.append(issues);
    }
    if (state.builtInFallbackActive) {
        const notice = element("section", "theme-catalog-note");
        notice.setAttribute("aria-labelledby", "theme-catalog-note-title");
        notice.append(
            element("h4", "", "未配置可用默认主题"),
            element("p", "", "自动回退不会选择排序第一项；自定义主题仍可在列表中明确选择。")
        );
        notice.firstElementChild.id = "theme-catalog-note-title";
        panel.append(notice);
    }

    const fields = element("div", "settings-fields");
    const themeField = element("fieldset", "setting-field");
    themeField.append(
        element("legend", "", "界面主题"),
        element("p", "", "列表由 /api/themes 提供；目录变更需重启，前端不保存第二套主题清单。")
    );
    const themeGrid = element("div", "theme-grid");
    const themes = [...state.themes].sort((left, right) =>
        Number(left.order ?? 0) - Number(right.order ?? 0)
            || String(left.id).localeCompare(String(right.id)));
    if (themes.length === 0) {
        themeGrid.append(element("p", "empty-state", "未发现可用主题，界面使用内置安全外观。"));
    }
    // 主题单选只写入本地外观设置；真正的 CSS 获取、代次竞争和失败回退由 ThemeManager
    // 统一处理，避免界面层同时维护第二套可应用主题判定。
    themes.forEach((option) => {
        const label = element("label", "theme-option");
        const input = document.createElement("input");
        input.type = "radio";
        input.name = "theme";
        input.value = option.id;
        input.checked = settings.theme === option.id;
        const card = element("span", "theme-option__card");
        card.append(
            element("strong", "", option.label || option.id),
            element("small", "muted", option.note || (option.default ? "默认主题" : "本地主题"))
        );
        label.append(input, card);
        input.addEventListener("change", () => {
            if (input.checked) {
                clearThemeSwitchAlert();
                settingsStore.update({ theme: option.id });
            }
        });
        themeGrid.append(label);
    });
    themeField.append(themeGrid);
    fields.append(themeField);

    const aiIconField = element("fieldset", "setting-field");
    aiIconField.append(
        element("legend", "", "AI 图标"),
        element("p", "", "用于收起态入口与展开后的生成按钮；选择仅保存在当前浏览器。")
    );
    const aiIconGrid = element("div", "ai-icon-grid");
    AI_ICON_OPTIONS.forEach((option) => {
        const label = element("label", "ai-icon-option");
        const input = document.createElement("input");
        input.type = "radio";
        input.name = "aiIcon";
        input.value = option.value;
        input.checked = settings.aiIcon === option.value;
        const card = element("span", "ai-icon-option__card");
        const iconPreview = element("span", "ai-icon-option__icon");
        iconPreview.dataset.aiIconPreview = option.value;
        paintAiIcon(iconPreview, option.value, {
            url: state.themeAiIconUrls[option.value],
            size: 20
        });
        card.append(iconPreview, element("strong", "", option.label));
        label.append(input, card);
        input.addEventListener("change", () => {
            if (input.checked) {
                settingsStore.update({ aiIcon: option.value });
            }
        });
        aiIconGrid.append(label);
    });
    aiIconField.append(aiIconGrid);

    const motionField = element("fieldset", "setting-field");
    motionField.append(
        element("legend", "", "交互动效"),
        element("p", "", "关闭后不会隐藏任何状态，仅移除动画和过渡。")
    );
    const segmented = element("div", "segmented");
    MOTION_OPTIONS.forEach((option) => {
        const label = document.createElement("label");
        const input = document.createElement("input");
        input.type = "radio";
        input.name = "motion";
        input.value = option.value;
        input.checked = settings.motion === option.value;
        const span = element("span", "", option.label);
        label.append(input, span);
        input.addEventListener("change", () => {
            if (input.checked) {
                settingsStore.update({ motion: option.value });
            }
        });
        segmented.append(label);
    });
    motionField.append(segmented);

    const notifications = element("div", "setting-field setting-field--row");
    const notificationCopy = element("div");
    notificationCopy.append(
        element("label", "", "界面通知"),
        element("p", "", "仅控制本页提示条，不申请浏览器系统通知权限。")
    );
    notifications.append(notificationCopy, switchControl(
        "notifications",
        settings.notifications
    ));
    fields.append(aiIconField, motionField, notifications);
    panel.append(fields);
}

/**
 * 渲染独立的 AI 接入设置分区。
 *
 * @param {HTMLElement} panel 面板
 */
function renderAiMemorySettings(panel) {
    const header = element("header", "settings-panel__header");
    header.append(element("h3", "", "AI 记忆"));
    const content = element("section", "settings-section");
    content.append(element("p", "settings-note", "正在读取本地记忆…"));
    panel.append(header, content);

    const fields = [
        ["日程范围", "1–30 个自然日", "7"],
        ["总笔记目录", "已授权目录名称", "D 盘根目录"],
        ["资料分类", "关键词=分类", "会议=会议"],
        ["同名文件", "禁止覆盖", "禁止覆盖"]
    ];

    const perform = async (path, method, body) => {
        const controls = [...content.querySelectorAll("input, button, select")].filter((control) => !control.disabled);
        controls.forEach((control) => { control.disabled = true; });
        try {
            const result = await api.aiMemory(path, method, body);
            if (!content.isConnected) return;
            draw(typeof result?.use === "boolean" ? result : await api.aiMemory());
            if (content.isConnected) setSettingsStatus("本地记忆已更新。");
        } catch (error) {
            controls.forEach((control) => { control.disabled = false; });
            if (content.isConnected) setSettingsStatus(error.message || "本地记忆操作失败。", { error: true });
        }
    };
    const button = (label, action) => {
        const node = element("button", "text-button", label);
        node.type = "button";
        node.addEventListener("click", action);
        return node;
    };
    const savePermanent = (memory, container, key, value, kind) => {
        const replacement = permanentReplacement(memory, key, value);
        if (replacement) container.append(replacement.field);
        container.append(button(kind ? "确认永久保存" : "永久保存", () => {
            if (replacement && !replacement.select.reportValidity()) return;
            const payload = { key, value, ...(replacement ? { replacementKey: replacement.select.value } : {}) };
            if (kind) void perform("/entry", "POST", { ...payload, kind });
            else void perform("/permanent", "PUT", payload);
        }));
    };

    const renderPermanent = (memory) => {
        const section = element("section", "settings-section ai-memory-settings");
        const { entries, limit } = permanentCapacity(memory);
        section.append(element("h4", "", "永久记忆（" + entries.length + "/" + limit + "）"));
        if (!entries.length) section.append(element("p", "settings-note", "暂无记录"));
        for (const [key, value] of entries) {
            const row = element("div", "ai-memory-controls");
            const input = element("input");
            input.maxLength = 81;
            input.value = value;
            const label = element("label", "settings-note", key + " ");
            label.append(input);
            row.append(label, button("更新", () => {
                if (!input.value.trim()) {
                    setSettingsStatus("请输入内容，或使用「清除」移除该条记忆。", { error: true });
                    input.focus();
                    return;
                }
                void perform("/permanent", "PUT", { key, value: input.value.trim() });
            }), button("清除", () => void perform("/permanent", "PUT", { key, value: "" })));
            section.append(row);
        }

        const editor = element("div", "ai-memory-controls");
        const category = element("select");
        for (const [key] of fields) category.append(new Option(key, key));
        const value = element("input");
        value.maxLength = 81;
        const fieldLabel = element("label", "settings-note", "新增永久记忆 ");
        const valueLabel = element("label", "settings-note", "内容 ");
        const actions = element("div", "ai-memory-controls");
        const updateActions = () => {
            const text = value.value.trim();
            actions.replaceChildren();
            if (text) savePermanent(memory, actions, permanentKey(category.value, text), text);
        };
        const updateCategory = () => {
            value.placeholder = fields.find(([key]) => key === category.value)[2];
            updateActions();
        };
        category.addEventListener("change", updateCategory);
        value.addEventListener("input", updateActions);
        updateCategory();
        fieldLabel.append(category);
        valueLabel.append(value);
        editor.append(fieldLabel, valueLabel, actions);
        section.append(editor);

        section.append(element("h5", "", "永久升级提案"));
        const proposals = Object.entries(memory.permanentProposals || {});
        if (!proposals.length) section.append(element("p", "settings-note", "暂无提案"));
        for (const [key, proposal] of proposals) {
            const { value, uses, days, sessions, stableSince, lastCorrection } = proposal;
            const row = element("div", "ai-memory-controls");
            row.append(element("p", "settings-note", key + "：" + value));
            const details = [
                `采用 ${uses} 次`,
                `覆盖 ${days} 天`,
                `涉及 ${sessions} 个会话`
            ];
            if (stableSince) details.push("稳定起始日 " + new Date(stableSince).toLocaleDateString("zh-CN"));
            if (lastCorrection) details.push("最近纠正 " + new Date(lastCorrection).toLocaleDateString("zh-CN"));
            row.append(element("p", "settings-note", details.join(" · ")));
            savePermanent(memory, row, key, value, "accept-permanent");
            row.append(button("忽略提案", () => void perform("/entry", "POST", {
                kind: "dismiss-permanent", key, value
            })));
            section.append(row);
        }
        return section;
    };

    const draw = (memory) => {
        const toggles = element("div", "settings-section");
        for (const [key, label] of [
            ["use", "在 AI 对话中使用已保存的偏好"],
            ["upgrade", "启用记忆升级"],
            ["greeting", "显示开屏记忆问候"]
        ]) {
            const input = element("input", "");
            input.type = "checkbox";
            input.checked = memory[key] === true;
            input.addEventListener("change", () => {
                const { use, upgrade, greeting } = memory;
                void perform("/settings", "PUT", { use, upgrade, greeting, [key]: input.checked });
            });
            const row = element("label", "settings-note");
            row.append(input, " " + label);
            toggles.append(row, element("br", ""));
        }

        const persistent = element("section", "settings-section");
        persistent.append(element("h4", "", "长期记忆"));
        for (const [key, hint, placeholder] of fields) {
            const input = element("input", "");
            input.maxLength = 81;
            input.value = memory.preferences?.[key] || "";
            input.placeholder = placeholder;
            const label = element("label", "settings-note", key + " · " + hint + " ");
            label.append(input);
            persistent.append(
                label,
                button("长期保存", () => void perform("/preference", "PUT", { key, value: input.value })),
                button("保存 14 天", () => void perform("/short", "PUT", { key, value: input.value }))
            );
            if (memory.preferences?.[key]) {
                persistent.append(button("清除", () =>
                    void perform("/preference", "PUT", { key, value: "" })));
            }
            persistent.append(element("br", ""));
        }

        for (const [key, value] of Object.entries(memory.preferences || {})) {
            if (fields.some(([fieldKey]) => fieldKey === key)) continue;
            const row = element("div", "settings-note", key + "：" + value + " ");
            row.append(button("清除", () => void perform("/preference", "PUT", { key, value: "" })));
            persistent.append(row);
        }

        const temporary = element("section", "settings-section");
        temporary.append(
            element("h4", "", "暂时记忆"),
            element("p", "settings-note", "只在当前会话使用。可在聊天或任务中说「记住」或「记下」，然后选择记忆期限。")
        );
        content.replaceChildren(toggles, temporary);
        for (const [kind, label, entries] of [
            ["short", "短期记忆", memory.shortTerm],
            ["candidate", "记忆垃圾堆", memory.candidates],
            ["proposal", "长期升级提案", memory.proposals]
        ]) {
            const section = element("section", "settings-section");
            section.append(element("h4", "", label));
            const rows = Object.entries(entries || {});
            if (!rows.length) section.append(element("p", "settings-note", "暂无记录"));
            for (const [key, entry] of rows) {
                const value = typeof entry === "string" ? entry : entry.value;
                const row = element("div", "settings-note", key + "：" + value + " ");
                if (entry?.expiresAt) {
                    row.append(new Date(entry.expiresAt).toLocaleDateString("zh-CN") + " 到期 ");
                    row.append((kind === "candidate" ? "独立会话 " : "成功采用 ") + entry.evidenceCount + " 次 ");
                }
                if (kind === "proposal") {
                    row.append(button("确认长期保存", () =>
                        void perform("/entry", "POST", { kind: "accept", key, value })));
                }
                row.append(button(kind === "short" ? "撤销" : "清除", () =>
                    void perform("/entry", "POST", { kind, key, value })));
                section.append(row);
            }
            content.append(section);
        }
        const system = element("section", "settings-section ai-memory-settings");
        const summary = typeof memory.system === "string" ? memory.system : memory.system?.summary;
        const version = memory.system?.version ?? memory.systemVersion;
        system.append(
            element("h4", "", "系统记忆（只读）"),
            element("p", "settings-note", summary || "暂无系统记忆摘要")
        );
        if (version != null) system.append(element("p", "settings-note", "版本 " + version));
        content.append(persistent, renderPermanent(memory), system);
    };

    api.aiMemory().then(draw).catch((error) => {
        content.replaceChildren(element("p", "settings-note", error.message || "本地记忆读取失败。"));
    });
}

function renderAiSettings(panel) {
    const settings = state.aiSettings;
    const header = element("header", "settings-panel__header");
    header.append(
        element("p", "eyebrow", "AI PROVIDER"),
        element("h3", "", "AI 接入"),
        element(
            "p",
            "",
            "API Key 只保存在当前 Python AI 服务进程内，刷新或退出后失效；不会写入仓库、日志或浏览器存储。"
        )
    );
    panel.append(header);

    if (state.aiSettingsLoading) {
        panel.append(element("p", "settings-note", "正在读取 AI 接入状态…"));
    }
    if (state.aiSettingsError) {
        const issue = element("section", "theme-issues");
        issue.append(
            element("h4", "", "AI 设置不可用"),
            element("p", "", state.aiSettingsError)
        );
        panel.append(issue);
    }

    const fields = element("div", "settings-fields");
    const modeField = element("fieldset", "setting-field");
    modeField.append(
        element("legend", "", "接入模式"),
        element("p", "", "DeepSeek 使用固定官方地址和模型；自定义模式需要完整连接信息。")
    );
    const modeSelect = document.createElement("select");
    modeSelect.id = "ai-settings-mode";
    modeSelect.className = "settings-input";
    AI_MODES.forEach((option) => {
        const item = document.createElement("option");
        item.value = option.value;
        item.textContent = option.label;
        item.selected = settings.mode === option.value;
        modeSelect.append(item);
    });
    modeField.append(modeSelect);

    const keyField = element("fieldset", "setting-field");
    keyField.append(
        element("legend", "", "API Key"),
        element(
            "p",
            "",
            settings.configured
                ? "当前进程已有临时凭据。输入新 Key 可替换，留空则保留当前值。"
                : "输入后将立即用于当前进程；不会写入磁盘。"
        )
    );
    const keyInput = document.createElement("input");
    keyInput.id = "ai-settings-api-key";
    keyInput.className = "settings-input";
    keyInput.type = "password";
    keyInput.autocomplete = "off";
    keyInput.spellcheck = false;
    keyInput.placeholder = settings.configured ? "已配置，输入新 Key 可替换" : "输入 API Key";
    keyField.append(keyInput);

    const customFields = element("fieldset", "setting-field ai-settings-custom");
    customFields.append(
        element("legend", "", "自定义连接"),
        element("p", "", "仅自定义模式使用；默认只允许 HTTPS。")
    );
    const baseUrlInput = document.createElement("input");
    baseUrlInput.id = "ai-settings-base-url";
    baseUrlInput.className = "settings-input";
    baseUrlInput.type = "url";
    baseUrlInput.autocomplete = "off";
    baseUrlInput.placeholder = "https://api.example.com";
    baseUrlInput.value = settings.baseUrl || "";
    const modelInput = document.createElement("input");
    modelInput.id = "ai-settings-model";
    modelInput.className = "settings-input";
    modelInput.type = "text";
    modelInput.autocomplete = "off";
    modelInput.placeholder = "模型标识";
    modelInput.value = settings.model || "";
    const customGrid = element("div", "settings-input-grid");
    const baseUrlLabel = element("label", "settings-input-label");
    baseUrlLabel.append(element("span", "", "API Base URL"), baseUrlInput);
    const modelLabel = element("label", "settings-input-label");
    modelLabel.append(element("span", "", "Model"), modelInput);
    customGrid.append(baseUrlLabel, modelLabel);
    customFields.append(customGrid);

    const deleteRow = element("div", "setting-field setting-field--row ai-danger-setting");
    const deleteCopy = element("div");
    deleteCopy.append(
        element("label", "", "允许关闭 AI 计划时预览删除"),
        element(
            "p",
            "",
            "默认关闭。开启后仍需逐次确认，删除只进入项目回收站，并保留快照、审计和回滚。"
        )
    );
    const deleteInput = document.createElement("input");
    deleteInput.type = "checkbox";
    deleteInput.checked = settings.allowDeleteDirect === true;
    deleteInput.dataset.settingKey = "allowDeleteDirect";
    deleteInput.setAttribute("aria-label", "允许关闭 AI 计划时预览删除");
    deleteRow.append(deleteCopy, deleteInput);

    const planRow = settingRow(
        "aiPlanEnabled",
        "允许 AI 生成计划",
        state.aiPlanFeatureLoading
            ? "正在读取宿主执行策略。"
            : "默认开启。关闭后 AI 只返回直接动作或澄清问题，不再生成需要确认的计划。",
        state.aiPlanEnabled,
        (enabled, input) => void persistAiPlanFeature(enabled, input),
        state.aiPlanFeatureLoading
            || state.aiPlanFeatureSaving
            || state.aiSettingsSaving
            || state.aiSettingsTesting,
        "允许 AI 生成计划",
        "开启后，AI 可先生成需要确认的计划。关闭时，AI 只返回可直执动作或澄清问题；写入与删除仍由宿主统一校验，不能绕过确认、快照、审计和回滚。"
    );

    const policyField = element("fieldset", "setting-field");
    policyField.append(
        element("legend", "", "执行策略"),
        element(
            "p",
            "",
            "风险开关由宿主保存；写入与删除仍受确认、快照、审计和回滚约束。"
        )
    );
    const policyRows = element("div", "settings-fields");
    policyRows.append(deleteRow, planRow);
    const chatRow = settingRow(
        "aiChatEnabled", "允许聊天模式",
        "开启后可在 AI 面板切换聊天和任务。聊天正文随请求发送给所配置的模型。",
        state.aiChatEnabled,
        (enabled, input) => void persistAiChatFeature(enabled, input),
        state.aiChatFeatureSaving,
        "允许聊天模式",
        "聊天任务卡由你提交后才进入任务流程，聊天本身没有工具权限。"
    );
    policyRows.append(chatRow);
    policyField.append(policyRows);

    const actions = element("div", "settings-actions");
    const saveButton = element("button", "primary-button", "保存临时设置");
    saveButton.type = "button";
    const testButton = element("button", "text-button", "保存并测试连接");
    testButton.type = "button";
    const clearButton = element("button", "text-button", "清除临时凭据");
    clearButton.type = "button";
    actions.append(saveButton, testButton, clearButton);

    // DeepSeek 模式固定使用宿主默认地址和模型；只有 CUSTOM 模式展示并启用连接字段。
    const updateModeFields = () => {
        const custom = modeSelect.value === "CUSTOM";
        customFields.hidden = !custom;
        baseUrlInput.disabled = !custom;
        modelInput.disabled = !custom;
    };
    modeSelect.addEventListener("change", updateModeFields);
    // 无计划删除预览是高风险能力开关：用户取消原生确认时恢复关闭，保存成功后仍由宿主执行
    // 回收站、快照、审计和回滚约束。
    deleteInput.addEventListener("change", () => {
        if (deleteInput.checked && !window.confirm(
            "开启后，关闭 AI 计划时也可以预览删除动作。每次仍需确认，文件只进入项目回收站。确认开启？"
        )) {
            deleteInput.checked = false;
        }
    });
    saveButton.addEventListener("click", () => void persistAiSettings(panel));
    testButton.addEventListener("click", () => void persistAiSettings(panel, { test: true }));
    clearButton.addEventListener("click", () => void clearAiSettings(panel));

    fields.append(modeField, keyField, customFields, policyField, actions);
    panel.append(fields);
    updateModeFields();
}

/**
 * 保存当前进程内 AI 设置；测试按钮会先保存再测试。
 *
 * 保存期间统一禁用一个面板内的按钮以避免并发覆盖，但不持久化 API Key。成功响应会
 * 重新归一化并同步给 AI Dock；失败只展示宿主错误，不回退到本地规则或伪造已连接。
 *
 * 副作用：调用宿主 AI 设置接口、更新 state.aiSettings、通知 Dock、重绘设置面板。
 *
 * @param {HTMLElement} panel 设置面板
 * @param {{test?: boolean}} options 选项
 * @returns {Promise<void>}
 */
async function persistAiSettings(panel, { test = false } = {}) {
    if (state.aiSettingsSaving || state.aiSettingsTesting) {
        return;
    }
    const modeSelect = panel.querySelector("#ai-settings-mode");
    const keyInput = panel.querySelector("#ai-settings-api-key");
    const baseUrlInput = panel.querySelector("#ai-settings-base-url");
    const modelInput = panel.querySelector("#ai-settings-model");
    const deleteInput = panel.querySelector('[data-setting-key="allowDeleteDirect"]');
    if (!modeSelect
        || !keyInput
        || !baseUrlInput
        || !modelInput
        || !deleteInput) {
        return;
    }
    const draft = {
        mode: modeSelect.value,
        apiKey: keyInput.value,
        baseUrl: baseUrlInput.value,
        model: modelInput.value
    };
    const validation = validateAiSettingsDraft(draft, {
        configured: state.aiSettings.configured,
        allowLocalProvider: state.aiSettings.allowLocalProvider
    });
    if (validation) {
        setSettingsStatus(validation, { error: true });
        keyInput.focus({ preventScroll: true });
        return;
    }

    state.aiSettingsSaving = true;
    const buttons = [...panel.querySelectorAll("button")];
    buttons.forEach((button) => {
        button.disabled = true;
    });
    setSettingsStatus(test ? "正在保存并测试模型连接…" : "正在保存临时 AI 设置…");
    try {
        const saved = await api.saveAiSettings({
            mode: draft.mode,
            apiKey: draft.apiKey.trim(),
            baseUrl: draft.mode === "CUSTOM" ? draft.baseUrl.trim() : null,
            model: draft.mode === "CUSTOM" ? draft.model.trim() : null,
            allowDeleteDirect: deleteInput.checked
        });
        state.aiSettings = normalizeAiSettings(saved);
        globalThis.dispatchEvent(new Event("orderly-ai-settings-changed"));
        state.aiSettingsError = "";
        aiDialog?.setAiSettings?.(state.aiSettings);
        if (test) {
            state.aiSettingsTesting = true;
            const result = await api.testAiSettings();
            setSettingsStatus(result?.message || "模型连接成功");
            toast(result?.message || "模型连接成功");
        } else {
            setSettingsStatus("AI 临时设置已保存；API Key 不会写入磁盘。");
            toast("AI 临时设置已保存。");
        }
        renderSettings({ focusPanel: true });
    } catch (error) {
        const message = `AI 设置失败：${errorMessage(error)}`;
        setSettingsStatus(message, { error: true });
        toast(message, { error: true });
    } finally {
        state.aiSettingsSaving = false;
        state.aiSettingsTesting = false;
        buttons.forEach((button) => {
            button.disabled = false;
        });
    }
}

/**
 * 清除当前进程内 AI 凭据。
 *
 * @param {HTMLElement} panel 设置面板
 */
async function clearAiSettings(panel) {
    if (state.aiSettingsSaving || state.aiSettingsTesting) {
        return;
    }
    state.aiSettingsSaving = true;
    const buttons = [...panel.querySelectorAll("button")];
    buttons.forEach((button) => {
        button.disabled = true;
    });
    try {
        const cleared = await api.clearAiSettings();
        state.aiSettings = normalizeAiSettings(cleared);
        globalThis.dispatchEvent(new Event("orderly-ai-settings-changed"));
        state.aiSettingsError = "";
        aiDialog?.setAiSettings?.(state.aiSettings);
        setSettingsStatus("AI 临时凭据已清除。");
        toast("AI 临时凭据已清除。");
        renderSettings({ focusPanel: true });
    } catch (error) {
        const message = `清除 AI 凭据失败：${errorMessage(error)}`;
        setSettingsStatus(message, { error: true });
        toast(message, { error: true });
    } finally {
        state.aiSettingsSaving = false;
        buttons.forEach((button) => {
            button.disabled = false;
        });
    }
}

/** 异步开关只更新所属分区。切页后再切回时，同步当前控件而不是已移除的旧节点。 */
function beginSettingsSwitch(input) {
    const section = state.settingsSection;
    const focused = document.activeElement === input;
    const visible = () => state.settingsSection === section && document.querySelector("#settings-dialog")?.open;
    input.disabled = true;
    input.removeAttribute("aria-invalid");
    function finish(disabled = false) {
        const current = document.querySelector(`#settings-panel input[data-setting-key="${input.dataset.settingKey}"]`);
        if (!current) return;
        current.checked = input.checked;
        current.disabled = disabled;
        if (input.getAttribute("aria-invalid") === "true") current.setAttribute("aria-invalid", "true");
        // 只补回因临时禁用丢失的焦点；用户已 Tab 到别处时不抢焦点。
        if (focused && current === input && !disabled && visible() && document.activeElement === document.body) {
            current.focus({ preventScroll: true });
        }
    }
    return { visible, finish };
}

/** 保存聊天模式偏好，失败时恢复宿主最后确认的状态。 */
async function persistAiChatFeature(enabled, input) {
    if (state.aiChatFeatureSaving) return;
    state.aiChatFeatureSaving = true;
    const feedback = beginSettingsSwitch(input);
    try {
        const updated = await api.setAiChatEnabled(enabled);
        if (typeof updated?.aiChatEnabled !== "boolean") throw new Error("聊天设置响应无效。");
        state.aiChatEnabled = updated.aiChatEnabled;
        aiDialog?.setChatEnabled(state.aiChatEnabled);
        if (feedback.visible()) setSettingsStatus(state.aiChatEnabled ? "已开启 AI 聊天模式。" : "已关闭 AI 聊天模式。");
    } catch (error) {
        const message = `聊天设置保存失败：${errorMessage(error)}`;
        if (feedback.visible()) setSettingsStatus(message, { error: true });
        else toast(message, { error: true });
    } finally {
        state.aiChatFeatureSaving = false;
        input.checked = state.aiChatEnabled;
        feedback.finish();
    }
}

/** 将 AI 计划返回开关写入宿主；失败时恢复开关并保留错误提示。 */
async function persistAiPlanFeature(enabled, input) {
    if (state.aiPlanFeatureSaving) {
        return;
    }
    const previous = state.aiPlanEnabled;
    state.aiPlanFeatureSaving = true;
    input.disabled = true;
    input.removeAttribute("aria-invalid");
    setSettingsStatus("正在保存 AI 执行策略…");
    try {
        const payload = await api.setAiPlanEnabled(enabled);
        let authoritative = normalizeAiPlanFeature(
            payload,
            typeof enabled === "boolean" ? enabled : true
        );
        if (!payload || typeof payload.aiPlanEnabled !== "boolean") {
            const featurePayload = await api.getSystemFeatures();
            authoritative = normalizeAiPlanFeature(featurePayload, authoritative);
        }
        state.aiPlanFeatureLoading = false;
        state.aiPlanEnabled = authoritative;
        input.checked = authoritative;
        setSettingsStatus(
            authoritative
                ? "AI 可以生成计划，由宿主保存。"
                : "AI 已禁止生成计划，只返回动作或澄清问题。"
        );
        toast(authoritative ? "AI 计划返回已开启。" : "AI 计划返回已关闭。");
    } catch (error) {
        input.checked = previous;
        input.setAttribute("aria-invalid", "true");
        const message = `AI 执行策略设置失败：${errorMessage(error)}`;
        setSettingsStatus(message, { error: true });
        toast(message, { error: true });
    } finally {
        state.aiPlanFeatureSaving = false;
        input.disabled = false;
        input.focus({ preventScroll: true });
    }
}

/**
 * 渲染系统信息设置。
 *
 * @param {HTMLElement} panel 面板
 */
function renderSystemSettings(panel) {
    const header = element("header", "settings-panel__header");
    header.append(
        element("p", "eyebrow", "LOCAL SYSTEM"),
        element("h3", "", "系统设置"),
        element("p", "", "宿主只监听本机回环地址，当前版本只操作应用自管沙箱。")
    );
    panel.append(header);
    const fields = element("div", "settings-fields");
    const buildField = element("fieldset", "setting-field");
    buildField.append(
        element("legend", "", "模块构建并发"),
        element(
            "p",
            "",
            state.buildSettingsLoading
                ? "正在读取宿主的后台构建设置。"
                : "并行构建模块，完成后由单一发布线程依次校验和加载；提高并发会增加内存占用。"
        )
    );
    const buildSegmented = element("div", "segmented segmented--four");
    const buildDisabled = state.buildSettingsLoading || state.buildSettingsSaving;
    for (let value = state.buildSettings.minimum; value <= state.buildSettings.maximum; value += 1) {
        const label = document.createElement("label");
        const input = document.createElement("input");
        input.type = "radio";
        input.name = "buildMaxParallel";
        input.value = String(value);
        input.checked = state.buildSettings.maxParallel === value;
        input.disabled = buildDisabled;
        input.dataset.settingKey = "buildMaxParallel";
        input.setAttribute("aria-label", `模块构建并发 ${value}`);
        label.append(input, element("span", "typography-number", String(value)));
        input.addEventListener("change", () => {
            if (input.checked) {
                void persistBuildConcurrency(value, input);
            }
        });
        buildSegmented.append(label);
    }
    buildField.append(buildSegmented);
    if (state.buildSettingsError && !state.buildSettingsSaving) {
        buildField.append(element("p", "settings-note", state.buildSettingsError));
    }
    fields.append(buildField);
    const planningDisabled = state.planningFeatureLoading
        || state.planningFeatureSaving
        || state.planBusy
        || state.executing;
    fields.append(settingRow(
        "planningEnabled",
        "计划功能",
        state.planningFeatureLoading
            ? "正在读取宿主功能状态。"
            : "由本地宿主持久化；关闭后隐藏计划入口，模块与历史记录保持可用。",
        state.planningEnabled,
        (enabled, input) => void persistPlanningFeature(enabled, input),
        planningDisabled,
        "计划功能"
    ));
    [
        ["计划器", "本地规则计划器 · 未连接外部模型"],
        ["删除策略", ["仅移入 ", ".orderly-data/trash", "，不提供物理删除"]],
        ["执行担保", state.planningEnabled
            ? "计划确认 → 快照 → 执行 → 审计 → 失败回滚"
            : "计划功能已关闭；模块浏览与历史记录仍可用"]
    ].forEach(([label, value]) => {
        const row = element("div", "setting-field");
        const copy = element("p");
        if (Array.isArray(value)) {
            const [before, path, after] = value;
            copy.append(before, element("code", "typography-path", path), after);
        } else {
            copy.textContent = value;
        }
        row.append(element("label", "", label), copy);
        fields.append(row);
    });
    const workspace = element("div", "setting-field");
    const workspaceStatus = element("p", "", state.health?.status === "UP" ? safeWorkspacePath() : "工作区暂不可用");
    workspaceStatus.classList.toggle("typography-path", state.health?.status === "UP");
    workspaceStatus.id = "workspace-path";
    workspaceStatus.setAttribute("role", "status");
    workspace.append(element("label", "", "工作区"), workspaceStatus);
    fields.append(workspace);
    panel.append(fields);
}

/**
 * 保存后台模块构建并发数；失败时恢复到宿主已确认的值。
 *
 * @param {number} value 目标并发数
 * @param {HTMLInputElement} input 当前单选项
 */
async function persistBuildConcurrency(value, input) {
    if (state.buildSettingsSaving) return;
    const controls = () => document.querySelectorAll('#settings-panel input[name="buildMaxParallel"]');
    const group = input.closest("fieldset");
    state.buildSettingsSaving = true;
    group.setAttribute("aria-busy", "true");
    group.querySelector(".settings-note")?.remove();
    // 保留当前单选项的焦点；提交时仅锁住其他选项，避免连续按键造成假选中。
    for (const radio of controls()) radio.disabled = radio !== input;
    setSettingsStatus("正在保存模块构建并发设置…");
    try {
        const payload = await api.setBuildConcurrency(value);
        const saved = normalizeBuildSettings(payload, state.buildSettings.maxParallel);
        if (payload?.maxParallel !== saved.maxParallel) {
            throw new Error("未收到有效并发数，请刷新后核对。");
        }
        state.buildSettings = saved;
        state.buildSettingsError = "";
        state.buildSettingsLoading = false;
    } catch (error) {
        state.buildSettingsError = `模块构建并发设置失败：${errorMessage(error)}`;
    } finally {
        state.buildSettingsSaving = false;
        group.removeAttribute("aria-busy");
        const keepFocus = document.activeElement === input;
        let selected;
        // 请求过程中面板可能已重建。以宿主最后确认的值同步当前组，不重绘或抢回焦点。
        for (const radio of controls()) {
            radio.disabled = state.buildSettingsLoading;
            radio.checked = Number(radio.value) === state.buildSettings.maxParallel;
            if (radio.checked) selected = radio;
        }
        if (selected && state.settingsSection === "system" && document.querySelector("#settings-dialog")?.open) {
            if (keepFocus && selected !== input) selected.focus({ preventScroll: true });
            setSettingsStatus(state.buildSettingsError || `模块构建并发已设置为 ${state.buildSettings.maxParallel}。`, {
                error: Boolean(state.buildSettingsError)
            });
        }
    }
}

/**
 * 将计划功能开关写入宿主；失败时恢复开关并保留错误提示。
 *
 * @param {boolean} enabled 目标状态
 * @param {HTMLInputElement} input 开关控件
 */
async function persistPlanningFeature(enabled, input) {
    if (state.planningFeatureSaving) {
        return;
    }
    const previous = state.planningEnabled;
    state.planningFeatureSaving = true;
    const feedback = beginSettingsSwitch(input);
    setSettingsStatus("正在保存计划功能设置…");
    try {
        const payload = await api.setPlanningEnabled(enabled);
        let authoritative = normalizePlanningFeature(
            payload,
            typeof enabled === "boolean" ? enabled : false
        );
        if (!payload || typeof payload.planningEnabled !== "boolean") {
            const featurePayload = await api.getSystemFeatures();
            authoritative = normalizePlanningFeature(featurePayload, authoritative);
        }
        state.planningFeatureLoading = false;
        applyPlanningFeatureState(authoritative);
        input.checked = authoritative;
        if (feedback.visible()) {
            setSettingsStatus(authoritative
                ? "计划功能已开启，由宿主保存。"
                : "计划功能已关闭，由宿主保存。");
        } else {
            toast(authoritative ? "计划功能已开启。" : "计划功能已关闭。", "success");
        }
    } catch (error) {
        input.checked = previous;
        input.setAttribute("aria-invalid", "true");
        const message = `计划功能设置失败：${errorMessage(error)}`;
        if (feedback.visible()) setSettingsStatus(message, { error: true });
        else toast(message, { error: true });
    } finally {
        state.planningFeatureSaving = false;
        feedback.finish(state.planningFeatureLoading || state.planBusy || state.executing);
    }
}

/**
 * 创建设置说明图标及其气泡。
 *
 * @param {string} helpText 说明正文
 * @param {string} title 设置标题
 * @returns {HTMLSpanElement} 可复用说明控件
 */
function settingHelp(helpText, title) {
    settingHelpSequence += 1;
    const wrapper = element("span", "setting-help");
    const trigger = element("button", "setting-help__trigger");
    const tooltip = element("span", "setting-help__tooltip");

    trigger.type = "button";
    trigger.setAttribute("aria-label", `查看“${title}”设置说明`);
    trigger.innerHTML = icon("info", 15);

    tooltip.id = `setting-help-${settingHelpSequence}`;
    tooltip.setAttribute("role", "tooltip");
    tooltip.textContent = helpText;
    trigger.setAttribute("aria-describedby", tooltip.id);
    trigger.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
            event.preventDefault();
            trigger.blur();
        }
    });

    wrapper.append(trigger, tooltip);
    return wrapper;
}

/**
 * 创建设置标题；传入说明文本时自动附加可复用信息图标。
 *
 * @param {"label" | "legend" | "span"} tag 标题标签
 * @param {string} title 标题
 * @param {string} [helpText] 说明正文
 * @returns {HTMLElement} 标题节点
 */
function settingLabel(tag, title, helpText = "") {
    const label = element(tag, "setting-title");
    label.append(element("span", "setting-title__text", title));
    if (helpText) {
        label.append(settingHelp(helpText, title));
    }
    return label;
}

/**
 * 创建开关行。
 *
 * @param {string} key 设置键
 * @param {string} title 标题
 * @param {string} description 描述
 * @param {boolean} checked 当前值
 * @param {(checked: boolean, input: HTMLInputElement) => void | null} onChange 变更回调
 * @param {boolean} disabled 是否禁用
 * @param {string} accessibleLabel 无障碍标签
 * @param {string} [helpText] 信息图标中的补充说明
 * @returns {HTMLElement} 行
 */
function settingRow(
    key,
    title,
    description,
    checked,
    onChange = null,
    disabled = false,
    accessibleLabel = title,
    helpText = ""
) {
    const row = element("div", "setting-field setting-field--row");
    const copy = element("div");
    copy.append(
        settingLabel("span", title, helpText),
        element("p", "", description)
    );
    const control = switchControl(key, checked, onChange, accessibleLabel);
    control.querySelector("input").disabled = disabled;
    row.append(copy, control);
    return row;
}

/**
 * 创建开关控件。
 *
 * @param {string} key 设置键
 * @param {boolean} checked 当前值
 * @param {(checked: boolean, input: HTMLInputElement) => void | null} onChange 变更回调
 * @param {string} accessibleLabel 无障碍标签
 * @returns {HTMLElement} 控件
 */
function switchControl(key, checked, onChange = null, accessibleLabel = key) {
    const label = element("label", "switch");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.checked = checked;
    input.dataset.settingKey = key;
    input.setAttribute("aria-label", accessibleLabel);
    input.addEventListener("change", () => {
        if (onChange) {
            onChange(input.checked, input);
        } else {
            settingsStore.update({ [key]: input.checked });
        }
    });
    label.append(input, element("span"));
    return label;
}

if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrap, { once: true });
} else {
    void bootstrap();
}
