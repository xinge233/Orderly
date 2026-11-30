/**
 * 模块侧栏通知层。
 *
 * <p>通知由已经加载的模块通过挂载上下文主动调用。框架只负责锚定、尺寸夹取、层级、
 * 计时、焦点和清理；正文与按钮回调属于调用模块，正文使用 DOM 而不是 HTML 字符串。</p>
 *
 * <p>该文件不持有业务权限。按钮仍通过模块自己的 Query/Action 上下文执行，宿主继续
 * 负责模块归属、风险确认、快照、审计和回滚。</p>
 */
import { icon } from "./icons.js";

const MODULE_ID = /^[a-z][a-z0-9_-]{0,63}$/;
const NOTICE_KEY = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const ACTION_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const MODES = new Set(["transient", "persistent"]);
const ACTION_TONES = new Set(["default", "primary", "danger"]);
const DEFAULT_WIDTH = 360;
const DEFAULT_HEIGHT = 260;
const DEFAULT_DURATION_MS = 6000;
const MIN_WIDTH = 240;
const MAX_WIDTH = 960;
const MIN_HEIGHT = 160;
const MAX_HEIGHT = 900;
const MIN_DURATION_MS = 300;
const MAX_DURATION_MS = 24 * 60 * 60 * 1000;
const MAX_ACTIONS = 5;
const MAX_NOTICES = 8;
const VIEWPORT_MARGIN = 8;
const ANCHOR_GAP = 12;
const CASCADE_OFFSET = 10;
const MAX_CASCADE_STEPS = 4;

export const SIDEBAR_NOTICE_LIMITS = Object.freeze({
    minWidth: MIN_WIDTH,
    maxWidth: MAX_WIDTH,
    minHeight: MIN_HEIGHT,
    maxHeight: MAX_HEIGHT,
    minDurationMs: MIN_DURATION_MS,
    maxDurationMs: MAX_DURATION_MS,
    maxActions: MAX_ACTIONS,
    maxNotices: MAX_NOTICES
});

function plainObject(value) {
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

function text(value, fallback = "") {
    return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function boundedInteger(value, fallback, minimum, maximum, field) {
    if (value == null) {
        return fallback;
    }
    if (!Number.isInteger(value)) {
        throw new TypeError(`${field} 必须是整数`);
    }
    return Math.min(maximum, Math.max(minimum, value));
}

function noticeError(onError, error) {
    if (typeof onError !== "function") return;
    try {
        onError(error);
    } catch {
        // 错误回显失败不能反向中断通知清理或侧栏状态同步。
    }
}

function normalizeAction(input, index) {
    const source = plainObject(input);
    if (!source) {
        throw new TypeError(`通知按钮 ${index + 1} 必须是对象`);
    }
    const id = text(source.id, `action-${index + 1}`);
    if (!ACTION_ID.test(id)) {
        throw new TypeError(`通知按钮 ID 非法：${id}`);
    }
    const label = text(source.label);
    if (!label || label.length > 48) {
        throw new TypeError(`通知按钮 ${id} 缺少合法标签`);
    }
    if (typeof source.onSelect !== "function") {
        throw new TypeError(`通知按钮 ${id} 缺少 onSelect`);
    }
    const tone = ACTION_TONES.has(source.tone) ? source.tone : "default";
    return Object.freeze({
        id,
        label,
        tone,
        disabled: source.disabled === true,
        closeOnSelect: source.closeOnSelect === true,
        onSelect: source.onSelect
    });
}

/**
 * 规范化模块发起的通知参数。尺寸由模块提出，框架在安全范围内夹取。
 *
 * @param {string} moduleId 调用模块 ID
 * @param {string} moduleTitle 模块标题
 * @param {unknown} input 通知参数
 * @returns {Readonly<object>} 规范化通知
 */
export function normalizeSidebarNoticeOptions(moduleId, moduleTitle, input) {
    if (!MODULE_ID.test(String(moduleId ?? ""))) {
        throw new TypeError("通知模块 ID 非法");
    }
    const source = plainObject(input);
    if (!source) {
        throw new TypeError("通知参数必须是对象");
    }
    if (typeof source.renderBody !== "function") {
        throw new TypeError("通知缺少 renderBody");
    }
    const actionsInput = source.actions == null ? [] : source.actions;
    if (!Array.isArray(actionsInput) || actionsInput.length > MAX_ACTIONS) {
        throw new TypeError(`通知按钮必须是 0 到 ${MAX_ACTIONS} 项的数组`);
    }
    const actions = Object.freeze(actionsInput.map(normalizeAction));
    const actionIds = new Set();
    actions.forEach((action) => {
        if (actionIds.has(action.id)) {
            throw new TypeError(`通知按钮 ID 重复：${action.id}`);
        }
        actionIds.add(action.id);
    });
    const mode = MODES.has(source.mode) ? source.mode : "persistent";
    const durationMs = mode === "transient"
        ? boundedInteger(
            source.durationMs,
            DEFAULT_DURATION_MS,
            MIN_DURATION_MS,
            MAX_DURATION_MS,
            "durationMs"
        )
        : null;
    const key = source.key == null ? "" : text(source.key);
    if (key && !NOTICE_KEY.test(key)) {
        throw new TypeError(`通知 key 非法：${key}`);
    }
    const title = text(source.title, `${text(moduleTitle, moduleId)}通知`);
    if (title.length > 120) {
        throw new TypeError("通知标题过长");
    }
    return Object.freeze({
        key,
        title,
        mode,
        durationMs,
        width: boundedInteger(source.width, DEFAULT_WIDTH, MIN_WIDTH, MAX_WIDTH, "width"),
        height: boundedInteger(source.height, DEFAULT_HEIGHT, MIN_HEIGHT, MAX_HEIGHT, "height"),
        actions,
        renderBody: source.renderBody
    });
}

/**
 * 按模块导航行右侧锚点计算通知矩形。纯函数，便于验证视口夹取与同锚点错位。
 *
 * @param {{anchor: {left: number, top: number, right: number, bottom: number}, viewportWidth: number, viewportHeight: number, width: number, height: number, cascade?: number}} input 输入
 * @returns {{left: number, top: number, width: number, height: number}} 视口内矩形
 */
export function clampSidebarNoticeRect({
    anchor,
    viewportWidth,
    viewportHeight,
    width,
    height,
    cascade = 0
}) {
    const viewportW = Math.max(0, Number(viewportWidth) || 0);
    const viewportH = Math.max(0, Number(viewportHeight) || 0);
    const maxWidth = Math.max(1, viewportW - VIEWPORT_MARGIN * 2);
    const maxHeight = Math.max(1, viewportH - VIEWPORT_MARGIN * 2);
    const finalWidth = Math.min(width, maxWidth);
    const finalHeight = Math.min(height, maxHeight);
    const step = Math.min(MAX_CASCADE_STEPS, Math.max(0, Number(cascade) || 0));
    const offset = step * CASCADE_OFFSET;
    const preferredLeft = Math.max(0, Number(anchor?.right) || 0) + ANCHOR_GAP;
    const preferredTop = Math.max(0, Number(anchor?.top) || 0) + offset;
    return Object.freeze({
        left: Math.max(
            VIEWPORT_MARGIN,
            Math.min(preferredLeft, viewportW - finalWidth - VIEWPORT_MARGIN)
        ),
        top: Math.max(
            VIEWPORT_MARGIN,
            Math.min(preferredTop, viewportH - finalHeight - VIEWPORT_MARGIN)
        ),
        width: finalWidth,
        height: finalHeight
    });
}

/**
 * 创建侧栏通知控制器。
 *
 * @param {{layer: HTMLElement, enterModule: (moduleId: string) => unknown, onChange?: () => void, onError?: (error: unknown) => void}} input 输入
 * @returns {object} 控制器
 */
export function createSidebarNoticeController({ layer, enterModule, onChange, onError } = {}) {
    if (!layer || typeof layer.replaceChildren !== "function") {
        throw new TypeError("侧栏通知缺少挂载层");
    }
    if (typeof enterModule !== "function") {
        throw new TypeError("侧栏通知缺少模块跳转回调");
    }
    const notices = new Map();
    const order = [];
    let sequence = 0;
    let frame = null;
    const stateChanged = typeof onChange === "function" ? onChange : null;

    function notifyStateChange() {
        if (!stateChanged) return;
        try {
            stateChanged();
        } catch (error) {
            noticeError(onError, error);
        }
    }

    const anchorFor = (moduleId) => layer.ownerDocument.querySelector(
        `.nav-item--module[data-module-id="${moduleId}"]`
    );

    const schedulePosition = () => {
        if (frame != null) return;
        frame = window.requestAnimationFrame(() => {
            frame = null;
            positionAll();
        });
    };

    const sidebar = layer.ownerDocument.querySelector("#sidebar");
    const sidebarObserver = new MutationObserver(schedulePosition);
    if (sidebar) sidebarObserver.observe(sidebar, { attributes: true, attributeFilter: ["class"] });

    function positionAll() {
        if (frame != null) {
            window.cancelAnimationFrame(frame);
            frame = null;
        }
        if (!order.length) return;
        const fallback = sidebar?.getBoundingClientRect();
        const collapsedDesktop = fallback && window.matchMedia("(min-width: 821px)").matches
            && !sidebar.classList.contains("is-expanded");
        const railWidth = collapsedDesktop
            ? Number.parseFloat(getComputedStyle(sidebar).getPropertyValue("--sidebar-width"))
            : NaN;
        const cascadeByModule = new Map();
        order.forEach((id) => {
            const record = notices.get(id);
            if (!record || record.closing) return;
            const anchor = anchorFor(record.moduleId);
            if (anchor) {
                const rect = anchor.getBoundingClientRect();
                record.lastAnchor = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
            }
            const cascade = cascadeByModule.get(record.moduleId) ?? 0;
            cascadeByModule.set(record.moduleId, cascade + 1);
            const anchorRect = record.lastAnchor ?? (fallback
                ? { left: fallback.left, top: 96, right: fallback.right, bottom: 140 }
                : { left: 0, top: 96, right: 72, bottom: 140 });
            const placed = clampSidebarNoticeRect({
                anchor: Number.isFinite(railWidth)
                    ? { ...anchorRect, right: Math.min(anchorRect.right, fallback.left + railWidth) }
                    : anchorRect,
                viewportWidth: window.innerWidth,
                viewportHeight: window.innerHeight,
                width: record.width,
                height: record.height,
                cascade
            });
            const icon = anchor?.querySelector(".nav-icon") ?? anchor;
            const iconRect = icon?.getBoundingClientRect();
            record.node.toggleAttribute("data-tail", Boolean(iconRect && iconRect.right > 0
                && placed.left > (iconRect.left + iconRect.right) / 2));
            if (iconRect) {
                const centerY = (iconRect.top + iconRect.bottom) / 2;
                record.node.style.setProperty("--notice-tail-y", `${centerY - placed.top - 1}px`);
            }
            record.node.style.left = `${placed.left}px`;
            record.node.style.top = `${placed.top}px`;
            record.node.style.width = `${placed.width}px`;
            record.node.style.height = `${placed.height}px`;
        });
    }

    function startTransientTimer(record) {
        if (!record || record.mode !== "transient" || record.closing || record.removed) return;
        record.startedAt = performance.now();
        if (!record.paused) {
            record.timer = window.setTimeout(
                () => dismiss(record.moduleId, record.key),
                record.remainingMs
            );
        }
    }

    function updateTimerPause(record) {
        if (!record || record.mode !== "transient" || record.closing || record.removed) return;
        const shouldPause = record.hovered || record.focused;
        if (shouldPause && !record.paused) {
            if (record.timer != null) {
                window.clearTimeout(record.timer);
                record.timer = null;
                record.remainingMs = Math.max(0, record.remainingMs - (performance.now() - record.startedAt));
            }
            record.paused = true;
            return;
        }
        if (!shouldPause && record.paused) {
            record.paused = false;
            record.startedAt = performance.now();
            record.timer = window.setTimeout(() => dismiss(record.moduleId, record.key), record.remainingMs);
        }
    }

    function remove(record) {
        if (!record || record.removed) return;
        record.removed = true;
        if (record.timer != null) {
            window.clearTimeout(record.timer);
            record.timer = null;
        }
        if (typeof record.cleanup === "function") {
            try {
                record.cleanup();
            } catch (error) {
                noticeError(onError, error);
            }
        }
        record.node.remove();
        notices.delete(record.id);
        const index = order.indexOf(record.id);
        if (index >= 0) order.splice(index, 1);
        notifyStateChange();
    }

    function dismiss(moduleId, key) {
        const record = [...notices.values()].find((entry) =>
            entry.moduleId === moduleId && (key == null || entry.key === key));
        if (!record || record.closing) return;
        record.closing = true;
        record.node.dataset.motionState = "closing";
        if (record.timer != null) {
            window.clearTimeout(record.timer);
            record.timer = null;
        }
        if (typeof record.onDismiss === "function") {
            try {
                record.onDismiss();
            } catch (error) {
                noticeError(onError, error);
            }
        }
        if (layer.ownerDocument.documentElement.dataset.motion === "none") {
            remove(record);
            return;
        }
        window.setTimeout(() => remove(record), 240);
    }

    function dismissModule(moduleId) {
        [...notices.values()]
            .filter((record) => record.moduleId === moduleId)
            .forEach((record) => dismiss(record.moduleId, record.key));
    }

    function show(module, options) {
        const normalized = normalizeSidebarNoticeOptions(
            module?.moduleId,
            module?.title,
            options
        );
        const key = normalized.key || `notice-${++sequence}`;
        const noticeId = `${module.moduleId}:${key}`;
        const previous = notices.get(noticeId);
        if (previous) {
            remove(previous);
        }
        while (notices.size >= MAX_NOTICES) {
            const oldest = notices.get(order[0]);
            if (!oldest) break;
            remove(oldest);
        }

        const node = layer.ownerDocument.createElement("section");
        node.className = "module-sidebar-notice";
        node.dataset.moduleId = module.moduleId;
        node.dataset.noticeKey = key;
        node.dataset.motionScope = "module-sidebar-notice";
        node.dataset.motionState = "opening";
        node.dataset.motionPhase = "active";
        node.setAttribute("role", "dialog");
        node.setAttribute("aria-modal", "false");
        node.style.zIndex = String(++sequence + 100);
        node.tabIndex = -1;

        const titleId = `module-sidebar-notice-title-${sequence}`;
        const title = layer.ownerDocument.createElement("h2");
        title.id = titleId;
        title.className = "sr-only";
        title.textContent = normalized.title;
        node.setAttribute("aria-labelledby", titleId);

        const close = layer.ownerDocument.createElement("button");
        close.type = "button";
        close.className = "module-sidebar-notice__close";
        close.setAttribute("aria-label", "关闭通知");
        close.innerHTML = icon("close", 14);
        close.dataset.sidebarNoticeControl = "close";

        const body = layer.ownerDocument.createElement("div");
        body.className = "module-sidebar-notice__body";
        body.tabIndex = 0;
        body.setAttribute("role", "button");
        body.setAttribute("aria-label", `${normalized.title}，进入${module?.title ?? module.moduleId}`);

        const footer = layer.ownerDocument.createElement("footer");
        footer.className = "module-sidebar-notice__actions";
        footer.hidden = normalized.actions.length === 0;

        const record = {
            id: noticeId,
            key,
            moduleId: module.moduleId,
            node,
            body,
            width: normalized.width,
            height: normalized.height,
            mode: normalized.mode,
            durationMs: normalized.durationMs,
            remainingMs: normalized.durationMs ?? 0,
            startedAt: performance.now(),
            timer: null,
            paused: false,
            hovered: false,
            focused: false,
            cleanup: null,
            closing: false,
            removed: false,
            lastAnchor: null,
            onDismiss: null
        };

        const enter = (event) => {
            const control = event.target.closest(
                "button, a, input, select, textarea, [role='button']"
            );
            if (control && control !== body) {
                return;
            }
            dismissModule(module.moduleId);
            Promise.resolve(enterModule(module.moduleId)).catch((error) => noticeError(onError, error));
        };
        body.addEventListener("click", enter);
        body.addEventListener("keydown", (event) => {
            if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                enter(event);
            }
        });
        close.addEventListener("click", (event) => {
            event.stopPropagation();
            dismiss(module.moduleId, key);
        });

        normalized.actions.forEach((action) => {
            const button = layer.ownerDocument.createElement("button");
            button.type = "button";
            button.className = "module-sidebar-notice__action";
            button.dataset.tone = action.tone;
            button.dataset.sidebarNoticeControl = action.id;
            button.textContent = action.label;
            button.disabled = action.disabled;
            button.addEventListener("click", async (event) => {
                event.stopPropagation();
                if (button.disabled) return;
                button.disabled = true;
                try {
                    await action.onSelect({ dismiss: () => dismiss(module.moduleId, key) });
                    if (action.closeOnSelect) dismiss(module.moduleId, key);
                } catch (error) {
                    noticeError(onError, error);
                } finally {
                    if (!record.removed) button.disabled = false;
                }
            });
            footer.append(button);
        });

        const surface = layer.ownerDocument.createElement("div");
        surface.className = "module-sidebar-notice__surface";
        surface.append(title, close, body, footer);
        node.append(surface);
        layer.append(node);
        notices.set(noticeId, record);
        order.push(noticeId);
        notifyStateChange();
        positionAll();
        window.requestAnimationFrame(() => {
            if (!record.removed && !record.closing) node.dataset.motionState = "open";
        });

        const pause = () => {
            if (record.hovered) return;
            record.hovered = true;
            updateTimerPause(record);
            notifyStateChange();
        };
        const resume = () => {
            record.hovered = false;
            updateTimerPause(record);
            notifyStateChange();
        };
        const focusIn = () => {
            if (record.focused) return;
            record.focused = true;
            updateTimerPause(record);
            notifyStateChange();
        };
        const focusOut = () => {
            record.focused = false;
            updateTimerPause(record);
            notifyStateChange();
        };
        node.addEventListener("pointerenter", pause);
        node.addEventListener("pointerleave", resume);
        node.addEventListener("focusin", focusIn);
        node.addEventListener("focusout", focusOut);

        Promise.resolve(normalized.renderBody(body, {
            moduleId: module.moduleId,
            dismiss: () => dismiss(module.moduleId, key)
        })).then((cleanup) => {
            if (record.removed) {
                if (typeof cleanup === "function") cleanup();
                return;
            }
            record.cleanup = typeof cleanup === "function" ? cleanup : null;
            startTransientTimer(record);
        }).catch((error) => {
            if (record.removed) return;
            body.replaceChildren();
            const message = layer.ownerDocument.createElement("p");
            message.className = "module-sidebar-notice__error";
            message.textContent = "通知内容加载失败。";
            body.append(message);
            noticeError(onError, error);
            startTransientTimer(record);
        });

        return Object.freeze({
            id: key,
            dismiss: () => dismiss(module.moduleId, key)
        });
    }

    function syncModules(moduleIds) {
        const visible = moduleIds instanceof Set ? moduleIds : new Set(moduleIds ?? []);
        [...notices.values()]
            .filter((record) => !visible.has(record.moduleId))
            .forEach((record) => dismiss(record.moduleId, record.key));
    }

    function destroy() {
        sidebarObserver.disconnect();
        window.removeEventListener("resize", schedulePosition);
        window.removeEventListener("scroll", schedulePosition, true);
        if (frame != null) {
            window.cancelAnimationFrame(frame);
            frame = null;
        }
        [...notices.values()].forEach(remove);
        layer.replaceChildren();
    }

    window.addEventListener("resize", schedulePosition, { passive: true });
    window.addEventListener("scroll", schedulePosition, { passive: true, capture: true });

    return Object.freeze({
        show,
        dismiss,
        dismissModule,
        syncModules,
        positionAll,
        hasVisible: () => notices.size > 0,
        destroy
    });
}
