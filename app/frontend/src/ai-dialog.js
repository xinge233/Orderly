/**
 * 框架级独立 AI Dock。
 *
 * 职责：管理 AI 对话入口、独立 AI 计划、澄清、只读 Query 结果、执行进度与确认交互。
 * 它不使用旧版计划审查状态，也不直接持有宿主 API；模型请求、计划确认、设置与执行
 * 都通过 app.js 注入的回调完成。
 *
 * 状态来源：AI 设置来自宿主快照，回合结果来自 interpretGoal，计划执行结果来自
 * confirmAiPlan；拖动位置保存在本组件 localStorage，面板宽度通过注入的本地外观
 * 设置回调持久化。API Key 仅存在于输入控件和 Python 服务进程内，不进入本模块状态
 * 或浏览器存储。
 *
 * 边界：Java 宿主仍是契约校验、授权、执行、快照、审计和回滚的唯一控制面；本组件
 * 只负责界面状态、交互动画和结果呈现，失败时不得伪造计划或执行成功。
 */
import { mountAiChatAttachments } from "./ai-chat-attachments.js";
import { icon, normalizeAiIcon, paintAiIcon } from "./icons.js";
import { memoryLevelLabels, memoryProposalRequest, permanentReplacement } from "./ai-memory.js";
import {
    buildQueryPayloadView,
    EVENT_ORIGIN,
    formatQueryValue,
    normalizeAiQueryResponse,
    normalizeQueryView,
    resolveQueryPath,
    summarizeQueryPayload
} from "./models.js";
import {
    AI_PANEL_WIDTH_LIMITS,
    normalizeAiPanelWidth
} from "./settings.js";

const AI_RISK_ORDER = Object.freeze({
    READ_ONLY: 0,
    WRITE: 1,
    DELETE: 2
});

const AI_RISK_LABEL = Object.freeze({
    READ_ONLY: "只读",
    WRITE: "写入",
    DELETE: "删除"
});

const AI_PROGRESS_HIDE_DELAY_MS = 140;
const AI_RUNNING_LEAVE_DELAY_MS = 120;
const AI_DRAG_THRESHOLD_PX = 6;
const AI_SNAP_DISTANCE_PX = 76;
const AI_PANEL_RESIZE_STEP_PX = 16;
const AI_PANEL_RESIZE_FINE_STEP_PX = 4;
const AI_PANEL_MOBILE_QUERY = "(max-width: 620px)";
const AI_POSITION_STORAGE_KEY = "orderly.ai.dock.position.v1";
const AI_VIEWPORT_MARGIN_PX = 20;
const AI_EDGE_RANGE_PX = 16;
const AI_COMPOSER_POINTER_BIAS_PX = 12;
// The full submit track and gaps reserve 88px at the end, versus a 12px input start inset.
const AI_COMPOSER_INPUT_CENTER_SHIFT_PX = (88 - 12) / 2;
const AI_COMPOSER_MIN_SPAN_PX = 340;
// 72px button, 8px end inset + 8px gap, plus space inside the editable field.
const AI_COMPOSER_FULL_ACTION_CLEARANCE_PX = 92;
const AI_INVOCATION_TYPES = new Set(["STEP", "QUERY"]);
const AI_INVOCATION_PHASES = Object.freeze({
    STEP: Object.freeze({
        RUNNING: "running",
        COMPLETED: "success",
        FAILED: "failure"
    }),
    QUERY: Object.freeze({
        RUNNING: "running",
        OK: "success",
        TRUNCATED: "success",
        FAILED: "failure"
    })
});
const AI_INVOCATION_ORIGINS = new Set([
    EVENT_ORIGIN.AI_DIRECT,
    EVENT_ORIGIN.AI_QUERY,
    EVENT_ORIGIN.AI_PLAN
]);

function normalizeSettings(value) {
    return {
        configured: value?.configured === true,
        mode: value?.mode === "CUSTOM" ? "CUSTOM" : "DEEPSEEK",
        allowDeleteDirect: value?.allowDeleteDirect === true,
        baseUrl: typeof value?.baseUrl === "string" ? value.baseUrl : "",
        model: typeof value?.model === "string" ? value.model : ""
    };
}

/**
 * 从当前 AI 回合的宿主事件中解析模块调用的短时状态。
 *
 * 历史 SSE 重放和非 AI 来源都不会通过校验；时间戳缺失时也保守忽略，避免把重连
 * 快照误当成正在进行的新调用。
 *
 * @param {object} event 已归一化事件
 * @param {number} startedAt 当前 AI 回合开始时间
 * @returns {{moduleId: string, phase: string, status: string, stepId: string} | null}
 *     模块调用状态；不应提示时为 null
 */
export function invocationEventActivity(event, startedAt = 0) {
    const started = Number(startedAt);
    if (!Number.isFinite(started) || started <= 0) {
        return null;
    }
    const type = String(event?.type ?? "").trim().toUpperCase();
    const status = String(event?.status ?? "").trim().toUpperCase();
    const origin = String(event?.origin ?? "").trim().toUpperCase();
    const moduleId = String(event?.moduleId ?? "").trim();
    const timeValue = Number(event?.timeValue);
    if (!AI_INVOCATION_TYPES.has(type)
        || !AI_INVOCATION_ORIGINS.has(origin)
        || !moduleId
        || !Number.isFinite(timeValue)
        || timeValue < started) {
        return null;
    }
    const phase = AI_INVOCATION_PHASES[type]?.[status] ?? "";
    if (!phase) {
        return null;
    }
    return Object.freeze({
        moduleId,
        phase,
        status,
        stepId: String(event?.stepId ?? "").trim()
    });
}

/**
 * 保留只返回进行中模块的兼容入口，供调用轨迹和高亮动画使用。
 *
 * @param {object} event 已归一化事件
 * @param {number} startedAt 当前 AI 回合开始时间
 * @returns {string} 模块 id；非进行中事件返回空字符串
 */
export function invocationEventModuleId(event, startedAt = 0) {
    const activity = invocationEventActivity(event, startedAt);
    return activity?.phase === "running" ? activity.moduleId : "";
}

/**
 * 计算收起态 Dock 周围可摆放的输入区与计划面板几何。
 *
 * 优先向左伸展，输入区与球心对齐，靠近窗口边缘时再夹紧。
 * 计划面板仍放在输入区上方或下方空间较大的一侧。
 *
 * 副作用：无。
 *
 * @param {object} input 几何与尺寸
 * @param {number} input.dockLeft Dock 视口左坐标
 * @param {number} input.dockTop Dock 视口上坐标
 * @param {number} [input.dockWidth=58] Dock 宽度
 * @param {number} [input.dockHeight=58] Dock 高度
 * @param {number} input.viewportWidth 视口宽度
 * @param {number} input.viewportHeight 视口高度
 * @param {number} [input.margin=12] 视口安全边距
 * @param {number} [input.gap=12] 面板间距
 * @param {number} [input.composerWidth=720] 首选输入区宽度
 * @param {number} [input.composerHeight=68] 输入区高度
 * @param {number} [input.pointerOffsetX=0] 点击点相对小球中心的横向偏移
 * @param {number} [input.composerAnchorOffset] 输入行中心距输入区顶部的距离
 * @param {number} [input.planWidth=460] 首选面板宽度
 * @param {number} [input.planContentHeight=420] 计划内容自然高度
 * @param {boolean} [input.composerOpen=true] 输入区是否打开
 * @returns {{
 *     horizontal: "left" | "right",
 *     vertical: "above" | "below",
 *     availableWidth: number,
 *     compactComposerAction: boolean,
 *     composerOpen: boolean,
 *     composerWidth: number,
 *     composerHeight: number,
 *     planWidth: number,
 *     maxPlanHeight: number,
 *     composerBox: {left: number, right: number, top: number, bottom: number},
 *     planBox: {left: number, right: number, top: number, bottom: number}
 * }} 视口内布局
 */
export function resolveAiSurfaceLayout({
    dockLeft,
    dockTop,
    dockWidth = 58,
    dockHeight = 58,
    viewportWidth,
    viewportHeight,
    margin = AI_VIEWPORT_MARGIN_PX,
    gap = 12,
    composerWidth = 720,
    composerHeight = 68,
    pointerOffsetX = 0,
    composerAnchorOffset = composerHeight / 2,
    planWidth = AI_PANEL_WIDTH_LIMITS.default,
    planContentHeight = 420,
    composerOpen = true
}) {
    const safeWidth = Math.max(1, viewportWidth - (margin * 2));
    const dockRight = dockLeft + dockWidth;
    const dockBottom = dockTop + dockHeight;
    const atLeft = dockLeft <= margin + AI_EDGE_RANGE_PX;
    const atRight = dockRight >= viewportWidth - margin - AI_EDGE_RANGE_PX;
    const atTop = dockTop <= margin + AI_EDGE_RANGE_PX;
    const atBottom = dockBottom >= viewportHeight - margin - AI_EDGE_RANGE_PX;
    const edgeAligned = atLeft || atRight;
    const spaceOnRight = Math.max(0, viewportWidth - margin - (atLeft ? margin : dockLeft));
    const spaceOnLeft = Math.max(0, (atRight ? viewportWidth - margin : dockRight) - margin);
    const preferredLeftWidth = Math.min(composerWidth, AI_PANEL_WIDTH_LIMITS.default, safeWidth);
    const horizontal = atRight || (!atLeft
        && (spaceOnLeft >= preferredLeftWidth || spaceOnLeft >= spaceOnRight)) ? "left" : "right";
    const availableWidth = Math.max(
        1,
        Math.min(safeWidth, horizontal === "right" ? spaceOnRight : spaceOnLeft)
    );
    // Keep the pointer just to the right of the editable track's center.
    // Reduce the width near edges before falling back to a clamped position.
    const anchorX = dockLeft + dockWidth / 2
        + Math.max(-dockWidth / 2, Math.min(dockWidth / 2, pointerOffsetX));
    const preferredWidth = Math.min(composerWidth, safeWidth);
    const minimumWidth = Math.min(preferredWidth, AI_COMPOSER_MIN_SPAN_PX);
    const preferredCenter = anchorX + AI_COMPOSER_INPUT_CENTER_SHIFT_PX - AI_COMPOSER_POINTER_BIAS_PX;
    const centeredWidth = 2 * Math.min(preferredCenter - margin, viewportWidth - margin - preferredCenter);
    const resolvedComposerWidth = edgeAligned
        ? Math.min(preferredWidth, Math.max(minimumWidth, planWidth))
        : Math.max(minimumWidth, Math.min(preferredWidth, centeredWidth));
    const rightmost = viewportWidth - margin - resolvedComposerWidth;
    const composerLeft = edgeAligned
        ? (horizontal === "left" ? rightmost : margin)
        : Math.max(margin, Math.min(preferredCenter - resolvedComposerWidth / 2, rightmost));
    const composerRight = composerLeft + resolvedComposerWidth;
    const compactComposerAction = edgeAligned
        ? resolvedComposerWidth < AI_COMPOSER_MIN_SPAN_PX
        : composerRight - anchorX < AI_COMPOSER_FULL_ACTION_CLEARANCE_PX;
    const resolvedPlanWidth = Math.min(planWidth, availableWidth);
    const centeredTop = dockBottom - dockHeight / 2 - composerAnchorOffset;
    const lowestTop = viewportHeight - margin - composerHeight;
    const composerTop = Math.max(margin, Math.min(
        atTop ? margin : atBottom ? lowestTop : centeredTop,
        lowestTop
    ));
    const composerBottom = composerTop + composerHeight;
    const composerBox = {
        left: composerLeft,
        right: composerRight,
        top: composerTop,
        bottom: composerBottom
    };
    const spaceAbove = Math.max(0, composerBox.top - margin - gap);
    const spaceBelow = Math.max(
        0,
        viewportHeight - margin - composerBox.bottom - gap
    );
    const vertical = spaceAbove >= spaceBelow ? "above" : "below";
    const maxPlanHeight = Math.max(
        0,
        Math.min(viewportHeight * 0.64, vertical === "above" ? spaceAbove : spaceBelow)
    );
    const visiblePlanHeight = Math.min(planContentHeight, maxPlanHeight);
    const planLeft = atLeft ? margin : dockLeft;
    const planRight = atRight ? viewportWidth - margin : dockRight;
    const planHorizontalBox = horizontal === "right"
        ? { left: planLeft, right: planLeft + resolvedPlanWidth }
        : { left: planRight - resolvedPlanWidth, right: planRight };
    const planTop = vertical === "above"
        ? composerBox.top - gap - visiblePlanHeight
        : composerBox.bottom + gap;
    const planBottom = planTop + visiblePlanHeight;

    return {
        horizontal,
        vertical,
        availableWidth,
        compactComposerAction,
        composerOpen,
        composerWidth: resolvedComposerWidth,
        composerHeight,
        planWidth: resolvedPlanWidth,
        maxPlanHeight,
        composerBox,
        planBox: {
            ...planHorizontalBox,
            top: planTop,
            bottom: planBottom
        }
    };
}

/**
 * 按拖动方向和当前可用空间计算 AI 面板宽度。
 *
 * 面板从 Dock 向右展开时拖动右边缘，位移为正即变宽；向左展开时拖动左边缘，
 * 位移为负才变宽。结果同时受用户上限和当前视口可用空间限制。
 *
 * @param {object} input 调宽参数
 * @param {number} input.startWidth 起始宽度
 * @param {number} input.deltaX 指针水平位移
 * @param {"left" | "right"} [input.edge] 当前可拖动边缘
 * @param {number} [input.minimum] 最小宽度
 * @param {number} [input.maximum] 最大宽度
 * @param {number} [input.availableWidth] 当前视口可用空间
 * @returns {number} 夹紧后的整数像素宽度
 */
export function resolveAiPanelResizeWidth({
    startWidth = AI_PANEL_WIDTH_LIMITS.default,
    deltaX = 0,
    edge = "right",
    minimum = AI_PANEL_WIDTH_LIMITS.minimum,
    maximum = AI_PANEL_WIDTH_LIMITS.maximum,
    availableWidth = maximum
} = {}) {
    const rawStart = Number(startWidth);
    const rawDelta = Number(deltaX);
    const rawMaximum = Number(maximum);
    const rawMinimum = Number(minimum);
    const rawAvailable = Number(availableWidth);
    const safeMaximum = Math.max(
        1,
        Math.min(
            Number.isFinite(rawMaximum) ? rawMaximum : AI_PANEL_WIDTH_LIMITS.maximum,
            Number.isFinite(rawAvailable) ? rawAvailable : AI_PANEL_WIDTH_LIMITS.maximum
        )
    );
    const safeMinimum = Math.min(
        safeMaximum,
        Number.isFinite(rawMinimum) ? rawMinimum : AI_PANEL_WIDTH_LIMITS.minimum
    );
    const base = Number.isFinite(rawStart)
        ? rawStart
        : AI_PANEL_WIDTH_LIMITS.default;
    const delta = Number.isFinite(rawDelta) ? rawDelta : 0;
    const candidate = edge === "left" ? base - delta : base + delta;
    return Math.round(Math.min(safeMaximum, Math.max(safeMinimum, candidate)));
}

/**
 * 只有界面完全收起、没有在途请求且不在动画中时才允许拖动。
 * 点外收起保留对话模式和草稿，不能只检查 mode 是否为 collapsed。
 *
 * 副作用：无。
 *
 * @param {{mode?: string, composerOpen?: boolean, panelOpen?: boolean, busy?: boolean, morphing?: boolean, snapAnimating?: boolean}} state dock 状态
 * @returns {boolean} 是否允许拖动
 */
export function canDragAiDock({
    mode = "collapsed",
    composerOpen = false,
    panelOpen = false,
    busy = false,
    morphing = false,
    snapAnimating = false
} = {}) {
    return ["collapsed", "unconfigured", "composing", "chatting"].includes(mode)
        && composerOpen !== true
        && panelOpen !== true
        && busy !== true
        && morphing !== true
        && snapAnimating !== true;
}

/**
 * 计算 dock 左上角需要滑动到的默认吸附位置。
 *
 * 副作用：无。
 *
 * @param {{dockWidth: number, dockHeight: number, snapCenter: {x: number, y: number}}} input 几何
 * @returns {{x: number, y: number}} 目标左上角
 */
export function resolveAiSnapPosition({ dockWidth, dockHeight, snapCenter }) {
    return {
        x: snapCenter.x - (dockWidth / 2),
        y: snapCenter.y - (dockHeight / 2)
    };
}

/**
 * 选择更高的风险等级。
 *
 * 副作用：无。
 *
 * @param {string} left 风险等级
 * @param {string} right 风险等级
 * @returns {"READ_ONLY" | "WRITE" | "DELETE"} 较高风险
 */
export function higherAiRisk(left, right) {
    return (AI_RISK_ORDER[right] ?? 0) > (AI_RISK_ORDER[left] ?? 0)
        ? right
        : left;
}

/**
 * 规范化执行状态。
 *
 * 副作用：无。
 *
 * @param {unknown} value 原始状态
 * @returns {string} 小写状态
 */
export function normalizeExecutionStatus(value) {
    return String(value ?? "").trim().toLowerCase();
}

/**
 * 判断执行是否已经成功完成。
 *
 * 副作用：无。
 *
 * @param {object | null} execution 执行记录
 * @returns {boolean} 是否成功
 */
export function executionSucceeded(execution) {
    if (!["completed", "success", "succeeded"].includes(
        normalizeExecutionStatus(execution?.status)
    )) {
        return false;
    }
    const steps = Array.isArray(execution?.steps) ? execution.steps : [];
    return steps.every(stepCompleted);
}

function stepCompleted(step) {
    return ["completed", "success", "succeeded"].includes(normalizeExecutionStatus(step?.status));
}

// 仅显示模块的单行用户提示。不展开参数、快照或原始输出，也不将路径、凭据、JSON 带到输入框。
function receiptText(value) {
    if (typeof value !== "string") return "";
    const text = value.trim();
    if (text.length > 400 || /[\p{Cc}\p{Cf}\u2028\u2029{}]|^\[/u.test(text)) return "";
    if (/\\|[a-z]:\/|(?:^|[\s"':：=「《“(（])\/|\/\/|\/(?:home|Users|private|tmp|var)\//iu.test(text)) return "";
    if (/\b(?:api[_-]?key|token|password|authorization)\s*[:=：]|\bbearer\s+|\bsk-[\w-]{8,}|\b[a-f0-9]{64}\b/iu.test(text)) return "";
    return text.replace(/[。；]+$/u, "");
}

function completedDetails(completed) {
    const parts = completed.slice(0, 3).map((step) => {
        const title = receiptText(step.title);
        return receiptText(step.message) || (title ? `已完成「${title}」` : "");
    }).filter(Boolean);
    if (completed.length > 3) parts.push(`其余 ${completed.length - 3} 个动作见历史记录`);
    return parts.length ? `${parts.join("；")}。` : "";
}

/** 已回滚的步骤仍保留原成功摘要。先核对终态，再决定哪些步骤可以显示。 */
export function buildExecutionReceipt(record, { label = "AI 计划", error } = {}) {
    if (error) {
        const reason = receiptText(error) || "宿主请求异常";
        return { status: "failed", summary: `${label}未能确认执行结果：${reason}。如已提交，可在历史中核对。` };
    }
    const steps = Array.isArray(record?.steps) ? record.steps : [];
    const status = normalizeExecutionStatus(record?.status);
    const completed = steps.filter(stepCompleted);
    const count = steps.length ? `（${completed.length}/${steps.length} 个动作）` : "";
    if (executionSucceeded(record)) {
        const detail = completedDetails(completed);
        const head = steps.length === 1 && detail ? "" : `${label}执行完成${count}。`;
        return { status: "completed", summary: head + detail };
    }

    const rolledBack = steps.filter((step) => normalizeExecutionStatus(step?.status) === "rolled_back").length;
    const rollbackFailed = ["failed_partially_rolled_back", "partially_rolled_back", "rollback_failed"].includes(status)
        || steps.some((step) => normalizeExecutionStatus(step?.status) === "rollback_failed");
    const reason = receiptText(executionFailureMessage(record, false));
    let summary;
    if (rollbackFailed) {
        summary = "回滚未全部成功，请在历史记录中核对当前状态。";
    } else if (status === "rolled_back" || rolledBack > 0) {
        const prefix = status === "failed_rolled_back" ? "执行失败，" : "";
        summary = `${prefix}已回滚${rolledBack ? ` ${rolledBack} 个动作` : ""}。`;
    } else if (["cancelled", "canceled"].includes(status)) {
        return { status: "cancelled", summary: "任务已取消。" + completedDetails(completed) };
    } else if (status === "partial") {
        summary = `仅部分完成${count}。` + completedDetails(completed);
    } else if (["failed_rolled_back", "failed", "rejected"].includes(status)) {
        summary = status === "rejected" ? "执行被拒绝。" : "执行失败。";
    } else {
        summary = "未能确认执行结果，请在历史记录中核对。";
    }
    return { status: "failed", summary: label + summary + (reason ? `原因：${reason}。` : "") };
}

/**
 * 从执行记录提取真实失败原因。
 *
 * 副作用：无。
 *
 * @param {object | null} execution 执行记录
 * @param {boolean} fallback 未收到明确错误时是否使用状态说明
 * @returns {string} 可展示原因
 */
export function executionFailureMessage(execution, fallback = true) {
    const steps = Array.isArray(execution?.steps) ? execution.steps : [];
    const failed = steps.find((step) =>
        [
            "failed",
            "failed_partially_rolled_back",
            "failed_rolled_back",
            "partially_rolled_back",
            "rejected",
            "rollback_failed"
        ].includes(normalizeExecutionStatus(step?.status))
    );
    if (failed?.message) {
        return String(failed.message);
    }
    if (!fallback) return "";
    const labels = {
        failed: "执行失败",
        failed_partially_rolled_back: "执行失败，部分动作未能回滚",
        failed_rolled_back: "执行失败，已完成自动回滚",
        partial: "部分动作未完成",
        partially_rolled_back: "执行仅部分回滚",
        rejected: "执行被拒绝",
        rollback_failed: "执行失败且回滚失败",
        rolled_back: "执行已回滚"
    };
    return labels[normalizeExecutionStatus(execution?.status)]
        ?? "宿主未返回成功执行记录";
}

/**
 * 获取需要重新读取数据的已完成模块。
 *
 * 副作用：无。
 *
 * @param {object | null} execution 执行记录
 * @returns {string[]} 模块 id
 */
export function executionCompletedModules(execution) {
    const status = normalizeExecutionStatus(execution?.status);
    if (!["completed", "partial", "success", "succeeded"].includes(status)) {
        return [];
    }
    const steps = Array.isArray(execution?.steps) ? execution.steps : [];
    if (["completed", "success", "succeeded"].includes(status)
        && !executionSucceeded(execution)) {
        return [];
    }
    return [...new Set(steps
        .filter((step) => normalizeExecutionStatus(step?.status) === "completed")
        .map((step) => String(step?.moduleId ?? "").trim())
        .filter(Boolean))];
}

/**
 * 挂载独立 AI Dock，并返回只暴露宿主外壳所需动作的控制器。
 *
 * 组件内部使用单一 dialog 状态机派生输入区、计划、查询、进度和形变状态；所有模型
 * 与会话能力由注入回调提供，组件不构造宿主 API、不执行 Action，也不在失败时回退到
 * 本地规则。请求/运行代次用于丢弃过期异步结果，timer 与 invocationCleanups 负责
 * 统一关闭延迟任务和调用轨迹。
 *
 * 副作用：查询并绑定 dock 内 DOM、注册 document/window 监听器、恢复 localStorage
 * 中的 Dock 位置、读写 AI 面板宽度、创建动画/定时器，并在页面隐藏或 destroy 时
 * 清理长生命周期资源。
 *
 * @param {object} options 挂载配置
 * @param {HTMLElement} options.dock AI Dock 根节点
 * @param {HTMLElement} options.callLayer 非交互调用轨迹覆盖层
 * @param {() => Array<object>} options.getModules 当前可见模块提供器
 * @param {() => object} [options.getAiSettings] AI 设置快照提供器
 * @param {(settings: object) => Promise<object>} [options.saveAiSettings] 保存进程内 AI 设置
 * @param {() => Promise<object>} [options.clearAiSettings] 清除进程内临时凭据
 * @param {() => Promise<{ok?: boolean, message?: string}>} [options.testAiSettings] 测试模型连接
 * @param {(request: object) => Promise<object>} [options.interpretGoal] 提交带 clientRequestId 的 AI 回合
 * @param {(planId: string) => Promise<object>} [options.confirmAiPlan] 请求宿主确认并执行独立 AI 计划
 * @param {(actions: object[]) => Promise<object>} [options.confirmAiActions] 提交用户已确认的动作数组
 * @param {(request: object) => Promise<boolean>} [options.beforeAiTurn] 在请求模型前等待模块构建完成
 * @param {(settings: object) => void} [options.onAiSettingsChanged] 回传已归一化设置
 * @param {() => number} [options.getAiPanelWidth] 读取持久化的面板宽度
 * @param {(width: number) => void} [options.onAiPanelWidthChange] 保存面板宽度
 * @param {(activity: object) => void} [options.onModuleActivity] 同步侧栏模块调用状态
 * @param {(execution: object | null) => void} [options.onExecutionFinished] 通知框架刷新受影响模块
 * @param {(message: string, options?: {error?: boolean}) => void} [options.onNotice] 显示框架级提示
 * @returns {{
 *     setEnabled: (enabled: boolean) => void,
 *     reset: () => void,
 *     setAiSettings: (settings: object) => void,
 *     setPanelWidth: (width: number) => void,
 *     setIcon: (name: string) => void,
 *     setIconAssets: (assets: Record<string, string>) => void,
 *     openWithText: (text?: string) => void,
 *     destroy: () => void
 * }} Dock 控制器
 */
export function mountAiDialog({
    dock,
    callLayer,
    getModules,
    getAiSettings = () => ({}),
    saveAiSettings = async () => {
        throw new Error("AI 设置接口未配置。");
    },
    clearAiSettings = async () => ({}),
    testAiSettings = async () => ({ ok: true, message: "连接成功" }),
    interpretGoal = async () => {
        throw new Error("AI 自然语言接口未配置。");
    },
    confirmAiPlan = async () => {
        throw new Error("AI 计划确认接口未配置。");
    },
    confirmAiActions = async () => {
        throw new Error("AI 动作确认接口未配置。");
    },
    loadMemoryGreeting = async () => null,
    acknowledgeMemoryGreeting = async () => {},
    revokeMemoryGreeting = async () => {},
    loadMemory = async () => ({}),
    proposeMemory = async () => null,
    confirmMemory = async () => { throw new Error("记忆确认接口未配置。"); },
    openMemorySettings = () => {},
    sendChat = async () => { throw new Error("AI 聊天接口未配置。"); },
    previewChatAttachment = async () => { throw new Error("附件预览接口未配置。"); },
    loadChatAttachmentDestination = async () => null,
    resetChat = async () => {},
    openChatSettings = () => {},
    beforeAiTurn = async () => true,
    onAiSettingsChanged = () => {},
    getAiPanelWidth = () => AI_PANEL_WIDTH_LIMITS.default,
    onAiPanelWidthChange = () => {},
    onModuleActivity = () => {},
    onExecutionFinished = () => {},
    onClearTaskNotice = () => {},
    onNotice = () => {}
}) {
    if (!dock || !callLayer) {
        throw new Error("AI 对话框缺少必要挂载节点。");
    }

    const nodes = {
        launcher: dock.querySelector("#ai-launcher"),
        launcherIcon: dock.querySelector("#ai-launcher-icon"),
        composer: dock.querySelector("#ai-composer"),
        modeToolbar: dock.querySelector("#ai-conversation-modes"),
        taskMode: dock.querySelector("#ai-mode-task"),
        chatMode: dock.querySelector("#ai-mode-chat"),
        newChat: dock.querySelector("#ai-chat-new"),
        composerForm: dock.querySelector("#ai-composer-form"),
        composerToolbar: dock.querySelector("#ai-composer-toolbar"),
        inlineKey: dock.querySelector("#ai-inline-api-key"),
        composerInput: dock.querySelector("#ai-composer-input"),
        composerSend: dock.querySelector("#ai-send-button"),
        chatTaskSubmit: dock.querySelector("#ai-chat-task-submit"),
        executionReceipt: dock.querySelector("#ai-execution-receipt"),
        cancelTask: dock.querySelector("#ai-cancel-task"),
        sendIcon: dock.querySelector("#ai-send-icon"),
        plan: dock.querySelector("#ai-plan-panel"),
        resizer: dock.querySelector("#ai-panel-resizer"),
        planEyebrow: dock.querySelector(".ai-plan-panel__eyebrow"),
        planClose: dock.querySelector("#ai-plan-close"),
        planTitle: dock.querySelector("#ai-plan-title"),
        planList: dock.querySelector("#ai-plan-list"),
        risk: dock.querySelector("#ai-risk-indicator"),
        run: dock.querySelector("#ai-run-button"),
        progress: dock.querySelector("#ai-progress-popover"),
        progressTitle: dock.querySelector("#ai-progress-title"),
        progressList: dock.querySelector("#ai-progress-list"),
        snapTarget: document.querySelector("#ai-snap-target"),
        demoBadgeFull: dock.querySelector(".ai-demo-badge__full"),
        demoBadgeCompact: dock.querySelector(".ai-demo-badge__compact")
    };
    const missing = Object.entries(nodes).find(([, node]) => !node);
    if (missing) {
        throw new Error(`AI 对话框缺少节点：${missing[0]}`);
    }

    // WAAPI owns these surfaces; theme transitions must not compete for the same properties.
    nodes.launcher.style.transitionProperty = "none";
    nodes.composer.style.transitionProperty = "none";
    const morphHit = dock.querySelector("#ai-morph-hit");
    const workspaceResult = dock.querySelector("#ai-workspace-result");
    const workspaceCoveredControls = [
        nodes.composerToolbar,
        dock.querySelector("#ai-chat-attachments"),
        dock.querySelector("#ai-memory-greeting")
    ].filter(Boolean);
    const dockParent = dock.parentNode;
    const dockNext = dock.nextSibling;
    const workspaceComposerMeta = dock.querySelector("#chronicle-composer-meta");
    const workspaceComposerStatus = dock.querySelector("#chronicle-composer-status");
    const workspaceComposerMark = dock.querySelector(".chronicle-composer-mark");
    const workspaceComposerEntry = dock.querySelector("#chronicle-composer-entry");
    let workspace = null;
    let workspaceBackdropViewport = "";
    const workspaceComposerResize = typeof ResizeObserver === "function"
        ? new ResizeObserver(updateExpandedGeometry) : null;
    let workspaceFlight = null;
    let workspaceAnchorChanged = false;
    const timers = new Set();
    const memoryCard = dock.querySelector("#ai-memory-confirmation");
    const memoryContexts = new Map();
    let memoryPending = false;
    const invocationCleanups = new Set();
    // mode 是唯一语义状态；composerOpen/panelOpen/popoverOpen 只描述可见面，updateSurfaces
    // 再派生 ARIA、inert 和禁用态。两个 generation 分别隔离回合响应与执行回调。
    const dialog = {
        enabled: true,
        mode: "collapsed",
        composerOpen: false,
        panelOpen: false,
        popoverOpen: false,
        plan: null,
        question: null,
        query: null,
        executionReceipt: null,
        conversationId: "",
        chatEnabled: false,
        conversationMode: "task",
        chatConversationId: "",
        chatTaskConversationId: "",
        chatTaskAwaitingReply: false,
        chatTaskDraft: false,
        chatTurns: [],
        chatError: "",
        settings: normalizeSettings(getAiSettings()),
        requestGeneration: 0,
        busy: false,
        error: "",
        runGeneration: 0,
        invocationStartedAt: 0,
        invocationGeneration: 0,
        invocationSeen: new Set(),
        invocationChain: Promise.resolve(),
        popoverTimer: null,
        collapseTimer: null,
        morphAnimation: null,
        iconAnimation: null,
        contentAnimation: null,
        snapAnimation: null,
        drag: null,
        panelResize: null,
        panelWidth: normalizeAiPanelWidth(getAiPanelWidth()),
        panelEffectiveWidth: AI_PANEL_WIDTH_LIMITS.default,
        panelAvailableWidth: AI_PANEL_WIDTH_LIMITS.maximum,
        dragging: false,
        resizing: false,
        morphing: false,
        snapAnimating: false,
        aiIcon: "spark",
        aiIconAssets: {},
        suppressClickUntil: 0,
        composerPointerOffsetX: 0,
        position: null
    };

    // 可取消的延迟任务都登记在同一集合，页面隐藏或 destroy 时可一次清理，避免关闭
    // 动画、进度气泡和调用轨迹在组件卸载后继续操作 DOM。
    function later(callback, delay) {
        const timer = window.setTimeout(() => {
            timers.delete(timer);
            callback();
        }, delay);
        timers.add(timer);
        return timer;
    }

    function clearLater(timer) {
        if (timer != null) {
            window.clearTimeout(timer);
            timers.delete(timer);
        }
        return null;
    }

    function clearAllTimers() {
        for (const timer of timers) {
            window.clearTimeout(timer);
        }
        timers.clear();
        dialog.popoverTimer = null;
        dialog.collapseTimer = null;
        dialog.morphAnimation = null;
        dialog.iconAnimation = null;
        dialog.contentAnimation = null;
        dialog.snapAnimation = null;
    }

    function clearInvocationLayer() {
        for (const cleanup of invocationCleanups) {
            cleanup();
        }
        invocationCleanups.clear();
        callLayer.replaceChildren();
    }

    function resetInvocationTracking(startedAt = 0) {
        dialog.invocationGeneration += 1;
        dialog.invocationStartedAt = Number.isFinite(startedAt) ? startedAt : 0;
        dialog.invocationSeen.clear();
        dialog.invocationChain = Promise.resolve();
        clearInvocationLayer();
        onModuleActivity({ phase: "reset" });
    }

    function beginInvocationTracking() {
        resetInvocationTracking(Date.now());
    }

    function enqueueInvocation(moduleId) {
        const generation = dialog.invocationGeneration;
        const task = dialog.invocationChain.then(() => {
            if (generation !== dialog.invocationGeneration) {
                return false;
            }
            return animateInvocation(moduleId);
        });
        dialog.invocationChain = task.catch(() => false);
    }

    function handleInvocationEvent(event) {
        const activity = invocationEventActivity(event, dialog.invocationStartedAt);
        if (!activity) {
            return false;
        }
        const key = event?.sequence != null
            ? `seq:${event.sequence}`
            : [
                event?.type,
                event?.origin,
                event?.planId,
                event?.stepId,
                event?.moduleId,
                event?.status,
                event?.timeValue
            ].map((value) => String(value ?? "")).join(":");
        if (dialog.invocationSeen.has(key)) {
            return false;
        }
        dialog.invocationSeen.add(key);
        // 执行步骤结束只收起模块进度，不再生成侧栏结果气泡；只读查询仍沿用原反馈。
        const isExecutionStep = String(event.origin).trim().toUpperCase() !== EVENT_ORIGIN.AI_QUERY;
        onModuleActivity(isExecutionStep && activity.phase !== "running"
            ? { ...activity, phase: "settled" } : activity);
        if (activity.phase === "running") {
            enqueueInvocation(activity.moduleId);
        }
        return true;
    }

    // 执行完成后的模块刷新属于辅助行为；刷新异常不能把宿主已返回的执行结果改成失败。
    function notifyExecutionFinished(execution) {
        void Promise.resolve()
            .then(() => onExecutionFinished(execution))
            .catch(() => {});
    }

    function clamp(value, minimum, maximum) {
        return Math.min(Math.max(value, minimum), Math.max(minimum, maximum));
    }

    function cssPixels(value, fallback) {
        const parsed = Number.parseFloat(value);
        return Number.isFinite(parsed) ? parsed : fallback;
    }

    function syncPanelResizeControl(layout) {
        const edge = layout.horizontal === "right" ? "right" : "left";
        const mobile = typeof window.matchMedia === "function"
            && window.matchMedia(AI_PANEL_MOBILE_QUERY).matches;
        const disabled = mobile
            || layout.availableWidth <= AI_PANEL_WIDTH_LIMITS.minimum;
        const minimum = Math.max(1, Math.min(
            AI_PANEL_WIDTH_LIMITS.minimum,
            Math.floor(layout.availableWidth)
        ));
        const maximum = Math.max(minimum, Math.min(
            AI_PANEL_WIDTH_LIMITS.maximum,
            Math.floor(layout.availableWidth)
        ));
        nodes.plan.dataset.resizeEdge = edge;
        nodes.resizer.hidden = disabled;
        nodes.resizer.tabIndex = disabled ? -1 : 0;
        nodes.resizer.setAttribute("aria-hidden", String(disabled));
        nodes.resizer.setAttribute("aria-valuemin", String(minimum));
        nodes.resizer.setAttribute("aria-valuemax", String(maximum));
        nodes.resizer.setAttribute(
            "aria-valuenow",
            String(Math.round(layout.planWidth))
        );
        nodes.resizer.setAttribute(
            "aria-valuetext",
            `${Math.round(layout.planWidth)} 像素`
        );
        dock.dataset.panelResizable = String(!disabled);
    }

    function readStoredPosition() {
        try {
            const raw = window.localStorage.getItem(AI_POSITION_STORAGE_KEY);
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (!Number.isFinite(parsed?.x) || !Number.isFinite(parsed?.y)) {
                return null;
            }
            return { x: parsed.x, y: parsed.y, right: parsed.right === true, bottom: parsed.bottom === true };
        } catch {
            return null;
        }
    }

    // 只持久化非敏感的位置坐标；localStorage 被禁用或配额不足时继续支持当前会话内拖动。
    function storePosition(position) {
        try {
            window.localStorage.setItem(
                AI_POSITION_STORAGE_KEY,
                JSON.stringify(position)
            );
        } catch {
            // 本地存储不可用时仍允许本次会话拖动。
        }
    }

    function clearStoredPosition() {
        try {
            window.localStorage.removeItem(AI_POSITION_STORAGE_KEY);
        } catch {
            // 本地存储不可用不影响吸附回默认位置。
        }
    }

    // 只补偿首屏放不下的实际高度；不把下方计划和结果算进去，也不跟随页面滚动。
    function fitWorkspaceComposer() {
        if (!workspace?.slot.isConnected) return;
        const { slot, stage } = workspace;
        const key = "--chronicle-composer-lift";
        const previous = Number.parseFloat(slot.style.getPropertyValue(key)) || 0;
        const form = nodes.composerForm.getBoundingClientRect();
        const overflow = form.bottom + window.scrollY + 8 - document.documentElement.clientHeight;
        const needed = form.height && dialog.composerOpen ? Math.max(0, Math.ceil(previous + overflow)) : 0;
        if (!needed && !previous) return;

        // 图纸扫描热区下缘在星盘高度的 55.5%。空间不足时保留页面滚动，不覆盖圆心。
        const dial = stage.getBoundingClientRect();
        const free = slot.getBoundingClientRect().top + previous - (dial.top + dial.height * 0.56);
        const lift = Math.min(needed, Math.max(0, Math.floor(free)));
        if (lift === previous) return;
        if (lift) slot.style.setProperty(key, lift + "px");
        else slot.style.removeProperty(key);
    }

    // 首幅背景沿用首页原有的 cover 取景。只有视口变化才重新取景；
    // 草稿换行、结果展开和进度详情不再改变底图比例。
    function fitWorkspaceBackdrop() {
        const { slot, stage } = workspace;
        const surface = slot.parentElement;
        const viewportHeight = document.documentElement.clientHeight;
        const viewport = surface.clientWidth + "x" + viewportHeight;
        if (workspaceBackdropViewport === viewport) return;

        const frame = surface.getBoundingClientRect();
        let height = frame.height;
        if (workspaceBackdropViewport) {
            const form = nodes.composerForm;
            const formTop = form.getBoundingClientRect().top;
            const lift = Number.parseFloat(slot.style.getPropertyValue("--chronicle-composer-lift")) || 0;
            const ordinaryBottom = formTop + lift + cssPixels(getComputedStyle(form).minHeight, 48);
            const dial = stage.getBoundingClientRect();
            const ceiling = Math.max(0, Math.floor(slot.getBoundingClientRect().top + lift - (dial.top + dial.height * 0.56)));
            const ordinaryLift = Math.min(ceiling, Math.max(0, Math.ceil(ordinaryBottom + window.scrollY + 8 - viewportHeight)));
            const style = getComputedStyle(surface);
            height = Math.max(cssPixels(style.minHeight, 0),
                ordinaryBottom - ordinaryLift - frame.top + cssPixels(style.paddingBottom, 0));
        }
        workspaceBackdropViewport = viewport;
        // 底图原尺寸 1600 × 900；保留水平居中与 cover 的首幅比例。
        surface.style.setProperty("--chronicle-backdrop-size", "max(100%, " + height * 16 / 9 + "px) auto");
    }

    // 计划与回复都贴在表单正上方。保留工具栏高度，仅盖住它，避免展开时移动输入框。
    function fitWorkspaceResultPanel() {
        const workspaceTop = workspace.slot.parentElement.getBoundingClientRect().top;
        const formTop = nodes.composerForm.getBoundingClientRect().top;
        const dockBottom = dock.getBoundingClientRect().bottom;
        const gap = cssPixels(getComputedStyle(dock).getPropertyValue("--space-1"), 4);
        const room = Math.max(0, Math.floor(formTop - workspaceTop - gap - 8));
        nodes.plan.style.setProperty("--chronicle-result-tail", Math.max(0, dockBottom - formTop) + "px");
        nodes.plan.style.setProperty("--chronicle-result-room", room + "px");
        const progressRoom = Math.max(0, Math.floor(dock.getBoundingClientRect().top - workspaceTop - gap - 8));
        nodes.progress.style.setProperty("--chronicle-progress-room", progressRoom + "px");
    }

    // 根据 Dock 真实位置和 CSS 语义尺寸计算四个方向的可用空间。结果通过 dataset 与
    // CSS 变量交给主题样式消费，确保展开面不越出视口、不覆盖 Dock 主体。
    function updateExpandedGeometry() {
        const rect = dock.getBoundingClientRect();
        if (!rect.width || !rect.height) {
            return;
        }
        if (workspace) {
            fitWorkspaceComposer();
            fitWorkspaceBackdrop();
            fitWorkspaceResultPanel();
            const availableWidth = rect.width;
            const planWidth = Math.min(availableWidth, dialog.panelWidth);
            nodes.plan.style.width = planWidth + "px";
            dialog.panelEffectiveWidth = planWidth;
            dialog.panelAvailableWidth = availableWidth;
            syncPanelResizeControl({ horizontal: "right", availableWidth, planWidth });
            return;
        }
        const free = dock.dataset.anchor === "free";
        const style = getComputedStyle(dock);
        const viewportWidth = document.documentElement.clientWidth;
        const viewportHeight = document.documentElement.clientHeight;
        const baseComposerWidth = cssPixels(
            style.getPropertyValue(free ? "--ai-composer-free-width" : "--ai-composer-width"),
            free ? 720 : 860
        );
        const basePlanWidth = normalizeAiPanelWidth(dialog.panelWidth);
        const composerHeight = nodes.composer.offsetHeight
            || cssPixels(style.getPropertyValue("--ai-composer-height"), 68);
        const gap = cssPixels(style.getPropertyValue("--space-3"), 12);
        const geometry = {
            dockLeft: rect.left,
            dockTop: rect.top,
            dockWidth: rect.width,
            dockHeight: rect.height,
            viewportWidth,
            viewportHeight,
            margin: AI_VIEWPORT_MARGIN_PX,
            gap,
            composerWidth: baseComposerWidth,
            composerHeight,
            pointerOffsetX: dialog.composerPointerOffsetX,
            planWidth: basePlanWidth,
            planContentHeight: nodes.plan.scrollHeight || 420,
            composerOpen: dialog.composerOpen
        };
        const preferred = resolveAiSurfaceLayout(geometry);
        dock.dataset.surfaceX = preferred.horizontal;
        dock.dataset.composerAction = preferred.compactComposerAction ? "compact" : "full";
        // Leave auxiliary rows toward the roomier vertical side, and align the
        // editable row rather than the entire panel with the launcher center.
        dock.dataset.composerRow = rect.top + rect.height / 2 < viewportHeight / 2 ? "first" : "last";
        dock.style.setProperty("--ai-composer-current-width", `${preferred.composerWidth}px`);
        const layout = resolveAiSurfaceLayout({
            ...geometry,
            composerHeight: nodes.composer.offsetHeight || composerHeight,
            composerAnchorOffset: nodes.composerForm.offsetTop + nodes.composerForm.offsetHeight / 2
        });
        dock.dataset.surfaceY = layout.vertical;
        nodes.plan.style.width = `${layout.planWidth}px`;
        nodes.plan.style.maxHeight = `${layout.maxPlanHeight}px`;
        nodes.progress.style.width = `${Math.min(280, layout.availableWidth)}px`;
        dialog.panelEffectiveWidth = layout.planWidth;
        dialog.panelAvailableWidth = layout.availableWidth;
        syncPanelResizeControl(layout);

        const composerTopOffset = layout.composerBox.top - rect.top;
        const placeSurface = (node, offset) => {
            node.style.left = layout.horizontal === "right" ? `${layout.planBox.left - rect.left}px` : "auto";
            node.style.right = layout.horizontal === "left" ? `${rect.right - layout.planBox.right}px` : "auto";
            if (layout.vertical === "above") {
                node.style.top = "auto";
                node.style.bottom = `${offset}px`;
            } else {
                node.style.top = `${offset}px`;
                node.style.bottom = "auto";
            }
            node.style.transformOrigin = `${
                layout.horizontal === "right" ? "left" : "right"
            } ${layout.vertical === "above" ? "bottom" : "top"}`;
        };
        const composerLeftOffset = layout.composerBox.left - rect.left;
        nodes.launcher.style.left = dialog.composerOpen ? composerLeftOffset + "px" : "0px";
        nodes.launcher.style.right = "auto";
        nodes.launcher.style.top = `${dialog.composerOpen ? composerTopOffset : 0}px`;
        nodes.launcher.style.bottom = "auto";
        nodes.composer.style.left = composerLeftOffset + "px";
        nodes.composer.style.right = "auto";
        nodes.composer.style.top = `${composerTopOffset}px`;
        nodes.composer.style.bottom = "auto";
        nodes.composer.style.transformOrigin = `${layout.horizontal === "right" ? "left" : "right"} center`;
        dock.style.setProperty("--ai-composer-surface-height", layout.composerHeight + "px");
        const composerBottomOffset = layout.composerBox.bottom - rect.top;
        const planOffset = layout.vertical === "above"
            ? rect.height - composerTopOffset + gap
            : composerBottomOffset + gap;
        placeSurface(nodes.plan, planOffset);
        placeSurface(nodes.progress, planOffset);
    }

    // 自由位置在写入前夹紧到视口；persist=false 用于拖动帧，结束或键盘操作才落盘。
    function setFreePosition(x, y, { persist = false, right = false, bottom = false } = {}) {
        const rect = dock.getBoundingClientRect();
        const width = rect.width || 58;
        const height = rect.height || 58;
        const maxX = document.documentElement.clientWidth - width - AI_VIEWPORT_MARGIN_PX;
        const maxY = document.documentElement.clientHeight - height - AI_VIEWPORT_MARGIN_PX;
        const position = {
            x: clamp(right ? maxX : x, AI_VIEWPORT_MARGIN_PX, maxX),
            y: clamp(bottom ? maxY : y, AI_VIEWPORT_MARGIN_PX, maxY)
        };
        position.right = position.x === maxX;
        position.bottom = position.y === maxY;
        dock.dataset.anchor = "free";
        dock.style.setProperty("--ai-dock-left", `${position.x}px`);
        dock.style.setProperty("--ai-dock-top", `${position.y}px`);
        dialog.position = position;
        if (persist) {
            storePosition(position);
        }
        updateExpandedGeometry();
    }

    function resetToDefaultAnchor() {
        dock.dataset.anchor = "default";
        dock.style.removeProperty("--ai-dock-left");
        dock.style.removeProperty("--ai-dock-top");
        dialog.position = null;
        clearStoredPosition();
        updateExpandedGeometry();
    }

    function restoreStoredPosition() {
        const position = readStoredPosition();
        if (position) {
            setFreePosition(position.x, position.y, position);
        } else {
            resetToDefaultAnchor();
        }
    }

    function defaultSnapCenter() {
        const rect = nodes.snapTarget.getBoundingClientRect();
        return {
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2
        };
    }

    function defaultSnapDistance() {
        const rect = dock.getBoundingClientRect();
        const center = defaultSnapCenter();
        const dockCenter = {
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2
        };
        return Math.hypot(dockCenter.x - center.x, dockCenter.y - center.y);
    }

    function isNearDefaultSnap() {
        return defaultSnapDistance() <= AI_SNAP_DISTANCE_PX;
    }

    function setSnapTargetState(visible, near = false) {
        nodes.snapTarget.dataset.visible = String(visible);
        nodes.snapTarget.dataset.near = String(visible && near);
    }

    // 吸附动画只改变视觉位移，结束时统一回到默认锚点并清除测量残留；无 Web Animations
    // 或动效时长为 0 时直接落位，保证关闭动效后几何仍完整可用。
    function animateSnapToDefault() {
        if (dialog.snapAnimating
            || !canDragAiDock({
                mode: dialog.mode,
                composerOpen: dialog.composerOpen,
                panelOpen: dialog.panelOpen,
                morphing: dialog.morphing
            })) {
            return;
        }
        const rect = dock.getBoundingClientRect();
        const target = resolveAiSnapPosition({
            dockWidth: rect.width,
            dockHeight: rect.height,
            snapCenter: defaultSnapCenter()
        });
        const dx = target.x - rect.left;
        const dy = target.y - rect.top;
        const style = getComputedStyle(dock);
        const duration = parseCssDuration(
            style.getPropertyValue("--duration-normal"),
            240
        );
        const easing = style.getPropertyValue("--ease-out").trim()
            || "cubic-bezier(0.22, 1, 0.36, 1)";
        dialog.snapAnimating = true;
        dock.dataset.snapAnimating = "true";
        dock.dataset.draggable = "false";
        setSnapTargetState(true, true);
        dialog.suppressClickUntil = Date.now() + duration + 250;

        const finish = () => {
            dialog.snapAnimation = null;
            dialog.snapAnimating = false;
            dock.dataset.snapAnimating = "false";
            dock.dataset.draggable = String(canDragAiDock(dialog));
            setSnapTargetState(false, false);
        };
        if (duration <= 0 || typeof dock.animate !== "function") {
            resetToDefaultAnchor();
            finish();
            return;
        }

        const animation = dock.animate(
            [
                { transform: "translate3d(0, 0, 0)" },
                { transform: `translate3d(${dx}px, ${dy}px, 0)` }
            ],
            { duration, easing, fill: "forwards" }
        );
        dialog.snapAnimation = animation;
        void animation.finished.then(() => {
            if (dialog.snapAnimation !== animation) return;
            resetToDefaultAnchor();
            animation.cancel();
            finish();
        }).catch(() => {});
    }

    function renderAiIcon() {
        const inSendButton = nodes.sendIcon.contains(nodes.launcherIcon);
        paintAiIcon(nodes.launcherIcon, dialog.aiIcon, {
            url: dialog.aiIconAssets[dialog.aiIcon],
            size: inSendButton ? 16 : 26
        });
    }

    // 所有界面可见性都从状态派生，避免按钮、ARIA 与 CSS dataset 各自维护一份真值。
    // inert 加上 aria-hidden 同时移除键盘焦点并防止屏幕阅读器读到隐藏面板。
    function updateChatTaskControls() {
        nodes.chatTaskSubmit.hidden = dialog.conversationMode !== "chat" || !dialog.settings.configured
            || dialog.chatTaskAwaitingReply || dialog.chatTaskDraft || !nodes.composerInput.value.trim();
        const hasFiles = attachments.hasFiles();
        nodes.chatTaskSubmit.disabled = dialog.busy || memoryPending || attachments.pending() || hasFiles;
        nodes.chatTaskSubmit.title = hasFiles
            ? "附件仅供聊天识别，请先移除附件再发送任务。"
            : "仍在聊天中，用任务能力处理这条消息";
        nodes.cancelTask.hidden = dialog.mode !== "question"
            && (dialog.mode !== "planning" || dialog.plan?.status !== "PREVIEW");
        nodes.cancelTask.disabled = dialog.busy;
    }

    function updateSurfaces() {
        const composerOpen = dialog.composerOpen;
        const planOpen = dialog.panelOpen
            // 首页的显式记忆确认不能被上一张结果遮住。
            && !(workspace && memoryPending)
            && [
                "planning",
                "running",
                "completed",
                "failed",
                "question",
                "error",
                "query",
                "chatting"
            ].includes(dialog.mode);
        const expanded = composerOpen || planOpen;
        const running = dialog.mode === "running";
        const completed = dialog.mode === "completed";
        const failed = dialog.mode === "failed";
        const query = dialog.mode === "query" ? dialog.query : null;
        const queryFailed = query?.status === "FAILED";
        const queryFinished = Boolean(query) && !queryFailed;
        const busy = dialog.busy === true;
        const configured = dialog.settings.configured === true;

        dock.dataset.mode = dialog.mode;
        dock.dataset.composer = composerOpen ? "open" : "closed";
        dock.dataset.panel = planOpen ? "open" : "closed";
        dock.dataset.popover = dialog.popoverOpen ? "open" : "closed";
        dock.dataset.dragging = dialog.dragging ? "true" : "false";
        dock.dataset.resizing = dialog.resizing ? "true" : "false";
        dock.dataset.expanded = expanded ? "true" : "false";
        dock.dataset.morphing = dialog.morphing ? "true" : "false";
        dock.dataset.snapAnimating = dialog.snapAnimating ? "true" : "false";
        dock.dataset.draggable = String(canDragAiDock(dialog));
        dock.dataset.demo = configured ? "false" : "true";
        dock.dataset.aiConfigured = String(configured);
        dock.dataset.chatEnabled = String(dialog.chatEnabled);
        // The mode row is optional; closing the composer never requires a second row.
        nodes.composerToolbar.hidden = !dialog.chatEnabled;
        for (const control of workspaceCoveredControls) control.inert = Boolean(workspace && planOpen);
        const chatting = dialog.conversationMode === "chat";
        if (nodes.modeToolbar) {
            nodes.modeToolbar.hidden = !dialog.chatEnabled;
            nodes.taskMode.disabled = busy || attachments.pending();
            nodes.chatMode.disabled = busy || attachments.pending();
            nodes.newChat.disabled = busy || attachments.pending();
            nodes.taskMode.setAttribute("aria-pressed", String(!chatting));
            nodes.chatMode.setAttribute("aria-pressed", String(chatting));
            nodes.newChat.hidden = !chatting;
        }
        const taskReply = chatting && dialog.chatTaskAwaitingReply;
        const taskDraft = chatting && dialog.chatTaskDraft;
        nodes.composerInput.placeholder = taskReply ? "补充任务所需的信息"
            : taskDraft ? "补充后提交任务"
            : chatting ? "输入聊天消息，也可按任务发送"
            : workspace ? "告诉归序你想完成什么" : "告诉 AI 你想完成什么";
        updateChatTaskControls();
        const receipt = dialog.executionReceipt;
        const receiptText = receipt?.summary || "";
        if (nodes.executionReceipt.textContent !== receiptText) {
            nodes.executionReceipt.textContent = receiptText;
        }
        nodes.executionReceipt.dataset.status = receipt?.status || "";

        nodes.composer.setAttribute("aria-hidden", String(!composerOpen));
        nodes.composer.inert = !composerOpen;
        nodes.plan.setAttribute("aria-hidden", String(!planOpen));
        nodes.plan.inert = !planOpen;
        nodes.launcher.setAttribute("aria-hidden", String(expanded));
        nodes.launcher.inert = expanded;
        nodes.launcher.tabIndex = expanded ? -1 : 0;
        nodes.launcher.setAttribute("aria-expanded", String(expanded));
        nodes.composerInput.disabled = busy || memoryPending || !configured;
        nodes.inlineKey.disabled = busy || configured;
        nodes.composerSend.disabled = busy || memoryPending || attachments.pending();
        attachments.render();
        nodes.composerInput.setAttribute("aria-busy", String(busy));
        nodes.inlineKey.setAttribute("aria-busy", String(busy));
        nodes.progress.setAttribute("aria-hidden", String(!dialog.popoverOpen));
        nodes.inlineKey.hidden = configured;
        nodes.composerInput.hidden = !configured;
        nodes.inlineKey.placeholder = workspace ? "输入 DeepSeek API Key" : "输入 DeepSeek API Key 接入";
        if (workspaceComposerMeta) workspaceComposerMeta.hidden = !workspace;
        if (workspaceComposerStatus && workspace) {
            workspaceComposerStatus.textContent = !configured ? "等待接入"
                : dialog.settings.mode === "CUSTOM" ? "模型已接入" : "DeepSeek 已接入";
        }
        if (workspaceComposerMark) workspaceComposerMark.toggleAttribute("hidden", !workspace);
        if (workspaceComposerEntry) workspaceComposerEntry.hidden = !workspace;
        if (workspaceResult) {
            const workspaceResultAvailable = workspace && (
                dialog.plan || dialog.question || dialog.query || dialog.error
                || (chatting && dialog.chatTurns.length) || running
            );
            const chatHistoryAvailable = dialog.mode === "chatting" && dialog.chatTurns.length > 0;
            workspaceResult.hidden = planOpen || memoryPending
                || !(workspaceResultAvailable || chatHistoryAvailable);
            workspaceResult.textContent = workspace ? "查看 AI 结果" : "查看聊天记录";
        }
        if (workspace && dialog.mode === "chatting" && nodes.planList.childElementCount) {
            // 读屏可辨认记录区；键盘用户也能单独滚动长回复。
            nodes.planList.setAttribute("tabindex", "0");
            nodes.planList.setAttribute("aria-label", "聊天记录");
        } else {
            nodes.planList.removeAttribute("tabindex");
            nodes.planList.removeAttribute("aria-label");
        }
        if (nodes.demoBadgeFull) {
            nodes.demoBadgeFull.textContent = configured
                ? "API 已确认"
                : "输入 API Key 后确认";
        }
        if (nodes.demoBadgeCompact) {
            nodes.demoBadgeCompact.textContent = configured ? "已确认" : "确认 API";
        }
        const taskButtonLabel = configured ? "生成" : "确认";
        const sendTaskLabel = taskReply ? "回复任务" : taskDraft ? "提交任务" : "";
        const taskButtonDescription = configured ? "生成 AI 结果" : "确认 API Key";
        if (nodes.composerSend.lastElementChild) {
            nodes.composerSend.lastElementChild.textContent = workspace
                ? configured ? sendTaskLabel || "发送" : "接入"
                : configured && chatting ? sendTaskLabel || "发送" : taskButtonLabel;
        }
        nodes.composerSend.setAttribute(
            "aria-label",
            workspace && !configured ? "接入 DeepSeek"
                : configured && chatting ? sendTaskLabel || "发送 AI 消息" : taskButtonDescription
        );
        nodes.composerSend.title = nodes.composerSend.getAttribute("aria-label");

        nodes.launcher.dataset.status = running
            ? "running"
            : completed || queryFinished
                ? "completed"
                : failed || queryFailed
                    ? "failed"
                    : "idle";
        renderAiIcon();
        nodes.launcher.setAttribute(
            "aria-label",
            running
                ? "AI 正在执行，可拖动调整位置"
                : completed
                    ? "AI 执行已完成，点击打开对话"
                    : query
                        ? `AI 本地查询${queryFailed ? "未全部完成" : "结果可用"}，点击查看`
                    : failed
                        ? "AI 执行未成功，点击打开对话"
                        : "打开 AI 对话；可拖动调整位置"
        );
        nodes.planClose.setAttribute(
            "aria-label",
            running
                ? "收起运行中的计划"
                : query
                    ? "关闭查询结果"
                    : "关闭计划"
        );
        nodes.run.disabled = busy || dialog.plan?.status !== "PREVIEW";
        nodes.run.innerHTML = `${icon("check-plain", 15)}<span>${running ? "执行中…" : "确认执行"}</span>`;
        updateExpandedGeometry();
    }

    function riskLabel(risk) {
        return AI_RISK_LABEL[risk] ?? AI_RISK_LABEL.READ_ONLY;
    }

    function statusLabel(status) {
        const normalized = normalizeExecutionStatus(status);
        const labels = {
            completed: "已完成",
            failed: "失败",
            failed_partially_rolled_back: "失败，部分回滚",
            failed_rolled_back: "失败并已回滚",
            partial: "部分完成",
            partially_rolled_back: "部分回滚",
            rejected: "已拒绝",
            rollback_failed: "回滚失败",
            rolled_back: "已回滚",
            ok: "成功",
            running: "运行中",
            success: "已完成",
            succeeded: "已完成",
            truncated: "已截断",
            waiting: "等待"
        };
        return labels[normalized] ?? "等待";
    }

    function elementText(tagName, className, text) {
        const node = document.createElement(tagName);
        if (className) {
            node.className = className;
        }
        node.textContent = String(text ?? "");
        return node;
    }

    function findQueryDisplay(item, index) {
        const module = (getModules() || []).find(
            (candidate) => candidate?.moduleId === item.moduleId
        );
        const query = Array.isArray(module?.queries)
            ? module.queries.find((candidate) => candidate?.id === item.queryId)
            : null;
        const display = query?.display;
        const aiView = dialog.query?.viewSource?.sourceQuery === index + 1
            ? dialog.query.viewSource
            : null;
        if (!display && !aiView) {
            return null;
        }
        const merged = {
            sourceQuery: index + 1,
            layout: aiView?.layout ?? display?.fallbackLayout,
            title: aiView?.title ?? query?.title ?? item.queryId,
            rowPath: aiView?.rowPath ?? display?.rowPath,
            fields: aiView?.fields ?? display?.fields,
            detailFields: aiView?.detailFields ?? display?.detailFields,
            emptyText: aiView?.emptyText ?? display?.emptyText,
            density: aiView?.density ?? display?.density,
            groupBy: aiView?.groupBy ?? display?.groupBy,
            hideRepeatedFields:
                aiView?.hideRepeatedFields ?? display?.hideRepeatedFields,
            emphasisFields: aiView?.emphasisFields ?? display?.emphasisFields
        };
        const normalized = normalizeQueryView(merged, item.payload, display);
        if (normalized || !aiView) {
            return normalized;
        }
        return normalizeQueryView({
            sourceQuery: index + 1,
            layout: display?.fallbackLayout,
            title: query?.title ?? item.queryId,
            rowPath: display?.rowPath,
            fields: display?.fields,
            detailFields: display?.detailFields,
            emptyText: display?.emptyText,
            density: display?.density,
            groupBy: display?.groupBy,
            hideRepeatedFields: display?.hideRepeatedFields,
            emphasisFields: display?.emphasisFields
        }, item.payload, display);
    }

    function appendQueryPayloadView(container, node) {
        if (!node || node.type === "empty") {
            container.append(elementText("span", "ai-query-empty", node?.text || "无数据"));
            return;
        }
        if (node.type === "scalar") {
            container.append(elementText("span", "ai-query-scalar", node.value));
            return;
        }
        if (node.type === "array") {
            if (!node.count) {
                container.append(elementText("span", "ai-query-empty", "暂无数据"));
                return;
            }
            const list = document.createElement("ul");
            list.className = "ai-query-value-list";
            node.items.forEach((item) => {
                const row = document.createElement("li");
                appendQueryPayloadView(row, item);
                list.append(row);
            });
            container.append(list);
            if (node.truncated) {
                container.append(elementText(
                    "small",
                    "ai-query-more",
                    `另有 ${node.count - node.items.length} 项未展开`
                ));
            }
            return;
        }
        const list = document.createElement("dl");
        list.className = "ai-query-key-values";
        node.entries.forEach((entry) => {
            const term = document.createElement("dt");
            term.textContent = entry.key;
            const description = document.createElement("dd");
            appendQueryPayloadView(description, entry.value);
            list.append(term, description);
        });
        container.append(list);
        if (node.truncated) {
            container.append(elementText(
                "small",
                "ai-query-more",
                `另有 ${node.count - node.entries.length} 个字段未展开`
            ));
        }
    }

    function appendQueryFieldValue(container, value, format, valueLabels = null) {
        container.append(elementText(
            "span",
            "ai-query-field-value",
            formatQueryValue(value, format, valueLabels)
        ));
    }

    function repeatedQueryFieldKeys(rows, fields) {
        const repeated = new Set();
        if (rows.length < 2) {
            return repeated;
        }
        fields.forEach((field) => {
            if (field.role === "time" || field.role === "primary") {
                return;
            }
            const first = formatQueryValue(
                resolveQueryPath(rows[0], field.key),
                field.format,
                field.valueLabels
            );
            if (rows.every((row) => formatQueryValue(
                resolveQueryPath(row, field.key),
                field.format,
                field.valueLabels
            ) === first)) {
                repeated.add(field.key);
            }
        });
        return repeated;
    }

    function appendQueryTimeline(container, rows, view, fields, repeatedKeys) {
        const timeField = fields.find((field) => field.role === "time")
            || fields.find((field) => ["time", "datetime"].includes(field.format));
        const primaryField = fields.find((field) => field.role === "primary")
            || fields.find((field) => field.format === "text");
        const secondaryFields = fields.filter(
            (field) => field.key !== timeField?.key
                && field.key !== primaryField?.key
        );
        const detailFields = [
            ...(Array.isArray(view.detailFields) ? view.detailFields : []),
            ...(Array.isArray(view.fields) ? view.fields : [])
                .filter((field) => repeatedKeys.has(field.key))
        ].filter((field, index, values) =>
            values.findIndex((candidate) => candidate.key === field.key) === index
        );
        const timeline = document.createElement("ol");
        timeline.className = "ai-query-timeline";
        if (view.density === "compact") {
            timeline.dataset.density = "compact";
        }
        let currentDate = "";
        let currentEntries = timeline;
        rows.slice(0, 50).forEach((row) => {
            if (view.groupBy === "date" && timeField) {
                const timeValue = resolveQueryPath(row, timeField.key);
                const dateText = formatQueryDateGroup(timeValue) || "日期未知";
                if (dateText !== currentDate) {
                    currentDate = dateText;
                    const group = document.createElement("li");
                    group.className = "ai-query-timeline__group";
                    group.setAttribute("role", "group");
                    group.setAttribute("aria-label", dateText);
                    group.append(elementText("span", "ai-query-timeline__date", dateText));
                    currentEntries = document.createElement("ol");
                    currentEntries.className = "ai-query-timeline__entries";
                    group.append(currentEntries);
                    timeline.append(group);
                }
            } else {
                currentEntries = timeline;
            }
            const item = document.createElement("li");
            item.className = "ai-query-timeline__item";
            if (timeField) {
                item.append(elementText(
                    "time",
                    "ai-query-timeline__time",
                    formatQueryValue(
                        resolveQueryPath(row, timeField.key),
                        timeField.format,
                        timeField.valueLabels
                    )
                ));
            }
            const copy = document.createElement("span");
            copy.className = "ai-query-timeline__copy";
            if (primaryField) {
                const title = elementText(
                    "strong",
                    "ai-query-timeline__title",
                    formatQueryValue(
                        resolveQueryPath(row, primaryField.key),
                        primaryField.format,
                        primaryField.valueLabels
                    )
                );
                if (view.emphasisFields.includes(primaryField.key)) {
                    title.dataset.emphasis = "true";
                }
                copy.append(title);
            }
            const chips = secondaryFields
                .filter((field) => !repeatedKeys.has(field.key))
                .map((field) => {
                    const value = formatQueryValue(
                        resolveQueryPath(row, field.key),
                        field.format,
                        field.valueLabels
                    );
                    const chip = elementText("span", "ai-query-timeline__chip", value);
                    chip.setAttribute("aria-label", `${field.label}：${value}`);
                    return chip;
                });
            if (chips.length) {
                const chipList = document.createElement("span");
                chipList.className = "ai-query-timeline__meta";
                chipList.append(...chips);
                copy.append(chipList);
            }
            if (detailFields.length) {
                const details = document.createElement("details");
                details.className = "ai-query-row-details";
                const summary = elementText("summary", "", "详情");
                const primaryValue = primaryField
                    ? formatQueryValue(
                        resolveQueryPath(row, primaryField.key),
                        primaryField.format,
                        primaryField.valueLabels
                    )
                    : "";
                summary.setAttribute(
                    "aria-label",
                    primaryValue ? `${primaryValue} 的详情` : "查看详情"
                );
                details.append(summary);
                const list = document.createElement("dl");
                detailFields.forEach((field) => {
                    list.append(
                        elementText("dt", "", field.label),
                        elementText(
                            "dd",
                            "",
                            formatQueryValue(
                                resolveQueryPath(row, field.key),
                                field.format,
                                field.valueLabels
                            )
                        )
                    );
                });
                details.append(list);
                copy.append(details);
            }
            item.append(copy);
            currentEntries.append(item);
        });
        container.append(timeline);
    }

    function formatQueryDateGroup(value) {
        const parsed = Date.parse(String(value));
        if (!Number.isFinite(parsed)) {
            return "";
        }
        return new Intl.DateTimeFormat("zh-CN", {
            year: "numeric",
            month: "long",
            day: "numeric",
            weekday: "short"
        }).format(new Date(parsed));
    }

    function appendStructuredQueryView(container, payload, view) {
        const layout = view?.layout || "keyValue";
        const rowNode = view?.rowPath
            ? resolveQueryPath(payload, view.rowPath)
            : payload;
        const rows = Array.isArray(rowNode) ? rowNode : [];
        const fieldSource = Array.isArray(rowNode) ? rowNode[0] : rowNode;
        const fields = Array.isArray(view?.fields) ? view.fields : [];
        if (["table", "list", "timeline"].includes(layout) && view?.rowPath) {
            if (!rows.length) {
                container.append(elementText(
                    "span",
                    "ai-query-empty",
                    view.emptyText || "暂无数据"
                ));
                return;
            }
            const repeatedKeys = view.hideRepeatedFields
                ? repeatedQueryFieldKeys(rows, fields)
                : new Set();
            const visibleFields = fields.filter(
                (field) => !repeatedKeys.has(field.key)
                    && !view.emphasisFields.includes(field.key)
            );
            const emphasizedFields = fields.filter(
                (field) => view.emphasisFields.includes(field.key)
                    && !repeatedKeys.has(field.key)
            );
            const primaryFields = [...emphasizedFields, ...visibleFields].filter(
                (field, index, values) =>
                    values.findIndex((candidate) => candidate.key === field.key) === index
            );
            if (layout === "timeline") {
                appendQueryTimeline(container, rows, view, primaryFields, repeatedKeys);
                if (rows.length > 50) {
                    container.append(elementText(
                        "small",
                        "ai-query-more",
                        `另有 ${rows.length - 50} 项未展开`
                    ));
                }
                return;
            }
            if (layout === "table") {
                const wrapper = document.createElement("div");
                wrapper.className = "ai-query-table-wrap";
                const table = document.createElement("table");
                table.className = "ai-query-table";
                const head = document.createElement("thead");
                const headRow = document.createElement("tr");
                primaryFields.forEach((field) => {
                    const cell = document.createElement("th");
                    cell.scope = "col";
                    cell.textContent = field.label;
                    headRow.append(cell);
                });
                head.append(headRow);
                const body = document.createElement("tbody");
                rows.slice(0, 50).forEach((row) => {
                    const rowNodeElement = document.createElement("tr");
                    primaryFields.forEach((field) => {
                        const cell = document.createElement("td");
                        appendQueryFieldValue(
                            cell,
                            resolveQueryPath(row, field.key),
                            field.format,
                            field.valueLabels
                        );
                        rowNodeElement.append(cell);
                    });
                    body.append(rowNodeElement);
                });
                table.append(head, body);
                wrapper.append(table);
                container.append(wrapper);
            } else {
                const list = document.createElement("ul");
                list.className = "ai-query-record-list";
                rows.slice(0, 50).forEach((row) => {
                    const item = document.createElement("li");
                    item.className = "ai-query-record";
                    primaryFields.forEach((field) => {
                        const line = document.createElement("span");
                        line.className = "ai-query-record__line";
                        line.append(
                            elementText("small", "", field.label),
                            elementText(
                                "strong",
                                "",
                                formatQueryValue(
                                    resolveQueryPath(row, field.key),
                                    field.format,
                                    field.valueLabels
                                )
                            )
                        );
                        item.append(line);
                    });
                    list.append(item);
                });
                container.append(list);
            }
            if (rows.length > 50) {
                container.append(elementText(
                    "small",
                    "ai-query-more",
                    `另有 ${rows.length - 50} 项未展开`
                ));
            }
            return;
        }
        if (layout === "text") {
            const text = typeof payload === "string"
                ? payload
                : summarizeQueryPayload(payload, 1000);
            container.append(elementText("p", "ai-query-text", text));
            return;
        }
        if (fields.length && fieldSource && typeof fieldSource === "object") {
            const list = document.createElement("dl");
            list.className = "ai-query-key-values";
            fields.forEach((field) => {
                const term = document.createElement("dt");
                term.textContent = field.label;
                const description = document.createElement("dd");
                appendQueryFieldValue(
                    description,
                    resolveQueryPath(fieldSource, field.key),
                    field.format,
                    field.valueLabels
                );
                list.append(term, description);
            });
            container.append(list);
            return;
        }
        container.append(elementText(
            "span",
            "ai-query-empty",
            view?.emptyText || "暂无数据"
        ));
    }

    // Query 只展示宿主返回的本地只读结果；失败或截断项不会补造成成功数据。
    function renderQueryResult() {
        const query = dialog.query;
        const queries = Array.isArray(query?.queries) ? query.queries : [];
        const completed = queries.filter((item) => item.status === "OK").length;
        const statusText = query?.status === "OK"
            ? "已完成"
            : query?.status === "TRUNCATED"
                ? "结果已截断"
                : "未全部完成";
        nodes.planEyebrow.textContent = query?.status === "OK"
            ? "只读查询"
            : `只读查询 · ${statusText}`;
        const fallback = query?.status === "OK"
            ? `已完成 ${completed}/${queries.length} 条本地查询`
            : `查询可用结果 ${completed}/${queries.length}`;
        nodes.planTitle.textContent = query?.view?.title
            || [query?.message, query?.notice].filter(Boolean).join(" ")
            || fallback;
        nodes.planList.replaceChildren();

        queries.forEach((item, index) => {
            const visualStatus = item.status === "OK"
                ? "completed"
                : item.status === "TRUNCATED"
                    ? "truncated"
                    : "failed";
            const compact = queries.length === 1 && item.status === "OK";
            const row = document.createElement("li");
            row.className = compact
                ? "ai-query-display"
                : "ai-plan-step ai-query-display ai-query-display--technical";
            row.dataset.status = visualStatus;

            let indexNode = null;
            let status = null;
            if (!compact) {
                indexNode = document.createElement("span");
                indexNode.className = "ai-plan-step__index";
                indexNode.textContent = String(index + 1).padStart(2, "0");
                status = document.createElement("span");
                status.className = "ai-plan-step__status";
                status.dataset.status = visualStatus;
                status.textContent = queryStatusLabel(item.status);
            }

            const copy = document.createElement("span");
            copy.className = compact ? "ai-query-display__copy" : "ai-plan-step__copy";
            if (!compact) {
                const title = document.createElement("strong");
                title.textContent = queryTitle(item);
                copy.append(title);
            }
            const detail = document.createElement("div");
            detail.className = "ai-query-result";
            if (item.status === "OK") {
                const view = findQueryDisplay(item, index);
                if (view) {
                    appendStructuredQueryView(detail, item.payload, view);
                } else {
                    appendQueryPayloadView(
                        detail,
                        buildQueryPayloadView(item.payload)
                    );
                }
            } else {
                detail.append(elementText(
                    "small",
                    "ai-plan-step__message",
                    item.message || queryStatusLabel(item.status)
                ));
            }
            copy.append(detail);
            appendQuerySource(copy, item);
            if (compact) {
                row.append(copy);
            } else {
                row.append(indexNode, copy, status);
            }
            nodes.planList.append(row);
        });

        nodes.risk.dataset.risk = "READ_ONLY";
        nodes.risk.innerHTML = query?.status === "OK"
            ? `${icon("check-plain", 14)}<span>已读取本地数据，未执行任何动作</span>`
            : query?.status === "TRUNCATED"
                ? `${icon("alert", 14)}<span>查询结果已截断，未执行动作</span>`
                : `${icon("alert", 14)}<span>查询未全部完成，未执行动作</span>`;
        nodes.run.disabled = true;
        nodes.run.hidden = true;
        updateSurfaces();
    }

    function queryTitle(item) {
        const module = (getModules() || []).find(
            (candidate) => candidate?.moduleId === item.moduleId
        );
        const query = Array.isArray(module?.queries)
            ? module.queries.find((candidate) => candidate?.id === item.queryId)
            : null;
        return query?.title || "查询结果";
    }

    function appendQuerySource(container, item) {
        const details = document.createElement("details");
        details.className = "ai-query-source";
        const summary = elementText("summary", "", "查看来源");
        summary.setAttribute(
            "aria-label",
            `查看 ${queryTitle(item)} 的来源与原始数据`
        );
        details.append(summary);
        const meta = document.createElement("dl");
        meta.className = "ai-query-source__meta";
        meta.append(
            elementText("dt", "", "模块"),
            elementText("dd", "", item.moduleId || "未知"),
            elementText("dt", "", "查询"),
            elementText("dd", "", item.queryId || "未知"),
            elementText("dt", "", "状态"),
            elementText("dd", "", queryStatusLabel(item.status))
        );
        details.append(meta);
        if (item.status === "OK") {
            const raw = document.createElement("div");
            raw.className = "ai-query-source__raw";
            appendQueryPayloadView(raw, buildQueryPayloadView(item.payload));
            details.append(raw);
        } else if (item.message) {
            details.append(elementText("p", "ai-plan-step__message", item.message));
        }
        container.append(details);
    }

    function queryStatusLabel(status) {
        return {
            OK: "成功",
            FAILED: "失败",
            TRUNCATED: "已截断"
        }[status] ?? "失败";
    }

    // renderPlan 只负责状态到视图的映射：错误、Query、澄清、聊天记录和待确认计划
    // 互斥展示。真正的 Action/计划执行必须经过宿主回调，不能由渲染路径触发。
    function renderChat() {
        nodes.planEyebrow.textContent = "AI 聊天";
        nodes.planTitle.textContent = dialog.busy ? "正在回复…" : "聊天";
        nodes.run.hidden = true;
        nodes.risk.hidden = true;
        const rows = [];
        for (const turn of dialog.chatTurns) {
            if (turn.receipt) {
                const row = elementText("li", "ai-chat-message", "");
                row.append(elementText("strong", "", "任务结果"),
                    elementText("p", "", turn.receipt.summary));
                rows.push(row);
                continue;
            }
            const user = elementText("li", "ai-chat-message", "");
            user.append(elementText("strong", "", "你"), elementText("p", "", turn.message));
            if (turn.attachmentNames?.length) {
                user.append(elementText("small", "", "附件：" + turn.attachmentNames.join("、")));
            }
            const reply = elementText("li", "ai-chat-message", "");
            reply.append(elementText("strong", "", "AI"), elementText("p", "", turn.reply));
            if (turn.taskGoal) {
                const task = elementText("div", "ai-chat-task", "");
                task.append(elementText("strong", "", "待提交任务"), elementText("p", "", turn.taskGoal));
                const submit = elementText("button", "text-button", turn.submitted ? "已提交任务" : "提交任务");
                submit.type = "button";
                submit.disabled = dialog.busy || turn.submitted;
                submit.addEventListener("click", async () => {
                    if (dialog.busy || turn.submitted || attachments.pending()) return;
                    if (attachments.hasFiles()) {
                        onNotice("附件仅供聊天识别，请先移除附件再提交任务。", { error: true });
                        return;
                    }
                    expireChatContext();
                    if (!dialog.chatTurns.includes(turn)) {
                        renderChat();
                        return;
                    }
                    dialog.chatTaskConversationId = "";
                    dialog.chatTaskAwaitingReply = false;
                    memoryContexts.delete("chat-task");
                    turn.submitted = true;
                    await submitGoal(turn.taskGoal);
                });
                task.append(submit);
                reply.append(task);
            }
            rows.push(user, reply);
        }
        if (dialog.chatError) rows.push(elementText("li", "ai-chat-message", dialog.chatError));
        nodes.planList.replaceChildren(...rows);
        updateSurfaces();
        nodes.planList.scrollTop = nodes.planList.scrollHeight;
    }

    function renderPlan() {
        if (dialog.mode === "chatting") {
            renderChat();
            return;
        }
        nodes.risk.hidden = false;
        nodes.run.hidden = false;
        if (dialog.error && !dialog.plan && !dialog.question && !dialog.query) {
            nodes.planEyebrow.textContent = "AI 暂不可用";
            nodes.planTitle.textContent = dialog.error;
            nodes.planList.replaceChildren();
            nodes.risk.dataset.risk = "READ_ONLY";
            nodes.risk.innerHTML = `${icon("alert", 14)}<span>未执行任何动作</span>`;
            nodes.run.disabled = true;
            updateSurfaces();
            return;
        }
        if (dialog.query) {
            renderQueryResult();
            return;
        }
        if (dialog.question) {
            nodes.planEyebrow.textContent = "AI 需要澄清";
            nodes.planTitle.textContent = dialog.question.prompt || "请补充信息";
            nodes.planList.replaceChildren();
            if (dialog.question.suggestChat && dialog.conversationMode === "task") {
                const option = elementText("li", "ai-question-option", "");
                const button = elementText("button", "text-button",
                    dialog.chatEnabled ? "切换到聊天" : "打开聊天设置");
                button.type = "button";
                button.addEventListener("click", () => dialog.chatEnabled ? switchConversationMode("chat") : openChatSettings());
                option.append(button);
                nodes.planList.append(option);
            }
            const options = Array.isArray(dialog.question.options)
                ? dialog.question.options
                : [];
            options.forEach((option) => {
                const item = document.createElement("li");
                item.className = "ai-question-option";
                const button = document.createElement("button");
                button.type = "button";
                button.className = "text-button ai-question-option__button";
                button.textContent = option;
                button.addEventListener("click", () => {
                    nodes.composerInput.value = option;
                    submitGoal();
                });
                item.append(button);
                nodes.planList.append(item);
            });
            nodes.risk.dataset.risk = "READ_ONLY";
            nodes.risk.innerHTML = `${icon("shield", 14)}<span>尚未执行</span>`;
            nodes.run.disabled = true;
            updateSurfaces();
            return;
        }
        if (!dialog.plan) {
            nodes.planEyebrow.textContent = dialog.settings.configured
                ? "AI 工作流"
                : "AI 未接入";
            nodes.planTitle.textContent = dialog.settings.configured
                ? "尚未生成计划"
                : "请先输入 API Key";
            nodes.planList.replaceChildren();
            nodes.risk.dataset.risk = "READ_ONLY";
            nodes.risk.innerHTML = `${icon("shield", 14)}<span>风险等级：只读</span>`;
            nodes.run.disabled = true;
            updateSurfaces();
            return;
        }

        nodes.planEyebrow.textContent = dialog.plan.pendingActions
            ? "AI 动作 · 请确认"
            : "AI 计划 · 请确认";
        nodes.planTitle.textContent = dialog.plan.summary || dialog.plan.goal || "AI 计划";
        nodes.planList.replaceChildren();
        const steps = Array.isArray(dialog.plan.steps) ? dialog.plan.steps : [];
        const roots = (dialog.plan.queryResults || []).flatMap(({ payload }) =>
            Array.isArray(payload?.roots) ? payload.roots : []
        );
        steps.forEach((action, index) => {
            const item = document.createElement("li");
            item.className = "ai-plan-step";
            item.dataset.status = action.status || "waiting";

            const indexNode = document.createElement("span");
            indexNode.className = "ai-plan-step__index";
            indexNode.textContent = String(index + 1).padStart(2, "0");

            const copy = document.createElement("span");
            copy.className = "ai-plan-step__copy";
            const title = document.createElement("strong");
            title.textContent = action.title || action.actionId;
            const meta = document.createElement("small");
            meta.textContent = `${action.moduleId || "未知模块"} · ${riskLabel(action.risk)}`;
            copy.append(title, meta);
            if (action.arguments) {
                const details = document.createElement("details");
                details.append(elementText("summary", "", "查看待确认参数"));
                const args = { ...action.arguments };
                const rootLabel = roots.find((root) => root?.id === args.rootId)?.label;
                if (typeof rootLabel === "string" && rootLabel) {
                    args.rootId = rootLabel;
                }
                details.append(elementText("pre", "ai-plan-step__message", JSON.stringify(args, null, 2)));
                copy.append(details);
            }

            const status = document.createElement("span");
            status.className = "ai-plan-step__status";
            status.dataset.status = action.status || "waiting";
            status.textContent = statusLabel(action.status);

            const risk = document.createElement("span");
            risk.className = "ai-risk-chip";
            risk.dataset.risk = action.risk;
            risk.textContent = riskLabel(action.risk);

            item.append(indexNode, copy, status, risk);
            nodes.planList.append(item);
        });

        const highestRisk = dialog.plan.highestRisk || "READ_ONLY";
        nodes.risk.dataset.risk = highestRisk;
        nodes.risk.innerHTML = `${icon("alert", 14)}<span>风险等级：${riskLabel(highestRisk)}</span>`;
        updateSurfaces();
    }

    function renderProgress() {
        if (dialog.mode !== "running" || !dialog.plan) {
            nodes.progressTitle.textContent = dialog.settings.configured ? "AI 执行进度" : "AI 未接入";
            nodes.progressList.replaceChildren();
            return;
        }
        const steps = (dialog.plan.steps || []).map((step) => ({
            title: step.title || step.actionId,
            moduleTitle: step.moduleId
        }));
        nodes.progressTitle.textContent = "运行进度";
        nodes.progressList.replaceChildren();
        steps.forEach((action) => {
            const item = document.createElement("li");
            item.dataset.status = "waiting";
            const copy = document.createElement("span");
            copy.className = "ai-progress-copy";
            const title = document.createElement("strong");
            title.textContent = action.title;
            const meta = document.createElement("small");
            meta.textContent = action.moduleTitle || "目标模块不可见";
            copy.append(title, meta);
            const state = elementText("span", "ai-progress-state", "等待执行");
            item.append(copy, state);
            nodes.progressList.append(item);
        });
    }

    function renderAll() {
        renderPlan();
        renderProgress();
        updateSurfaces();
    }

    function captureDockFrame() {
        const shell = nodes.launcher.getBoundingClientRect();
        const style = getComputedStyle(nodes.launcher);
        // ComputedStyle is live. Copy the values before cancelling a running animation.
        const radius = style.borderRadius.endsWith("%")
            ? Math.min(shell.width, shell.height) * Number.parseFloat(style.borderRadius) / 100 + "px"
            : style.borderRadius;
        return {
            shell,
            icon: nodes.launcherIcon.getBoundingClientRect(),
            opacity: Number(getComputedStyle(nodes.composer).opacity),
            paint: {
                borderColor: style.borderColor, borderWidth: style.borderWidth,
                borderRadius: radius, backgroundColor: style.backgroundColor, color: style.color
            }
        };
    }

    function stopDockMorph() {
        const active = [dialog.morphAnimation, dialog.iconAnimation, dialog.contentAnimation];
        dialog.morphAnimation = null;
        dialog.iconAnimation = null;
        dialog.contentAnimation = null;
        dialog.morphing = false;
        dock.dataset.morphing = "false";
        delete dock.dataset.morph;
        dock.dataset.draggable = String(canDragAiDock(dialog));
        active.forEach((animation) => animation?.cancel());
    }

    function moveComposerIcon(expanded) {
        const iconInSendButton = nodes.sendIcon.contains(nodes.launcherIcon);
        if (expanded && !iconInSendButton) {
            nodes.sendIcon.append(nodes.launcherIcon);
        } else if (!expanded && iconInSendButton) {
            nodes.launcher.append(nodes.launcherIcon);
        }
        renderAiIcon();
    }

    function animateDockTransition(expanded, before, interrupted) {
        stopDockMorph();
        moveComposerIcon(expanded);
        const style = getComputedStyle(dock);
        const themedDuration = parseCssDuration(style.getPropertyValue("--duration-normal"), 240);
        if (themedDuration <= 0
            || typeof nodes.launcher.animate !== "function") return;

        const end = captureDockFrame();
        if (!before.shell.width || !end.shell.width || !before.icon.width || !end.icon.width) return;
        const easing = style.getPropertyValue("--ease-out").trim() || "cubic-bezier(0.22, 1, 0.36, 1)";
        const fullDuration = Math.min(260, themedDuration);
        const fullDistance = Math.max(1, nodes.composer.offsetWidth - dock.offsetWidth);
        const remaining = Math.min(1, Math.abs(end.shell.width - before.shell.width) / fullDistance);
        const duration = interrupted ? fullDuration * Math.max(0.42, remaining) : fullDuration;
        const translate = (x, y) => "translate3d(" + x + "px, " + y + "px, 0)";
        // Both edges interpolate from the launcher rectangle to the final bar.
        const deltaX = before.shell.left - end.shell.left;
        const deltaY = before.shell.top - end.shell.top;
        const origin = translate(deltaX, deltaY);
        const center = (rect) => ({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
        const fromIcon = center(before.icon);
        // During closing the icon is already back in the stretching shell, centered by its grid.
        const toIcon = center(expanded ? end.icon : before.shell);
        const shellFrame = (frame, transform) => ({
            width: frame.shell.width + "px", height: frame.shell.height + "px", ...frame.paint, transform
        });
        const from = shellFrame(before, origin);
        const to = shellFrame(end, translate(0, 0));
        const press = expanded && !interrupted && before.shell.width <= dock.offsetWidth + 1;
        const pressOffset = 0.12;
        // Stretch along the original centerline before settling into the clamped box.
        const stretchOffset = 0.64;
        const pressed = {
            ...from, width: before.shell.width * 0.97 + "px", height: before.shell.height * 0.97 + "px",
            transform: translate(deltaX + before.shell.width * 0.015,
                deltaY + before.shell.height * 0.015),
            offset: pressOffset, easing
        };
        const stretched = {
            ...to, width: before.shell.width + (end.shell.width - before.shell.width) * 0.96 + "px",
            height: from.height, transform: translate(deltaX * 0.04, deltaY),
            offset: stretchOffset, easing: "ease-out"
        };
        const shellFrames = press
            ? [{ ...from, offset: 0, easing: "ease-out" }, pressed, stretched, to]
            : [from, to];

        dialog.morphing = true;
        dock.dataset.morphing = "true";
        dock.dataset.draggable = "false";
        dock.dataset.morph = expanded ? "opening" : "closing";
        const morphAnimation = nodes.launcher.animate(shellFrames, {
            duration, easing: press ? "linear" : easing, fill: "both"
        });
        const iconStart = { transform: translate(fromIcon.x - toIcon.x, fromIcon.y - toIcon.y)
            + " scale(" + before.icon.width / end.icon.width + ")" };
        const iconEnd = { transform: translate(0, 0) + " scale(1)" };
        const iconAnimation = nodes.launcherIcon.animate(
            press ? [
                iconStart, { ...iconStart, offset: pressOffset, easing },
                { transform: translate(0, fromIcon.y - toIcon.y) + " scale(1)",
                    offset: stretchOffset, easing: "ease-out" }, iconEnd
            ] : [iconStart, iconEnd],
            { duration, easing: press ? "linear" : easing, fill: "both" }
        );
        const contentAnimation = nodes.composer.animate(
            expanded && !interrupted
                ? [{ opacity: before.opacity }, { opacity: 0, offset: stretchOffset }, { opacity: 1 }]
                : [{ opacity: before.opacity }, { opacity: expanded ? 1 : 0 }],
            { duration, easing: expanded ? "linear" : "ease-out", fill: "both" }
        );
        dialog.morphAnimation = morphAnimation;
        dialog.iconAnimation = iconAnimation;
        dialog.contentAnimation = contentAnimation;
        void Promise.allSettled([morphAnimation.finished, iconAnimation.finished, contentAnimation.finished])
            .then(() => {
                if (dialog.morphAnimation === morphAnimation) stopDockMorph();
            });
    }

    function setState({
        mode = dialog.mode,
        composerOpen = dialog.composerOpen,
        panelOpen = dialog.panelOpen,
        focus = null
    } = {}) {
        if (workspace && dialog.enabled) composerOpen = true;
        const before = !workspace && dialog.composerOpen !== composerOpen ? captureDockFrame() : null;
        const interrupted = dialog.morphing;
        dialog.mode = mode;
        dialog.composerOpen = composerOpen;
        dialog.panelOpen = panelOpen;
        if (mode !== "running") {
            clearLater(dialog.popoverTimer);
            dialog.popoverTimer = null;
            dialog.popoverOpen = false;
        }
        renderAll();
        if (before) animateDockTransition(composerOpen, before, interrupted);
        if (focus) {
            window.requestAnimationFrame(() => {
                if (dialog.composerOpen === composerOpen && !focus.closest("[inert]")) {
                    focus.focus({ preventScroll: true });
                    if (workspace && nodes.plan.contains(focus)) revealWorkspacePlanControl(focus);
                }
            });
        }
    }

    // 聚焦确认键只滚动结果卡，不让浏览器连同背景和星盘一起滚动。
    function revealWorkspacePlanControl(control) {
        const pane = nodes.plan.getBoundingClientRect();
        const target = control.getBoundingClientRect();
        if (target.bottom > pane.bottom - 4) {
            nodes.plan.scrollTop += target.bottom - pane.bottom + 4;
        } else if (target.top < pane.top + 4) {
            nodes.plan.scrollTop += target.top - pane.top - 4;
        }
    }

    function cancelWorkspaceFlight() {
        if (!workspaceFlight) return;
        const flight = workspaceFlight;
        workspaceFlight = null;
        flight.animation.cancel();
        flight.element.remove();
        delete dock.dataset.workspaceFlight;
    }

    function flashWorkspaceExchange(target, arriving) {
        if (document.hidden || document.documentElement.dataset.theme !== "living-chronicle"
            || document.documentElement.dataset.motion !== "gentle"
            || !window.matchMedia("(min-width: 1100px) and (min-height: 720px)").matches) return;
        const pulse = document.createElement("span");
        pulse.className = "chronicle-exchange-pulse";
        pulse.dataset.direction = arriving ? "in" : "out";
        pulse.setAttribute("aria-hidden", "true");
        pulse.style.left = target.left + target.width / 2 + "px";
        pulse.style.top = target.top + target.height / 2 + "px";
        document.body.append(pulse);
        const remove = () => pulse.remove();
        pulse.addEventListener("animationend", remove, { once: true });
        pulse.addEventListener("animationcancel", remove, { once: true });
        window.setTimeout(remove, 900);
    }

    function flyWorkspaceBall(from, to, arriving, departingIdle) {
        const style = getComputedStyle(dock);
        const duration = parseCssDuration(style.getPropertyValue("--duration-slow"), 0);
        if (!duration || !from.width || !to.width) return;
        const ball = document.createElement("span");
        if (typeof ball.animate !== "function") return;
        ball.className = "ai-launcher chronicle-flight";
        ball.setAttribute("aria-hidden", "true");
        ball.inert = true;
        const decoration = nodes.launcherIcon.cloneNode(true);
        decoration.removeAttribute("id");
        decoration.style.setProperty("--ai-icon-size", "26px");
        ball.append(decoration);
        ball.style.left = from.left + from.width / 2 + "px";
        ball.style.top = from.top + from.height / 2 + "px";
        document.body.append(ball);
        const dx = to.left + to.width / 2 - (from.left + from.width / 2);
        const dy = to.top + to.height / 2 - (from.top + from.height / 2);
        const animation = ball.animate([
            { transform: "translate(-50%, -50%) scale(" + (arriving ? 1 : 0.42) + ")", opacity: arriving ? 1 : 0.2 },
            { transform: "translate(calc(-50% + " + dx + "px), calc(-50% + " + dy
                + "px)) scale(" + (arriving ? 0.42 : 1) + ")", opacity: arriving ? 0 : 1 }
        ], { duration, easing: style.getPropertyValue("--ease-out").trim() || "ease-out", fill: "both" });
        workspaceFlight = { animation, element: ball };
        if (!arriving) {
            dock.dataset.workspaceFlight = "true";
            if (departingIdle) flashWorkspaceExchange(from, false);
        }
        const finish = () => {
            if (workspaceFlight?.animation === animation) cancelWorkspaceFlight();
        };
        void animation.finished.then(() => {
            if (arriving && workspaceFlight?.animation === animation && workspace?.stage.hasAttribute("data-idle")) {
                flashWorkspaceExchange(to, true);
            }
            finish();
        }, finish);
    }

    function setWorkspace(next, { animate = false, focus = false } = {}) {
        if (workspace?.slot === next?.slot) return;
        const movingBall = workspaceFlight?.element.getBoundingClientRect();
        const from = animate && (movingBall || (workspace
            ? workspace.stage.getBoundingClientRect()
            : dock.getBoundingClientRect()));
        cancelWorkspaceFlight();
        stopDockMorph();
        dialog.snapAnimation?.cancel();
        dialog.snapAnimation = null;
        dialog.snapAnimating = false;
        dialog.drag = null;
        dialog.dragging = false;
        setSnapTargetState(false, false);
        const departingIdle = workspace?.stage.hasAttribute("data-idle") === true;
        workspace?.stage.removeAttribute("data-idle");
        workspace?.stage.removeAttribute("data-assemble");
        workspaceComposerResize?.disconnect();
        workspace?.slot.style.removeProperty("--chronicle-composer-lift");
        workspace?.slot.parentElement?.style.removeProperty("--chronicle-backdrop-size");
        workspaceBackdropViewport = "";
        workspace = next;
        nodes.plan.style.removeProperty("--chronicle-result-tail");
        nodes.plan.style.removeProperty("--chronicle-result-room");
        nodes.progress.style.removeProperty("--chronicle-progress-room");
        if (workspace) {
            nodes.composer.tabIndex = -1;
            // 首页舞台持续运行；输入、输入法及请求状态不得重新挂载盘面动画。
            // 主题的三档动效仍由 CSS 决定。离开首页时清除舞台状态。
            workspace.stage.setAttribute("data-idle", "");
            dock.dataset.workspace = "true";
            workspace.slot.append(dock);
            workspaceComposerResize?.observe(nodes.composer);
            for (const surface of [nodes.composer, nodes.plan, nodes.progress]) {
                for (const property of ["left", "right", "top", "bottom"]) {
                    surface.style.removeProperty(property);
                }
            }
            dock.dataset.composerAction = "full";
            delete dock.dataset.composerRow;
            nodes.plan.style.removeProperty("max-height");
        } else {
            nodes.composer.removeAttribute("tabindex");
            delete dock.dataset.workspace;
            dockParent.insertBefore(dock, dockNext);
            if (animate && dialog.position) {
                // 仅把本次离场落点放到右下角，保留其他主题使用的已保存位置。
                workspaceAnchorChanged = true;
                dialog.position = null;
                dock.dataset.anchor = "default";
            }
        }
        const composerOpen = Boolean(workspace) && dialog.enabled;
        dialog.composerOpen = composerOpen;
        if (!workspace) dialog.panelOpen = false;
        dialog.popoverOpen = false;
        moveComposerIcon(composerOpen);
        renderAll();
        if (workspace?.stage.hasAttribute("data-idle") && document.documentElement.dataset.motion === "gentle"
            && window.matchMedia("(min-width: 1100px) and (min-height: 720px)").matches) {
            const stage = workspace.stage;
            const finishAssembly = (event) => {
                if (event.animationName !== "living-chronicle-assembly-halo") return;
                stage.removeAttribute("data-assemble");
                stage.removeEventListener("animationend", finishAssembly);
                stage.removeEventListener("animationcancel", finishAssembly);
            };
            stage.addEventListener("animationend", finishAssembly);
            stage.addEventListener("animationcancel", finishAssembly);
            stage.setAttribute("data-assemble", "");
        }
        if (from) {
            const to = workspace ? workspace.stage.getBoundingClientRect() : dock.getBoundingClientRect();
            flyWorkspaceBall(from, to, Boolean(workspace), departingIdle);
        }
        if (focus && composerOpen && !window.matchMedia("(max-width: 820px)").matches
            && !document.querySelector("dialog[open]") && !dialog.panelOpen) {
            nodes.composerInput.focus({ preventScroll: true });
        }
    }

    function leaveWorkspaceTheme() {
        cancelWorkspaceFlight();
        if (workspaceAnchorChanged) {
            workspaceAnchorChanged = false;
            restoreStoredPosition();
        }
    }

    // 同时递增回合与运行代次，等于让所有在途响应失效；随后清空内容、延迟任务和
    // 非交互调用轨迹，确保新一轮对话不会继承上一轮的确认或进度。
    function clearPlan() {
        dialog.runGeneration += 1;
        dialog.requestGeneration += 1;
        dialog.plan = null;
        dialog.question = null;
        dialog.query = null;
        dialog.error = "";
        dialog.busy = false;
        clearMemoryCard();
        clearLater(dialog.collapseTimer);
        dialog.collapseTimer = null;
        resetInvocationTracking();
    }

    function collapseAndReset({ focusLauncher = true } = {}) {
        attachments.clear();
        clearPlan();
        dialog.chatTaskDraft = false;
        dialog.chatTaskAwaitingReply = false;
        dialog.popoverOpen = false;
        nodes.composerInput.value = "";
        setState({
            mode: "collapsed",
            composerOpen: false,
            panelOpen: false
        });
        if (focusLauncher) {
            window.requestAnimationFrame(() => nodes.launcher.focus({ preventScroll: true }));
        }
    }

    function collapsePlanOnly({ focusLauncher = false } = {}) {
        if (!dialog.panelOpen) {
            return;
        }
        dialog.popoverOpen = false;
        setState({
            mode: dialog.mode,
            composerOpen: dialog.composerOpen,
            panelOpen: false
        });
        if (focusLauncher) {
            window.requestAnimationFrame(() => {
                // 回复未到时输入区仍禁用，把焦点放回可用的结果入口或输入区容器。
                const target = !workspace ? nodes.launcher
                    : !nodes.composerInput.disabled ? nodes.composerInput
                    : workspaceResult && !workspaceResult.hidden ? workspaceResult : nodes.composer;
                target.focus({ preventScroll: true });
            });
        }
    }

    let greetingRequest;
    let greetingNotice;
    let greetingAcknowledged = false;

    async function showMemoryGreeting({ startup = false } = {}) {
        const target = dock.querySelector("#ai-memory-greeting");
        if (!target) return;
        try {
            const greeting = await (greetingRequest ??= loadMemoryGreeting());
            const notice = greeting?.latest;
            if (!notice) return;

            const permanentProposal = notice.kind === "permanent-proposal";
            const permanentSaved = notice.kind === "permanent";
            const pending = notice.kind === "proposal" || permanentProposal;
            const short = notice.kind === "short";
            const title = {
                "permanent-proposal": "永久记忆提案待确认",
                permanent: "已保存永久记忆",
                proposal: "长期记忆提案待确认",
                long: "已保存长期记忆"
            }[notice.kind] || "已记住";
            if (startup && (permanentProposal || permanentSaved) && !dialog.composerOpen) {
                onNotice(title + "。可在「AI 记忆」设置中查看。");
            }
            if ((dialog.composerOpen || (startup && (permanentProposal || permanentSaved))) && !greetingAcknowledged) {
                greetingAcknowledged = true;
                void acknowledgeMemoryGreeting(notice.id).catch(() => { greetingAcknowledged = false; });
            }
            if (greetingNotice === notice) return;
            greetingNotice = notice;
            const summary = document.createElement("p");
            summary.textContent = title + " · " + notice.key + "：" + notice.value;
            if (short && notice.expiresAt) {
                summary.textContent += " · " + new Date(notice.expiresAt).toLocaleDateString("zh-CN") + " 到期";
            }
            if (greeting.count > 1) summary.textContent += " · 共 " + greeting.count + " 条更新";

            const review = elementText("button", "text-button", pending ? "查看提案" : "查看记忆");
            review.type = "button";
            review.addEventListener("click", openMemorySettings);
            target.replaceChildren(summary, review);
            if (short) {
                const undo = elementText("button", "text-button", "撤销");
                undo.type = "button";
                undo.addEventListener("click", async () => {
                    undo.disabled = true;
                    try {
                        await revokeMemoryGreeting(notice);
                        target.hidden = true;
                        onNotice("已撤销短期记忆。");
                    } catch (error) {
                        undo.disabled = false;
                        onNotice(error.message || "撤销失败。", { error: true });
                    }
                });
                target.append(undo);
            }
            target.hidden = false;
            updateExpandedGeometry();
        } catch {
            greetingRequest = undefined;
        }
    }

    function memoryContext(mode) {
        if (!memoryContexts.has(mode)) {
            memoryContexts.set(mode, {
                scope: globalThis.crypto?.randomUUID?.()
                    ?? Date.now().toString(36) + "-" + Math.random().toString(36).slice(2),
                previousMessage: "",
                lastActivity: performance.now()
            });
        }
        return memoryContexts.get(mode);
    }

    function clearMemoryCard() {
        memoryPending = false;
        if (memoryCard) {
            memoryCard.hidden = true;
            memoryCard.replaceChildren();
        }
    }

    function showMemoryConfirmation(proposal) {
        const { id, key, value, level, previous, expiresAt, remaining, shortExpiresAt, previousByLevel } = proposal;
        if (typeof id !== "string" || typeof key !== "string" || typeof value !== "string"
            || !Object.hasOwn(memoryLevelLabels, level)) {
            throw new Error("记忆提案响应格式非法。");
        }
        memoryPending = true;
        memoryCard.hidden = false;
        const controls = elementText("div", "ai-memory-controls", "");
        const label = elementText("label", "", "保存为 ");
        const levels = document.createElement("select");
        for (const [name, text] of Object.entries(memoryLevelLabels)) levels.append(new Option(text, name));
        levels.value = level;
        label.append(levels);
        const detail = elementText("p", "", "");
        const replacementArea = elementText("div", "ai-memory-controls", "");
        const status = elementText("p", "", "");
        status.setAttribute("role", "status");
        const save = elementText("button", "text-button", "确认记住");
        const cancel = elementText("button", "text-button", "取消");
        save.type = cancel.type = "button";
        controls.append(label, replacementArea, save, cancel);
        memoryCard.replaceChildren(elementText("strong", "", "确认记忆"),
            elementText("p", "", key + "：" + value));
        const previousRow = elementText("p", "", "");
        memoryCard.append(previousRow, detail, controls, status);

        let replacement = null;
        let choiceRevision = 0;
        const updateChoice = async () => {
            const revision = ++choiceRevision;
            replacement = null;
            replacementArea.replaceChildren();
            const original = previousByLevel?.[levels.value]
                ?? (levels.value === level ? (typeof previous === "string" ? previous : previous?.value) : null);
            previousRow.hidden = !original;
            previousRow.textContent = original ? "原记忆：" + original : "";
            const expiry = levels.value === "short" ? (shortExpiresAt || expiresAt) : null;
            detail.textContent = expiry ? "预计到期时间 " + new Date(expiry).toLocaleString("zh-CN") : "";
            status.textContent = "";
            save.disabled = false;
            updateExpandedGeometry();
            if (levels.value !== "permanent") return;
            if (Number.isInteger(remaining)) detail.textContent = "剩余永久槽位 " + remaining;
            save.disabled = true;
            try {
                const memory = await loadMemory();
                if (revision !== choiceRevision || !controls.isConnected) return;
                replacement = permanentReplacement(memory, key, value);
                if (replacement) replacementArea.append(replacement.field);
                save.disabled = false;
                updateExpandedGeometry();
            } catch (error) {
                if (revision !== choiceRevision || !controls.isConnected) return;
                status.textContent = error?.message || "无法读取永久记忆。";
                const retry = elementText("button", "text-button", "重新读取");
                retry.type = "button";
                retry.addEventListener("click", updateChoice);
                replacementArea.append(retry);
                updateExpandedGeometry();
            }
        };
        levels.addEventListener("change", updateChoice);
        cancel.addEventListener("click", () => {
            clearMemoryCard();
            updateSurfaces();
            nodes.composerInput.focus();
        });
        save.addEventListener("click", async () => {
            if (replacement && !replacement.select.reportValidity()) return;
            const generation = ++dialog.requestGeneration;
            const selectedLevel = levels.value;
            dialog.busy = true;
            const formControls = [...controls.querySelectorAll("button, select")];
            formControls.forEach((control) => { control.disabled = true; });
            status.textContent = "正在保存…";
            updateSurfaces();
            let saved = false;
            try {
                const result = await confirmMemory({
                    id,
                    level: selectedLevel,
                    ...(replacement ? { replacementKey: replacement.select.value } : {})
                });
                if (generation !== dialog.requestGeneration) return;
                if (!Object.hasOwn(memoryLevelLabels, result?.level)) {
                    throw new Error("记忆确认响应格式非法。");
                }
                saved = true;
                clearMemoryCard();
                onNotice("已保存为" + memoryLevelLabels[result.level] + "。");
            } catch (error) {
                if (generation !== dialog.requestGeneration) return;
                formControls.forEach((control) => { control.disabled = false; });
                await updateChoice();
                if (generation === dialog.requestGeneration) {
                    status.textContent = error?.message || "记忆保存失败。";
                }
            } finally {
                if (generation === dialog.requestGeneration) {
                    dialog.busy = false;
                    updateSurfaces();
                    if (saved) nodes.composerInput.focus();
                }
            }
        });
        void updateChoice();
        levels.focus();
    }

    async function interceptMemory(message, mode) {
        const context = memoryContext(mode);
        const payload = memoryProposalRequest(
            message, context.previousMessage, mode === "chat-task" ? "task" : mode, context.scope
        );
        if (!payload || !memoryCard) return false;
        const generation = ++dialog.requestGeneration;
        dialog.busy = true;
        updateSurfaces();
        try {
            const proposal = await proposeMemory(payload);
            if (generation !== dialog.requestGeneration) return true;
            if (proposal == null) return false;
            context.lastActivity = performance.now();
            showMemoryConfirmation(proposal);
            context.previousMessage = message;
            nodes.composerInput.value = "";
        } catch (error) {
            if (generation === dialog.requestGeneration) {
                clearMemoryCard();
                onNotice(error?.message || "无法生成记忆提案。", { error: true });
            }
        } finally {
            if (generation === dialog.requestGeneration) {
                dialog.busy = false;
                updateSurfaces();
                if (!memoryPending) nodes.composerInput.focus();
            }
        }
        return true;
    }

    function expireChatContext() {
        const context = memoryContexts.get("chat");
        const lastActivity = dialog.chatConversationId ? context?.lastResponseAt : context?.lastActivity;
        if (lastActivity != null && performance.now() - lastActivity >= 600_000) {
            memoryContexts.delete("chat");
            dialog.chatConversationId = "";
            dialog.chatTurns = [];
        }
    }

    function switchConversationMode(mode, { focusInput = true } = {}) {
        if (dialog.busy || (mode === "chat" && !dialog.chatEnabled)) return;
        if (mode === "chat") expireChatContext();
        if (dialog.conversationMode !== mode) {
            dialog.chatTaskAwaitingReply = false;
            dialog.chatTaskDraft = false;
            clearPlan();
        }
        dialog.conversationMode = mode;
        const configured = dialog.settings.configured;
        const chatting = configured && mode === "chat";
        setState({
            mode: chatting ? "chatting" : configured ? "composing" : "unconfigured",
            composerOpen: true,
            // 首页空对话不盖住模式和附件入口，首个实际请求会打开回复区。
            panelOpen: chatting && (!workspace || dialog.chatTurns.length > 0 || Boolean(dialog.chatError)),
            focus: focusInput ? (configured ? nodes.composerInput : nodes.inlineKey) : null
        });
    }

    async function submitChatMessage(message, attachmentContext = null) {
        const context = memoryContext("chat");
        const generation = ++dialog.requestGeneration;
        dialog.busy = true;
        dialog.chatError = "";
        // 屏蔽已由新消息替代的卡片，聊天与待确认任务不共享可执行状态。
        dialog.plan = null;
        dialog.question = null;
        dialog.query = null;
        dialog.error = "";
        setState({ mode: "chatting", composerOpen: true, panelOpen: true });
        try {
            if (!attachmentContext) context.previousMessage = message;
            const response = await sendChat({
                message,
                ...(attachmentContext ? { attachmentContext } : {}),
                memoryContextId: context.scope,
                conversationId: dialog.chatConversationId || null,
                clientRequestId: globalThis.crypto?.randomUUID?.()
                    ?? "chat-" + Date.now() + "-" + Math.random().toString(36).slice(2)
            });
            if (generation !== dialog.requestGeneration) return;
            if (typeof response?.reply !== "string" || typeof response.conversationId !== "string") {
                throw new Error("AI 聊天响应格式非法。");
            }
            if (dialog.chatConversationId && response.conversationId !== dialog.chatConversationId) {
                dialog.chatTurns = [];
            }
            dialog.chatConversationId = response.conversationId;
            dialog.executionReceipt = null;
            context.lastResponseAt = performance.now();
            dialog.chatTurns = [...dialog.chatTurns, {
                message, reply: response.reply, taskGoal: response.taskGoal, submitted: false,
                attachmentNames: attachmentContext?.files.map((file) => file.name) ?? []
            }].slice(-6);
            if (attachmentContext) attachments.clear();
            nodes.composerInput.value = "";
        } catch (error) {
            if (generation !== dialog.requestGeneration) return;
            dialog.chatError = error?.message || "AI 聊天请求失败。";
        } finally {
            if (generation === dialog.requestGeneration) {
                dialog.busy = false;
                setState({ mode: "chatting", focus: nodes.composerInput });
            }
        }
    }

    async function startNewChat() {
        if (dialog.busy || attachments.pending()) return;
        attachments.clear();
        const generation = ++dialog.requestGeneration;
        let cleared = false;
        dialog.busy = true;
        updateSurfaces();
        try {
            if (dialog.chatConversationId) await resetChat(dialog.chatConversationId);
            if (generation !== dialog.requestGeneration) return;
            memoryContexts.delete("chat");
            memoryContexts.delete("chat-task");
            dialog.chatConversationId = "";
            dialog.chatTaskConversationId = "";
            dialog.chatTaskAwaitingReply = false;
            dialog.chatTaskDraft = false;
            dialog.chatTurns = [];
            dialog.chatError = "";
            dialog.executionReceipt = null;
            cleared = true;
            nodes.composerInput.value = "";
        } catch (error) {
            if (generation !== dialog.requestGeneration) return;
            dialog.chatError = error?.message || "无法清空聊天会话。";
        } finally {
            if (generation === dialog.requestGeneration) {
                if (cleared) clearPlan();
                dialog.busy = false;
                switchConversationMode("chat");
            }
        }
    }

    function openComposer({ focusInput = true, pointerOffsetX = 0 } = {}) {
        if (!dialog.enabled) return;
        dialog.composerPointerOffsetX = pointerOffsetX;
        void showMemoryGreeting();
        if (dialog.conversationMode === "chat") {
            if (["running", "planning", "question", "error", "query"].includes(dialog.mode)) {
                showPlanPanel();
                return;
            }
            switchConversationMode("chat", { focusInput });
            return;
        }
        clearPlan();
        memoryContexts.delete("task");
        dialog.conversationId = "";
        dialog.popoverOpen = false;
        const configured = dialog.settings.configured === true;
        setState({
            mode: configured ? "composing" : "unconfigured",
            composerOpen: true,
            panelOpen: false,
            focus: focusInput ? (configured ? nodes.composerInput : nodes.inlineKey) : null
        });
    }

    function showPlanPanel() {
        if ((!dialog.plan && !dialog.question && !dialog.error && !dialog.query)
            || ![
                "planning",
                "running",
                "question",
                "error",
                "query"
            ].includes(dialog.mode)) {
            return;
        }
        clearLater(dialog.collapseTimer);
        dialog.collapseTimer = null;
        setState({
            mode: dialog.mode,
            composerOpen: true,
            panelOpen: true,
            focus: nodes.planClose
        });
    }

    function scheduleRunningCollapse() {
        if (workspace) return;
        clearLater(dialog.collapseTimer);
        dialog.collapseTimer = later(() => {
            dialog.collapseTimer = null;
            if (dialog.mode === "running" && dialog.panelOpen
                && !dialog.resizing
                && !dock.matches(":hover")
                && !dock.contains(document.activeElement)) {
                collapsePlanOnly({ focusLauncher: true });
            }
        }, AI_RUNNING_LEAVE_DELAY_MS);
    }

    // 进度气泡使用独立的显示/隐藏延迟，指针从入口移到浮层时会取消隐藏，避免鼠标
    // 穿过间隙时闪断；运行面板打开时不叠加浮层。
    function showProgressPopover() {
        if (dialog.mode !== "running" || dialog.panelOpen) {
            return;
        }
        clearLater(dialog.popoverTimer);
        dialog.popoverTimer = later(() => {
            dialog.popoverTimer = null;
            if (dialog.mode !== "running" || dialog.panelOpen) return;
            dialog.popoverOpen = true;
            renderProgress();
            updateSurfaces();
        }, 70);
    }

    function hideProgressPopover() {
        clearLater(dialog.popoverTimer);
        dialog.popoverTimer = later(() => {
            dialog.popoverTimer = null;
            dialog.popoverOpen = false;
            updateSurfaces();
        }, AI_PROGRESS_HIDE_DELAY_MS);
    }

    // 内联凭据只从当前输入控件读取，成功后立即清空控件内容；失败会尽力清除宿主进程
    // 中的临时配置，但保留原始连接错误，不把它覆盖成清理错误。
    async function connectTemporaryApi() {
        const apiKey = nodes.inlineKey.value.trim();
        if (!apiKey) {
            onNotice("请输入 API Key。", { error: true });
            nodes.inlineKey.focus({ preventScroll: true });
            return;
        }
        dialog.busy = true;
        setState({
            mode: "unconfigured",
            composerOpen: true,
            panelOpen: false
        });
        try {
            const saved = await saveAiSettings({
                mode: "DEEPSEEK",
                apiKey,
                baseUrl: null,
                model: null,
                allowDeleteDirect: dialog.settings.allowDeleteDirect
            });
            const test = await testAiSettings();
            if (test?.ok === false) {
                throw new Error(test.message || "模型连接测试失败");
            }
            dialog.settings = normalizeSettings(saved);
            dialog.error = "";
            onAiSettingsChanged(saved);
            nodes.inlineKey.value = "";
            dialog.busy = false;
            setState({
                mode: "composing",
                composerOpen: true,
                panelOpen: false,
                focus: nodes.composerInput
            });
            onNotice("API Key 已确认；DeepSeek 连接测试成功，可以开始生成。");
        } catch (error) {
            try {
                const cleared = await clearAiSettings();
                dialog.settings = normalizeSettings(cleared);
                onAiSettingsChanged(cleared);
            } catch {
                // 保留原始连接错误，清除失败不覆盖用户可见原因。
            }
            dialog.busy = false;
            dialog.error = error?.message || "AI 接入失败";
            setState({
                mode: "unconfigured",
                composerOpen: true,
                panelOpen: false
            });
            onNotice(dialog.error, { error: true });
        }
    }

    // 每个自然语言回合递增 requestGeneration；较慢的旧响应即使晚到也会被丢弃。
    // clientRequestId 交给宿主去重，避免网络重试造成重复写入。
    async function submitGoal(chatTaskGoal, { asTask = false } = {}) {
        if (dialog.busy || memoryPending || attachments.pending()) return;
        if (!dialog.settings.configured) {
            await connectTemporaryApi();
            return;
        }
        const fromChat = dialog.conversationMode === "chat";
        const chatting = fromChat && chatTaskGoal === undefined && !asTask
            && !dialog.chatTaskDraft && !dialog.chatTaskAwaitingReply;
        const withFiles = attachments.hasFiles();
        if (withFiles && !chatting) {
            onNotice("附件仅供聊天识别。请切换到聊天，或移除附件后继续任务。", { error: true });
            return;
        }
        const goal = (chatTaskGoal ?? nodes.composerInput.value).trim()
            || (withFiles ? "请识别并概述这些附件。" : "");
        if (!goal) {
            onNotice("请输入自然语言指令。", { error: true });
            nodes.composerInput.focus({ preventScroll: true });
            return;
        }
        if (withFiles) {
            const attachmentContext = await attachments.prepareSend();
            if (!attachmentContext || dialog.busy || !dialog.enabled || !dialog.chatEnabled) return;
            expireChatContext();
            await submitChatMessage(goal, attachmentContext);
            return;
        }
        const memoryMode = chatting ? "chat" : fromChat ? "chat-task" : "task";
        if (chatting) expireChatContext();
        if (chatTaskGoal === undefined && await interceptMemory(goal, memoryMode)) return;
        if (chatting) {
            await submitChatMessage(goal);
            return;
        }
        const generation = ++dialog.requestGeneration;
        dialog.busy = true;
        dialog.error = "";
        dialog.plan = null;
        dialog.question = null;
        dialog.query = null;
        dialog.executionReceipt = null;
        resetInvocationTracking();
        setState({
            mode: "sending",
            composerOpen: true,
            panelOpen: false
        });
        try {
            const continueTurn = await beforeAiTurn({ goal });
            if (generation !== dialog.requestGeneration) return;
            if (!continueTurn) {
                dialog.busy = false;
                setState({
                    mode: fromChat ? "chatting" : "composing",
                    composerOpen: true,
                    panelOpen: false,
                    focus: nodes.composerInput
                });
                return;
            }
            beginInvocationTracking();
            const context = memoryContext(memoryMode);
            if (chatTaskGoal === undefined) context.previousMessage = goal;
            const response = await interpretGoal({
                goal,
                memoryContextId: context.scope,
                conversationId: (fromChat ? dialog.chatTaskConversationId : dialog.conversationId) || null,
                ...(fromChat ? { requireConfirmation: true } : {}),
                clientRequestId: globalThis.crypto?.randomUUID?.()
                    ?? `ai-${Date.now()}-${Math.random().toString(36).slice(2)}`
            });
            if (generation !== dialog.requestGeneration) return;
            if (fromChat) {
                dialog.chatTaskDraft = false;
                dialog.chatTaskConversationId = response?.conversationId || dialog.chatTaskConversationId;
                dialog.chatTaskAwaitingReply = response?.kind === "QUESTION"
                    && response.message !== "请切换到聊天模式";
                nodes.composerInput.value = "";
            } else {
                dialog.conversationId = response?.conversationId || dialog.conversationId;
            }
            dialog.busy = false;
            if (response?.kind === "QUESTION") {
                dialog.plan = null;
                dialog.query = null;
                dialog.question = {
                    ...(response.question || { prompt: response.message || "请补充信息。", options: [] }),
                    suggestChat: response.message === "请切换到聊天模式"
                };
                setState({
                    mode: "question",
                    composerOpen: true,
                    panelOpen: true,
                    focus: nodes.planClose
                });
                onNotice(response.message || "AI 需要补充信息。", { source: "ai-task-preview" });
                return;
            }
            if (response?.kind === "PLAN") {
                dialog.question = null;
                dialog.query = null;
                dialog.plan = {
                    ...response.plan,
                    queryResults: response.queryResults,
                    summary: response.queryResults?.length ? response.message : null
                };
                setState({
                    mode: "planning",
                    composerOpen: true,
                    panelOpen: true,
                    focus: nodes.run
                });
                onNotice(response.message || "已生成 AI 计划，请确认。", { source: "ai-task-preview" });
                return;
            }
            if (response?.kind === "ACTIONS") {
                const execution = response.execution || null;
                if (!execution && response.actions?.length && response.highestRisk !== "READ_ONLY") {
                    dialog.question = null;
                    dialog.query = null;
                    dialog.plan = {
                        pendingActions: response.actions,
                        memoryTurn: response.requestId,
                        highestRisk: response.highestRisk,
                        queryResults: response.queryResults,
                        summary: response.message,
                        status: "PREVIEW",
                        steps: response.actions.map((action) => {
                            const module = (getModules() || []).find(
                                (candidate) => candidate?.moduleId === action.moduleId
                            );
                            const contract = module?.actions?.find(
                                (candidate) => candidate?.id === action.actionId
                            );
                            return {
                                ...action,
                                title: contract?.title,
                                risk: contract?.risk ?? response.highestRisk
                            };
                        })
                    };
                    setState({
                        mode: "planning",
                        composerOpen: true,
                        panelOpen: true,
                        focus: nodes.run
                    });
                    onNotice(response.message || "请核对并确认待执行动作。", { source: "ai-task-preview" });
                    return;
                }
                finishExecution(execution, { label: "AI 动作" });
                return;
            }
            if (response?.kind === "QUERY" || response?.kind === "VIEW") {
                const query = normalizeAiQueryResponse(response);
                if (!query.valid) {
                    throw new Error(query.error || "AI 查询结果格式非法。");
                }
                dialog.plan = null;
                dialog.question = null;
                dialog.query = query;
                setState({
                    mode: "query",
                    composerOpen: true,
                    panelOpen: true,
                    focus: nodes.planClose
                });
                const notice = query.notice
                    || (query.status === "OK"
                        ? `已完成 ${query.queries.length} 条本地查询，未执行任何动作。`
                        : query.status === "TRUNCATED"
                            ? "查询结果已截断，未执行任何动作。"
                            : "查询未全部完成，未执行任何动作。");
                onNotice(notice, { error: query.status === "FAILED" });
                return;
            }
            throw new Error("AI 返回了未知结果类型。");
        } catch (error) {
            if (generation !== dialog.requestGeneration) return;
            dialog.busy = false;
            dialog.error = error?.message || "AI 请求失败";
            dialog.plan = null;
            dialog.question = null;
            dialog.query = null;
            setState({
                mode: "error",
                composerOpen: true,
                panelOpen: true,
                focus: nodes.planClose
            });
            onNotice(dialog.error, { error: true });
        }
    }

    function parseCssDuration(value, fallback) {
        const text = String(value ?? "").trim();
        if (text.endsWith("ms")) {
            const parsed = Number.parseFloat(text);
            return Number.isFinite(parsed) ? parsed : fallback;
        }
        if (text.endsWith("s")) {
            const parsed = Number.parseFloat(text);
            return Number.isFinite(parsed) ? parsed * 1000 : fallback;
        }
        return fallback;
    }

    function visibleRect(node) {
        if (!node) return null;
        const rect = node.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return null;
        if (rect.right <= 0 || rect.bottom <= 0
            || rect.left >= window.innerWidth || rect.top >= window.innerHeight) {
            return null;
        }
        return rect;
    }

    function findActionTarget(moduleId) {
        const id = String(moduleId ?? "").trim();
        if (!id || typeof globalThis.CSS?.escape !== "function") {
            return null;
        }
        const escaped = globalThis.CSS.escape(id);
        const selectors = [
            `#main-content [data-module-view="${escaped}"]`,
            `#main-content .module-card[data-module-id="${escaped}"]`,
            `#main-content [data-module-id="${escaped}"]`
        ];
        for (const selector of selectors) {
            const node = document.querySelector(selector);
            if (visibleRect(node)) {
                return node;
            }
        }
        const sidebarTarget = document.querySelector(
            `.nav-item--module[data-module-id="${escaped}"]`
        );
        return visibleRect(sidebarTarget) ? sidebarTarget : null;
    }

    function invocationOrigin() {
        const source = dialog.panelOpen
            ? visibleRect(nodes.plan)
            : visibleRect(nodes.launcher) ?? visibleRect(dock);
        if (!source) return null;
        return {
            x: source.left + Math.min(24, source.width / 3),
            y: source.bottom - Math.min(20, source.height / 3)
        };
    }

    // 调用轨迹是覆盖层上的纯视觉提示。目标不可见时短暂等待后跳过；每个动画都注册
    // 幂等 cleanup，并同时受动画结束和超时约束，防止取消异常遗留高亮节点。
    async function animateInvocation(moduleId) {
        clearInvocationLayer();
        const origin = invocationOrigin();
        const target = findActionTarget(moduleId);
        if (!origin || !target) {
            await new Promise((resolve) => window.setTimeout(resolve, 80));
            return false;
        }

        const targetRect = target.getBoundingClientRect();
        const destination = {
            x: targetRect.left + targetRect.width / 2,
            y: targetRect.top + targetRect.height / 2
        };
        const dx = destination.x - origin.x;
        const dy = destination.y - origin.y;
        const angle = Math.atan2(dy, dx);

        const dot = document.createElement("span");
        dot.className = "ai-call-dot";
        dot.style.left = `${origin.x}px`;
        dot.style.top = `${origin.y}px`;
        callLayer.append(dot);
        target.classList.add("is-ai-invocation-target");

        const duration = parseCssDuration(
            getComputedStyle(dock).getPropertyValue("--duration-ai-call"),
            280
        );
        let animation = null;
        if (duration > 0 && typeof dot.animate === "function") {
            animation = dot.animate(
                [
                    {
                        transform: `translate3d(0, 0, 0) rotate(${angle}rad) scaleX(1)`,
                        opacity: 0.55,
                        offset: 0
                    },
                    {
                        transform: `translate3d(${dx * 0.24}px, ${dy * 0.24}px, 0) rotate(${angle}rad) scaleX(1.45)`,
                        opacity: 0.72,
                        offset: 0.5
                    },
                    {
                        transform: `translate3d(${dx * 0.7}px, ${dy * 0.7}px, 0) rotate(${angle}rad) scaleX(1.9)`,
                        opacity: 0.9,
                        offset: 0.8
                    },
                    {
                        transform: `translate3d(${dx}px, ${dy}px, 0) rotate(${angle}rad) scaleX(2.15)`,
                        opacity: 1,
                        offset: 1
                    }
                ],
                {
                    duration,
                    easing: "cubic-bezier(0.32, 0, 0.95, 0.2)",
                    fill: "forwards"
                }
            );
            await animation.finished.catch(() => {});
        } else {
            dot.style.transform = `translate3d(${dx}px, ${dy}px, 0) rotate(${angle}rad) scaleX(2.15)`;
        }

        let cleaned = false;
        const cleanup = () => {
            if (cleaned) return;
            cleaned = true;
            animation?.cancel();
            target.classList.remove("is-ai-invocation-target");
            dot.remove();
            invocationCleanups.delete(cleanup);
        };
        invocationCleanups.add(cleanup);
        later(cleanup, 160);
        return true;
    }

    function finishExecution(record, { label, error } = {}) {
        onClearTaskNotice();
        const receipt = buildExecutionReceipt(record, { label, error });
        const fromChat = dialog.conversationMode === "chat";
        const focus = dialog.composerOpen && nodes.plan.contains(document.activeElement)
            ? nodes.composerInput : null;
        dialog.busy = false;
        dialog.plan = null;
        dialog.question = null;
        dialog.query = null;
        dialog.error = "";
        dialog.executionReceipt = receipt;
        if (fromChat) {
            dialog.chatTurns = [...dialog.chatTurns, { receipt }].slice(-6);
        }
        setState({
            mode: fromChat ? "chatting" : receipt.status === "cancelled" ? "composing" : receipt.status,
            panelOpen: false,
            focus
        });
        resetInvocationTracking();
        if (record) notifyExecutionFinished(record);
    }

    function cancelTask() {
        if (dialog.busy || (dialog.mode !== "question"
            && (dialog.mode !== "planning" || dialog.plan?.status !== "PREVIEW"))) return;
        onClearTaskNotice();
        const fromChat = dialog.conversationMode === "chat";
        if (fromChat) {
            dialog.chatTaskConversationId = "";
            dialog.chatTaskAwaitingReply = false;
            dialog.chatTaskDraft = false;
            memoryContexts.delete("chat-task");
        } else {
            dialog.conversationId = "";
            memoryContexts.delete("task");
        }
        clearPlan();
        dialog.executionReceipt = { status: "cancelled", summary: "已取消任务，未执行任何动作。" };
        setState({
            mode: fromChat ? "chatting" : "composing",
            panelOpen: false,
            focus: nodes.composerInput
        });
    }

    // 待执行动作和独立 AI 计划只在用户点击确认后调用宿主。模块轨迹由宿主实际 STEP 事件驱动，
    // 不在确认前预演；最终状态仅采信宿主返回的执行记录。
    async function confirmPlan() {
        const { planId, pendingActions, memoryTurn } = dialog.plan ?? {};
        if ((!planId && !pendingActions) || dialog.busy || dialog.plan.status !== "PREVIEW") {
            return;
        }
        const generation = ++dialog.requestGeneration;
        dialog.busy = true;
        onClearTaskNotice();
        beginInvocationTracking();
        setState({
            mode: "running",
            composerOpen: true,
            panelOpen: true
        });
        try {
            const record = pendingActions
                ? await confirmAiActions(pendingActions, memoryTurn)
                : await confirmAiPlan(planId);
            if (generation !== dialog.requestGeneration) return;
            finishExecution(record, { label: pendingActions ? "AI 动作" : "AI 计划" });
        } catch (error) {
            if (generation !== dialog.requestGeneration) return;
            finishExecution(null, {
                label: pendingActions ? "AI 动作" : "AI 计划",
                error: error?.message || "宿主请求失败"
            });
        }
    }

    function setEnabled(enabled) {
        dialog.enabled = enabled === true;
        if (!dialog.enabled) {
            attachments.clear();
            clearPlan();
            dialog.popoverOpen = false;
            setState({
                mode: "collapsed",
                composerOpen: false,
                panelOpen: false
            });
        }
    }

    function reset() {
        attachments.clear();
        clearPlan();
        memoryContexts.clear();
        dialog.conversationId = "";
        dialog.chatConversationId = "";
        dialog.chatTaskConversationId = "";
        dialog.chatTaskAwaitingReply = false;
        dialog.chatTaskDraft = false;
        dialog.chatTurns = [];
        dialog.chatError = "";
        dialog.executionReceipt = null;
        dialog.popoverOpen = false;
        setState({
            mode: "collapsed",
            composerOpen: false,
            panelOpen: false
        });
    }

    function onLauncherClick(event) {
        if (Date.now() < dialog.suppressClickUntil
            || dialog.dragging
            || (dialog.morphing && dialog.composerOpen)
            || dialog.snapAnimating) {
            return;
        }
        const launcher = dock.getBoundingClientRect();
        const pointerOffsetX = event.detail > 0 ? event.clientX - launcher.left - launcher.width / 2 : 0;
        if (dialog.executionReceipt) {
            // 终态不重新打开浮层；主动打开输入框时仍可查看回执。
            setState({ composerOpen: true, panelOpen: false, focus: nodes.composerInput });
            return;
        }
        if (["running", "planning", "question", "error", "query"].includes(dialog.mode)) {
            showPlanPanel();
            return;
        }
        if (dialog.composerOpen) {
            const target = dialog.settings.configured
                ? nodes.composerInput
                : nodes.inlineKey;
            target.focus({ preventScroll: true });
            return;
        }
        openComposer({ pointerOffsetX });
    }

    function onPlanCloseClick() {
        collapsePlanOnly({ focusLauncher: true });
    }

    function onComposerSubmit(event) {
        event.preventDefault();
        submitGoal();
    }

    function onComposerKeyDown(event) {
        if (event.key === "Escape") {
            event.preventDefault();
            if (workspace) collapsePlanOnly();
            else collapseAndReset();
            return;
        }
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
            event.preventDefault();
            submitGoal();
        }
    }

    function onMorphKeyDown(event) {
        if (event.key === "Escape" && !event.defaultPrevented && dialog.morphing
            && dialog.composerOpen && !dock.contains(event.target)) {
            event.preventDefault();
            collapseAndReset();
        }
    }

    function onDockKeyDown(event) {
        if (event.key !== "Escape") return;
        if (workspace) {
            if (dialog.panelOpen && !event.defaultPrevented) {
                event.preventDefault();
                collapsePlanOnly({ focusLauncher: true });
            }
            return;
        }
        if (dialog.mode === "collapsed") return;
        event.preventDefault();
        collapseAndReset();
    }

    // 指针捕获保证 Dock 快速移动时仍能收到 move/up；捕获失败的合成事件由元素自身
    // 继续接收移动事件，拖动开始后页面坐标仍会被夹紧到视口。
    function onLauncherPointerDown(event) {
        if (event.button !== 0
            || !dialog.enabled
            || !canDragAiDock(dialog)) {
            return;
        }
        const rect = dock.getBoundingClientRect();
        dialog.drag = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            originX: rect.left,
            originY: rect.top,
            started: false
        };
        try {
            nodes.launcher.setPointerCapture?.(event.pointerId);
        } catch {
            // 合成事件或已结束的指针仍可通过页面坐标完成拖动。
        }
    }

    // 超过 6px 才把点击意图升级为拖动，避免轻触/键盘激活被误判；首次升级才记录自由
    // 位置并显示吸附目标，后续帧只更新几何，不重复持久化。
    function onLauncherPointerMove(event) {
        const drag = dialog.drag;
        if (!drag || drag.pointerId !== event.pointerId) return;
        const dx = event.clientX - drag.startX;
        const dy = event.clientY - drag.startY;
        if (!drag.started
            && Math.hypot(dx, dy) < AI_DRAG_THRESHOLD_PX) {
            return;
        }
        if (!drag.started) {
            if (!canDragAiDock(dialog)) {
                dialog.drag = null;
                return;
            }
            drag.started = true;
            dialog.dragging = true;
            setSnapTargetState(true, false);
            setFreePosition(drag.originX, drag.originY);
        }
        event.preventDefault();
        setFreePosition(drag.originX + dx, drag.originY + dy);
        setSnapTargetState(true, isNearDefaultSnap());
    }

    // 结束拖动时只持久化最终自由位置；接近默认锚点则走吸附动画并清除自由位置。点击
    // 抑制窗口跨越动画尾帧，防止 pointerup 紧接的 click 误打开输入区。
    function finishLauncherDrag(event) {
        const drag = dialog.drag;
        if (!drag || drag.pointerId !== event.pointerId) return;
        const shouldSnap = drag.started && isNearDefaultSnap();
        dialog.dragging = false;
        dialog.drag = null;
        dock.dataset.dragging = "false";
        if (nodes.launcher.hasPointerCapture?.(event.pointerId)) {
            try {
                nodes.launcher.releasePointerCapture(event.pointerId);
            } catch {
                // 指针捕获可能已由浏览器自动释放。
            }
        }
        if (!drag.started) {
            setSnapTargetState(false, false);
            return;
        }
        if (shouldSnap) {
            animateSnapToDefault();
            return;
        }
        if (dialog.position) {
            setFreePosition(
                dialog.position.x,
                dialog.position.y,
                { persist: true }
            );
        }
        dialog.suppressClickUntil = Date.now() + 250;
        setSnapTargetState(false, false);
    }

    // 键盘移动与鼠标拖动共享同一位置模型：Shift 提供细步长；只有向默认锚点靠近且
    // 进入吸附半径时才播放吸附，反向移动不会被“吸住”。
    function onLauncherKeyDown(event) {
        if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
            return;
        }
        if (!canDragAiDock(dialog)) {
            return;
        }
        event.preventDefault();
        const previousDistance = defaultSnapDistance();
        const rect = dock.getBoundingClientRect();
        const step = event.shiftKey ? 4 : 16;
        const offset = {
            ArrowLeft: [-step, 0],
            ArrowRight: [step, 0],
            ArrowUp: [0, -step],
            ArrowDown: [0, step]
        }[event.key];
        setFreePosition(rect.left + offset[0], rect.top + offset[1], { persist: true });
        const nextDistance = defaultSnapDistance();
        if (nextDistance <= AI_SNAP_DISTANCE_PX && nextDistance < previousDistance) {
            animateSnapToDefault();
        }
    }

    // 面板宽度只由一次松手或键盘操作落盘；拖动帧本身只更新几何，避免高频写 Storage。
    function storePanelWidth(width) {
        const normalized = normalizeAiPanelWidth(width);
        dialog.panelWidth = normalized;
        try {
            onAiPanelWidthChange(normalized);
        } catch {
            // 本地设置写入失败时保留本次会话宽度，不阻断面板交互。
        }
    }

    function onPanelResizePointerDown(event) {
        if (event.button !== 0
            || nodes.resizer.hidden
            || nodes.resizer.getAttribute("aria-hidden") === "true") {
            return;
        }
        const edge = nodes.plan.dataset.resizeEdge === "left" ? "left" : "right";
        const rect = nodes.plan.getBoundingClientRect();
        dialog.panelResize = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startWidth: rect.width || dialog.panelEffectiveWidth,
            edge,
            changed: false
        };
        dialog.resizing = true;
        dock.dataset.resizing = "true";
        event.preventDefault();
        try {
            nodes.resizer.setPointerCapture?.(event.pointerId);
        } catch {
            // 合成事件或已结束指针仍可通过页面坐标完成调宽。
        }
    }

    function onPanelResizePointerMove(event) {
        const resize = dialog.panelResize;
        if (!resize || resize.pointerId !== event.pointerId) {
            return;
        }
        const width = resolveAiPanelResizeWidth({
            startWidth: resize.startWidth,
            deltaX: event.clientX - resize.startX,
            edge: resize.edge,
            minimum: AI_PANEL_WIDTH_LIMITS.minimum,
            maximum: AI_PANEL_WIDTH_LIMITS.maximum,
            availableWidth: dialog.panelAvailableWidth
        });
        resize.changed = resize.changed || width !== dialog.panelEffectiveWidth;
        dialog.panelWidth = width;
        updateExpandedGeometry();
        event.preventDefault();
    }

    function finishPanelResize(event) {
        const resize = dialog.panelResize;
        if (!resize || resize.pointerId !== event.pointerId) {
            return;
        }
        dialog.panelResize = null;
        dialog.resizing = false;
        dock.dataset.resizing = "false";
        if (nodes.resizer.hasPointerCapture?.(event.pointerId)) {
            try {
                nodes.resizer.releasePointerCapture(event.pointerId);
            } catch {
                // 指针捕获可能已由浏览器自动释放。
            }
        }
        if (resize.changed) {
            storePanelWidth(dialog.panelEffectiveWidth);
        }
        updateExpandedGeometry();
    }

    function onPanelResizerKeyDown(event) {
        if (nodes.resizer.hidden
            || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
            return;
        }
        event.preventDefault();
        const minimum = Number(nodes.resizer.getAttribute("aria-valuemin"))
            || AI_PANEL_WIDTH_LIMITS.minimum;
        const maximum = Number(nodes.resizer.getAttribute("aria-valuemax"))
            || AI_PANEL_WIDTH_LIMITS.maximum;
        if (event.key === "Home" || event.key === "End") {
            dialog.panelWidth = event.key === "Home" ? minimum : maximum;
        } else {
            const step = event.shiftKey
                ? AI_PANEL_RESIZE_FINE_STEP_PX
                : AI_PANEL_RESIZE_STEP_PX;
            dialog.panelWidth = resolveAiPanelResizeWidth({
                startWidth: dialog.panelEffectiveWidth,
                deltaX: event.key === "ArrowRight" ? step : -step,
                edge: "right",
                minimum,
                maximum,
                availableWidth: dialog.panelAvailableWidth
            });
        }
        updateExpandedGeometry();
        storePanelWidth(dialog.panelEffectiveWidth);
    }

    function resetPanelWidth(event) {
        event?.preventDefault();
        dialog.panelWidth = AI_PANEL_WIDTH_LIMITS.default;
        updateExpandedGeometry();
        storePanelWidth(AI_PANEL_WIDTH_LIMITS.default);
    }

    // 点 Dock 外只收起界面，不清草稿、不取消请求，也不抢走页面焦点。
    function onDocumentPointerDown(event) {
        if (event.button !== 0 || dock.contains(event.target)) {
            return;
        }
        if (workspace) return;
        if (dialog.composerOpen) {
            dialog.popoverOpen = false;
            setState({ composerOpen: false, panelOpen: false });
        } else {
            collapsePlanOnly();
        }
    }

    // 自由位置在视口变化后重新夹紧并持久化；默认锚点由 CSS 和布局函数重算。
    // 吸附动画期间暂停 resize 写入，避免两个几何源同时修改 CSS 变量。
    function onWindowResize() {
        cancelWorkspaceFlight();
        if (workspace) {
            updateExpandedGeometry();
            return;
        }
        if (dialog.snapAnimating) {
            return;
        }
        if (!dialog.position) {
            updateExpandedGeometry();
            return;
        }
        const position = dialog.position;
        setFreePosition(position.x, position.y, { ...position, persist: true });
    }

    const attachments = mountAiChatAttachments(dock, {
        launcher: nodes.launcher,
        composer: nodes.composer,
        read: previewChatAttachment,
        loadDestination: loadChatAttachmentDestination,
        state: () => ({
            canAttach: dialog.enabled && dialog.chatEnabled,
            chatMode: dialog.conversationMode === "chat"
                && !dialog.chatTaskAwaitingReply && !dialog.chatTaskDraft,
            opened: dialog.composerOpen,
            busy: dialog.busy || memoryPending
        }),
        openComposer: () => openComposer({ focusInput: false }),
        changed: updateSurfaces,
        notice: (message) => onNotice(message, { error: true })
    });

    // Dock 内监听器绑定到外壳长期持有的节点；跨 document/window 的监听器在 destroy
    // 中显式移除，避免重复挂载产生多份拖拽、关闭面板和 resize 行为。
    nodes.launcher.addEventListener("click", onLauncherClick);
    nodes.launcher.addEventListener("pointerdown", onLauncherPointerDown);
    // The active pointer ID scopes these handlers even when capture is unavailable.
    document.addEventListener("pointermove", onLauncherPointerMove, true);
    document.addEventListener("pointerup", finishLauncherDrag, true);
    document.addEventListener("pointercancel", finishLauncherDrag, true);
    nodes.launcher.addEventListener("keydown", onLauncherKeyDown);
    nodes.launcher.addEventListener("pointerenter", showProgressPopover);
    nodes.launcher.addEventListener("pointerleave", hideProgressPopover);
    nodes.launcher.addEventListener("focus", showProgressPopover);
    nodes.launcher.addEventListener("blur", hideProgressPopover);
    nodes.composer.addEventListener("pointerenter", showProgressPopover);
    nodes.composer.addEventListener("pointerleave", hideProgressPopover);
    nodes.composer.addEventListener("focusin", showProgressPopover);
    nodes.composer.addEventListener("focusout", hideProgressPopover);
    nodes.progress.addEventListener("pointerenter", () => {
        clearLater(dialog.popoverTimer);
        dialog.popoverTimer = null;
    });
    nodes.progress.addEventListener("pointerleave", hideProgressPopover);
    nodes.progress.addEventListener("focusin", () => {
        clearLater(dialog.popoverTimer);
        dialog.popoverTimer = null;
    });
    nodes.progress.addEventListener("focusout", hideProgressPopover);
    workspaceComposerEntry?.addEventListener("click", () => {
        const input = dialog.settings.configured ? nodes.composerInput : nodes.inlineKey;
        input.focus({ preventScroll: true });
    });
    nodes.composerForm.addEventListener("submit", onComposerSubmit);
    nodes.composerInput.addEventListener("keydown", onComposerKeyDown);
    nodes.composerInput.addEventListener("input", updateChatTaskControls);
    nodes.chatTaskSubmit.addEventListener("click", () => void submitGoal(undefined, { asTask: true }));
    nodes.cancelTask.addEventListener("click", cancelTask);
    workspaceResult?.addEventListener("click", () => {
        setState({ panelOpen: true, focus: nodes.planClose });
    });
    nodes.planClose.addEventListener("click", onPlanCloseClick);
    nodes.plan.addEventListener("pointerenter", () => {
        clearLater(dialog.collapseTimer);
        dialog.collapseTimer = null;
    });
    nodes.plan.addEventListener("pointerleave", () => {
        if (dialog.mode === "running" && !dialog.resizing) {
            scheduleRunningCollapse();
        }
    });
    nodes.plan.addEventListener("focusin", () => {
        clearLater(dialog.collapseTimer);
        dialog.collapseTimer = null;
    });
    nodes.plan.addEventListener("focusout", () => {
        if (dialog.mode === "running" && !dialog.resizing) {
            scheduleRunningCollapse();
        }
    });
    nodes.resizer.addEventListener("pointerdown", onPanelResizePointerDown);
    nodes.resizer.addEventListener("pointermove", onPanelResizePointerMove);
    nodes.resizer.addEventListener("pointerup", finishPanelResize);
    nodes.resizer.addEventListener("pointercancel", finishPanelResize);
    nodes.resizer.addEventListener("keydown", onPanelResizerKeyDown);
    nodes.resizer.addEventListener("dblclick", resetPanelWidth);
    nodes.run.addEventListener("click", () => void confirmPlan());
    nodes.taskMode?.addEventListener("click", () => {
        if (dialog.conversationMode !== "task") switchConversationMode("task");
    });
    nodes.chatMode?.addEventListener("click", () => {
        if (dialog.conversationMode !== "chat") switchConversationMode("chat");
    });
    nodes.newChat?.addEventListener("click", () => void startNewChat());
    morphHit.addEventListener("click", () => {
        if (dialog.morphing && dialog.composerOpen) collapseAndReset();
    });
    document.addEventListener("keydown", onMorphKeyDown);
    dock.addEventListener("keydown", onDockKeyDown);
    document.addEventListener("pointerdown", onDocumentPointerDown);
    window.addEventListener("resize", onWindowResize);

    // 页面隐藏时先取消动画并清空可取消任务，再移除调用轨迹高亮。状态与代次无需修改：
    // pagehide 后不会再有当前文档可见更新，destroy 会额外递增运行代次。
    const stop = () => {
        cancelWorkspaceFlight();
        attachments.clear();
        dialog.morphAnimation?.cancel();
        dialog.iconAnimation?.cancel();
        dialog.contentAnimation?.cancel();
        dialog.snapAnimation?.cancel();
        dialog.morphing = false;
        dialog.snapAnimating = false;
        dialog.morphAnimation = null;
        dialog.iconAnimation = null;
        dialog.contentAnimation = null;
        dialog.snapAnimation = null;
        dialog.panelResize = null;
        dialog.resizing = false;
        clearAllTimers();
        clearInvocationLayer();
    };
    window.addEventListener("pagehide", stop, { once: true });
    restoreStoredPosition();
    setState({
        mode: "collapsed",
        composerOpen: false,
        panelOpen: false
    });
    void showMemoryGreeting({ startup: true });

    return {
        setWorkspace,
        leaveWorkspaceTheme,
        cancelWorkspaceFlight,
        setEnabled,
        reset,
        handleInvocationEvent,
        setChatEnabled(enabled) {
            dialog.chatEnabled = enabled === true;
            if (!dialog.chatEnabled) {
                attachments.clear();
                memoryContexts.delete("chat");
                memoryContexts.delete("chat-task");
            }
            if (!dialog.chatEnabled && dialog.conversationMode === "chat") {
                const chatId = dialog.chatConversationId;
                dialog.chatConversationId = "";
                dialog.chatTaskConversationId = "";
                dialog.chatTurns = [];
                dialog.chatError = "";
                dialog.chatTaskAwaitingReply = false;
                dialog.chatTaskDraft = false;
                dialog.executionReceipt = null;
                const wasOpen = dialog.composerOpen;
                clearPlan();
                dialog.conversationMode = "task";
                if (wasOpen) switchConversationMode("task");
                else setState({ mode: "collapsed", composerOpen: false, panelOpen: false });
                if (chatId) void resetChat(chatId).catch(() => {});
            }
            updateSurfaces();
        },
        setAiSettings(settings) {
            dialog.settings = normalizeSettings(settings);
            if (!dialog.settings.configured) {
                clearPlan();
                memoryContexts.clear();
                dialog.conversationId = "";
                dialog.chatConversationId = "";
                dialog.chatTaskConversationId = "";
                dialog.chatTaskAwaitingReply = false;
                dialog.chatTaskDraft = false;
                dialog.chatTurns = [];
                dialog.chatError = "";
                dialog.executionReceipt = null;
            }
            // 宿主清除临时凭据后，已展开的 Dock 立即回到输入 Key 的状态；折叠态不主动
            // 弹出面板，避免后台设置变化突然抢占焦点。
            if (!dialog.settings.configured && dialog.mode !== "collapsed") {
                setState({
                    mode: "unconfigured",
                    composerOpen: true,
                    panelOpen: false
                });
                return;
            }
            updateSurfaces();
        },
        setPanelWidth(width) {
            if (dialog.resizing) {
                return;
            }
            dialog.panelWidth = normalizeAiPanelWidth(width);
            updateExpandedGeometry();
        },
        setIcon(name) {
            dialog.aiIcon = normalizeAiIcon(name);
            renderAiIcon();
        },
        setIconAssets(assets) {
            dialog.aiIconAssets = assets && typeof assets === "object" && !Array.isArray(assets)
                ? { ...assets }
                : {};
            renderAiIcon();
        },
        openWithText(text = "") {
            if (!dialog.enabled || dialog.busy) return;
            const fromChat = dialog.conversationMode === "chat";
            if (fromChat) {
                clearPlan();
                memoryContexts.delete("chat-task");
                dialog.chatTaskConversationId = "";
                dialog.mode = "chatting";
            }
            dialog.chatTaskAwaitingReply = false;
            dialog.chatTaskDraft = fromChat;
            dialog.executionReceipt = null;
            openComposer();
            nodes.composerInput.value = String(text ?? "");
            updateChatTaskControls();
            nodes.composerInput.setSelectionRange(
                nodes.composerInput.value.length,
                nodes.composerInput.value.length
            );
        },
        destroy() {
            // 先让在途计划确认结果失效，再停止动画/定时器并解除 document/window 事件。
            dialog.runGeneration += 1;
            stop();
            attachments.destroy();
            workspaceComposerResize?.disconnect();
            workspace?.slot.style.removeProperty("--chronicle-composer-lift");
            workspace?.slot.parentElement?.style.removeProperty("--chronicle-backdrop-size");
            document.removeEventListener("keydown", onMorphKeyDown);
            window.removeEventListener("pagehide", stop);
            window.removeEventListener("resize", onWindowResize);
            document.removeEventListener("pointerdown", onDocumentPointerDown);
            document.removeEventListener("pointermove", onLauncherPointerMove, true);
            document.removeEventListener("pointerup", finishLauncherDrag, true);
            document.removeEventListener("pointercancel", finishLauncherDrag, true);
        }
    };
}
