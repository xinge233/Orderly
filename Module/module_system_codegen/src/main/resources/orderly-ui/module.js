/**
 * 模块与动效生成器系统视图。
 *
 * 界面只调用宿主生成接口，不在模块内持有文件权限或模型密钥。
 * 候选构建、镜像预览、版本应用和步骤连带回滚均由宿主服务担保。
 */

function text(value, fallback = "") {
    return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function listOf(value) {
    return Array.isArray(value) ? value : [];
}

const MODULE_MIRROR_CHANNEL = "orderly-module-mirror";
const MOTION_PREVIEW_CHANNEL = "orderly-motion-preview";
const GENERATION_RESUME_KEY = "orderly.codegen.generation";
const MODULE_PROMPT_LIMIT = 8000;
const CANDIDATE_SELECTION_KEY = "orderly.codegen.candidate-selection";
const candidateBuilding = new Set(["PENDING", "QUEUED", "BUILDING"]);
let latestGeneration = null;
const registeredModels = new Map();
const MODEL_SOURCE_KEY = "orderly.codegen.model-source";

export function moduleTokenRate(task) {
    const usage = task?.modelUsage;
    const finished = task?.modelFinished || task?.finishedAt || task?.stage === "VALIDATING";
    if (Number.isSafeInteger(usage?.completionTokens) && usage.durationMs > 0 && (!finished || !usage.live)) {
        const rate = (usage.completionTokens * 1000 / usage.durationMs)
            .toLocaleString(undefined, { maximumFractionDigits: 1 });
        const label = usage.live ? "输出速率" : "平均输出速率";
        return `${label} · ${usage.estimated ? "约 " : ""}${rate} token/s`;
    }
    return finished ? "Token 速率 · 服务未提供" : "Token 速率 · 等待用量";
}

export function moduleModelLabel(source, model, configured) {
    if (!configured || !model) return "模型未选择";
    return (source === "module" ? "模组:" : "全局:") + model;
}

function rememberedModelSource() {
    try {
        return globalThis.sessionStorage.getItem(MODEL_SOURCE_KEY) === "module" ? "module" : "global";
    } catch {
        return "global";
    }
}

function modelSettingsPath(source) {
    return source === "module" ? "/api/codegen/model/settings" : "/api/ai/settings";
}

function modelCatalogPath(source) {
    return source === "module" ? "/api/codegen/model/models" : "/api/ai/models";
}
const effortLabels = new Map([["", "服务默认"], ["low", "低"], ["medium", "中"], ["high", "高"], ["max", "最高"]]);
const modelIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;

const PLAN_STATUS_KEY = "orderly.codegen.showPlanStatus";

export function isStartBuildCommand(value) {
    return typeof value === "string" && /^开始构建[。！!]?$/.test(value.trim());
}

export function currentCodegenPlan(book, targetModuleId, sourceSessionId) {
    return listOf(book?.versions).find((version) => version.id === book.activePlanId
        && (version.targetModuleId || "") === targetModuleId
        && (version.sourceSessionId || "") === sourceSessionId) ?? null;
}

export function planRevisionBody(instruction) {
    return { instruction: text(instruction) };
}

export function planClearBody(plan, draft, attachments) {
    return {
        planTaskId: plan?.id || "",
        draft,
        attachments: attachments.map(({ name, content }) => ({ name, content }))
    };
}

export function canStartPlannedBuild(task) {
    return Boolean(task?.finishedAt && task.planTaskId
        && (task.planning || task.error || task.noCandidate || task.cancelled || task.session?.buildStatus === "FAILED"));
}

export function shouldAutoBuildModulePlan(task, version, state) {
    return Boolean(task?.buildAfterPlan === true && task.planning && task.mode === "module"
        && state?.mode === "module" && state.generation === task && !state.planOperation
        && !task.stopping && !task.cancelled && !task.error && !task.noCandidate && !task.question
        && task.planTaskId && version?.id === task.planTaskId
        && task.moduleTarget === state.moduleTarget
        && (task.sourceSessionId ?? "") === state.sourceSessionId
        && listOf(version.plan).length && !listOf(version.reviews).some((review) => review.rejected)
        && (state.modulePrompt === "" || state.modulePrompt === task.submittedDraft
            || (task.submittedDraft == null && state.modulePrompt === task.prompt)));
}

export function moduleStageCards(events, planning) {
    const labels = {
        PREPARING: "准备生成上下文",
        WAITING_FOR_MODEL: "等待模型输出",
        MODEL_OUTPUT: planning ? "生成模块计划" : "生成候选提案",
        VALIDATING: planning ? "校验模块计划" : "校验模型提案"
    };
    const terminal = {
        PLANNED: "passed", GENERATED: "passed", FAILED: "failed",
        NO_CANDIDATE: "unconfirmed", CANCELLED: "stopped"
    };
    const cards = [];
    for (const { sequence, stage, status, at } of listOf(events)) {
        if (status !== "RUNNING") {
            if (cards.length && terminal[status]) cards.at(-1).status = terminal[status];
            continue;
        }
        if (!labels[stage] || cards.at(-1)?.stage === stage) continue;
        if (cards.length) cards.at(-1).status = "passed";
        cards.push({ key: sequence, stage, label: labels[stage], at, status: "active" });
    }
    return cards;
}

// Plan items stream before the final validation result. Publishing that result
// only once the plan is final keeps late plan items ahead of it, without inserting rows.
export function modulePlanReportCards(events, steps, finished) {
    const stages = moduleStageCards(events, true);
    return [
        ...stages.filter(({ stage }) => stage !== "VALIDATING").map((stage) => ({ stage })),
        ...listOf(steps).map((step, index) => ({ step, index })),
        ...(finished ? stages.filter(({ stage }) => stage === "VALIDATING").map((stage) => ({ stage })) : [])
    ];
}

export function modulePromptBadge(configured, task, session) {
    if (task?.question && !task.dismissedQuestion) return { label: "等待回答", ready: false };
    if (task?.stopping || task?.cancelAccepted && !task.finishedAt || session?.buildCancelling) {
        return { label: "取消中…", ready: false };
    }
    if (task?.cancelled || session?.buildStatus === "CANCELLED") return { label: "已取消", ready: false };
    if ((task && !task.finishedAt) || candidateBuilding.has(session?.buildStatus)) {
        return { label: "正在生成", ready: false };
    }
    return {
        label: configured ? session?.buildStatus ?? "等待生成" : "待接入",
        ready: configured && session?.buildStatus === "READY"
    };
}

export function moduleBuildCard(task, session) {
    const states = { BUILDING: "active", READY: "passed", FAILED: "failed" };
    const status = states[session?.buildStatus];
    if (!status) return null;
    const started = listOf(task?.buildEvents).find((event) => event.status === "BUILDING");
    return { at: started?.at || session.updatedAt, status };
}

function planStatusEnabled() {
    try {
        return globalThis.localStorage.getItem(PLAN_STATUS_KEY) !== "false";
    } catch {
        return true;
    }
}

function resumeGeneration() {
    try {
        const task = JSON.parse(globalThis.sessionStorage.getItem(GENERATION_RESUME_KEY));
        if (task?.taskId && ["module", "motion"].includes(task.mode) && Number.isFinite(task.startedAt)) {
            return { ...task, stage: "PREPARING" };
        }
    } catch {
        // 普通页签切换仍可从内存恢复。
    }
    return null;
}

function saveGenerationResume(task) {
    try {
        if (task.finishedAt && (!task.question || task.dismissedQuestion) && moduleRepairStatus(task.session) === "NONE") {
            if (resumeGeneration()?.taskId === task.taskId) {
                globalThis.sessionStorage.removeItem(GENERATION_RESUME_KEY);
            }
        } else {
            const { taskId, mode, startedAt, moduleTarget, sourceSessionId, motionTarget, themeId, planTaskId, planning } = task;
            globalThis.sessionStorage.setItem(GENERATION_RESUME_KEY, JSON.stringify({
                taskId, mode, startedAt, moduleTarget, sourceSessionId, motionTarget, themeId, planTaskId, planning,
                ...(task.buildAfterPlan === true ? { buildAfterPlan: true } : {}),
                ...(task.previewNotesSnapshot ? { previewNotesSnapshot: task.previewNotesSnapshot } : {}),
                sessionId: task.sessionId
            }));
        }
    } catch {
        // 普通页签切换仍可从内存恢复。
    }
}

function forgetGenerationResume(task) {
    try {
        if (task?.taskId && resumeGeneration()?.taskId === task.taskId) {
            globalThis.sessionStorage.removeItem(GENERATION_RESUME_KEY);
        }
    } catch { /* Storage is optional. */ }
}

export function moduleRepairStatus(session) {
    return session?.mode === "module" && session.buildStatus === "FAILED"
        && ["PAUSED", "EXPIRED"].includes(session.repairState) ? session.repairState : "NONE";
}

export function previewNotePosition(outer, inner, region, width, height) {
    const gap = 10;
    const left = inner.left - outer.left + region.x * inner.width;
    const top = inner.top - outer.top + region.y * inner.height;
    const below = top + region.height * inner.height + gap;
    const clamp = (value, extent, child) => Math.max(gap, Math.min(value, extent - child - gap));
    return {
        left: clamp(left + gap, outer.width, width),
        top: clamp(below + height <= outer.height - gap ? below : top - height - gap, outer.height, height)
    };
}

export function isConcreteModuleRequest(value) {
    const plain = text(value).normalize("NFKC").replace(/[\p{P}\s]+$/u, "").toLowerCase();
    return Boolean(plain) && !/^\p{Nd}+$/u.test(plain)
        && !["嗯", "哦", "好", "好的", "可以", "ok", "测试", "test", "你好", "hello", "hi",
            "优化一下", "修改一下", "改一下"].includes(plain);
}

export function moduleCancelIdentity(task) {
    if (!task || task.finishedAt || task.submitting) return "";
    return task.sessionId ? (candidateBuilding.has(task.session?.buildStatus) && task.session?.buildId
        ? task.sessionId + ":" + task.session.buildId : "") : task.taskId;
}

export function moduleCancelDecision(task, key, now = Date.now()) {
    if (!key || key !== moduleCancelIdentity(task) || task.stopping || task.cancelAccepted) return "ignore";
    return task.cancelConfirm?.key === key && now < task.cancelConfirm.expires ? "cancel" : "confirm";
}

export function isModuleSubmitKey(event) {
    return event.key === "Enter" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey
        && !event.isComposing && event.keyCode !== 229;
}

export function previewAnnotationBasis(kind, viewport) {
    if (kind !== "installed" && kind !== "candidate") {
        return "坐标基准：当前示意预览画布，仅表示大致区域，不是模块页面或元素的可执行坐标。";
    }
    const size = Number.isInteger(viewport?.width) && viewport.width > 0
        && Number.isInteger(viewport?.height) && viewport.height > 0
        ? "，提交时可视区为 " + viewport.width + " × " + viewport.height + " CSS px" : "";
    return "坐标基准：" + (kind === "installed" ? "当前运行版本" : "当前候选版本")
        + "的模块预览 iframe 可视区（" + "左上角为原点，x 向右、y 向下"
        + size + "）。x 按可视区宽度计，y 按可视区高度计；矩形给出左上和右下两点。"
        + "百分比不是内部卡片、面板或滚动文档的百分比，不可原样套到这些容器。";
}

export function updatePreviewNoteRegion(notes, id, region) {
    return validPreviewNoteRegion(region) && region.width > 0 && region.height > 0
        ? notes.map((note) => note.id === id ? { ...note, region } : note)
        : notes;
}

function validPreviewNoteRegion(region) {
    return ["x", "y", "width", "height"].every((field) =>
        Number.isFinite(region?.[field]) && region[field] >= 0 && region[field] <= 1)
        && region.x + region.width <= 1.000001 && region.y + region.height <= 1.000001;
}

export function preparePreviewAnnotationRequest(draft, notes, basis, replacing = false) {
    const instruction = !replacing ? draft.trim() : [draft.trim(), notes.length
        ? "以以下完整的界面批注替换上一版的界面批注；不再保留已删除的批注要求。"
        : "上一版的界面批注已全部移除；不再按那些批注要求改动。"].filter(Boolean).join("\n\n");
    if (notes.length) return mergePreviewAnnotationDraft(instruction, notes, basis);
    const excess = Math.max(0, instruction.length - MODULE_PROMPT_LIMIT);
    return { draft: excess ? draft : instruction, excess };
}

export function mergePreviewAnnotationDraft(draft, notes, basis = {}) {
    const original = draft.trimEnd();
    const content = "界面批注：\n" + previewAnnotationBasis(basis.kind, basis.viewport)
        + "\n" + previewAnnotationText(notes);
    const next = original ? original + "\n\n" + content : content;
    const excess = Math.max(0, next.length - MODULE_PROMPT_LIMIT);
    return { draft: excess ? draft : next, excess };
}

function readCandidateSelection() {
    try {
        return JSON.parse(globalThis.sessionStorage.getItem(CANDIDATE_SELECTION_KEY));
    } catch {
        return null;
    }
}

function rememberCandidateSelection(session) {
    try {
        if (session) {
            globalThis.sessionStorage.setItem(CANDIDATE_SELECTION_KEY, JSON.stringify({
                sessionId: session.sessionId, moduleTarget: session.moduleId
            }));
        } else {
            globalThis.sessionStorage.removeItem(CANDIDATE_SELECTION_KEY);
        }
    } catch {
        // 页面仍可通过宿主的生成历史选择候选。
    }
}

function moduleIsBusiness(module) {
    return module?.source !== "system" && !module?.system;
}

export function normalizeCodegenModules(modules) {
    return listOf(modules)
        .filter(moduleIsBusiness)
        .map((module) => ({
            moduleId: text(module.moduleId),
            title: text(module.title, text(module.moduleId, "未命名模块")),
            description: text(module.description),
            enabled: module.enabled !== false,
            order: Number.isFinite(Number(module.order)) ? Number(module.order) : 0,
            actions: listOf(module.actions),
            queries: listOf(module.queries),
            plannerRules: listOf(module.plannerRules)
        }))
        .filter((module) => module.moduleId)
        .sort((left, right) =>
            Number(left.order ?? 0) - Number(right.order ?? 0)
            || left.moduleId.localeCompare(right.moduleId));
}

export function interfaceRows(module) {
    return [
        ...listOf(module?.actions).map((item) => ({
            kind: "Action",
            id: text(item.id),
            title: text(item.title, text(item.id)),
            risk: text(item.risk, "UNKNOWN"),
            description: text(item.description),
            detail: `${listOf(item.parameters).length} 参数`
        })),
        ...listOf(module?.queries).map((item) => ({
            kind: "Query",
            id: text(item.id),
            title: text(item.title, text(item.id)),
            risk: "READ_ONLY",
            description: text(item.description),
            detail: `${listOf(item.parameters).length} 参数`
        })),
        ...listOf(module?.plannerRules).map((item) => ({
            kind: "Plan",
            id: text(item.id),
            title: text(item.title, text(item.id)),
            risk: "LOCAL",
            detail: text(item.pattern, "本地规则")
        }))
    ].filter((item) => item.id);
}

export function normalizeCodegenSession(input) {
    if (!input || typeof input !== "object") return null;
    return {
        sessionId: text(input.sessionId),
        mode: text(input.mode),
        motionTarget: text(input.motionTarget),
        themeId: text(input.themeId),
        moduleId: text(input.moduleId),
        summary: text(input.summary),
        status: text(input.status, "GENERATED"),
        candidateNumber: Number.isSafeInteger(input.candidateNumber) && input.candidateNumber > 0
            ? input.candidateNumber : null,
        repairState: text(input.repairState, "NONE"),
        buildStatus: text(input.buildStatus, "PENDING"),
        buildId: text(input.buildId),
        buildCancelling: input.buildCancelling === true,
        buildMessage: text(input.buildMessage),
        previewStatus: text(input.previewStatus, "STOPPED"),
        previewUrl: text(input.previewUrl),
        applyVersionId: text(input.applyVersionId),
        steps: listOf(input.steps).map((step) => ({
            stepId: text(step?.stepId),
            index: Number(step?.index) || 0,
            title: text(step?.title),
            path: text(step?.path),
            status: text(step?.status, "GENERATED"),
            existedBefore: step?.existedBefore === true,
            bytes: Number(step?.bytes) || 0
        })).filter((step) => step.stepId && step.path),
        interfaces: input.interfaces && typeof input.interfaces === "object"
            ? input.interfaces
            : {},
        versions: listOf(input.versions).map((version) => ({
            versionId: text(version?.versionId),
            targetKey: text(version?.targetKey),
            moduleId: text(version?.moduleId),
            mode: text(version?.mode),
            status: text(version?.status),
            sessionId: text(version?.sessionId),
            createdAt: text(version?.createdAt),
            relativePath: text(version?.relativePath)
        })).filter((version) => version.versionId),
        createdAt: text(input.createdAt),
        updatedAt: text(input.updatedAt)
    };
}

const GENERATION_STAGES = [
    ["PREPARING", "准备生成上下文"],
    ["WAITING_FOR_MODEL", "等待模型开始输出"],
    ["VALIDATING", "校验提案并创建候选"],
    ["BUILDING", "构建候选"]
];

function rollbackProgress(session) {
    if (session?.status === "ROLLED_BACK" || session?.buildStatus === "ROLLED_BACK") {
        return { stage: "候选已回滚", message: "所有步骤已回滚。", active: false, steps: [] };
    }
    if (session?.status === "PARTIALLY_ROLLED_BACK") {
        return { stage: "已部分回滚", message: session.buildMessage, active: false, steps: [] };
    }
    if (!session?.steps?.some(({ status }) => status === "ROLLED_BACK")) return null;

    const stages = {
        STALE: "已部分回滚",
        PENDING: "回滚后等待重建",
        QUEUED: "回滚后等待重建",
        BUILDING: "正在重建剩余候选",
        READY: "重建后候选就绪",
        FAILED: "回滚后重建失败"
    };
    return {
        stage: stages[session.buildStatus] || "已部分回滚",
        message: session.buildMessage,
        active: candidateBuilding.has(session.buildStatus),
        steps: []
    };
}

export function generationProgress(task, session) {
    const rollback = rollbackProgress(session);
    if (rollback) return rollback;
    const build = session?.buildStatus;
    const producing = task?.stage === "MODEL_OUTPUT" && !session;
    const current = Math.max(0, GENERATION_STAGES.findIndex(([stage]) =>
        stage === (session ? "BUILDING" : producing ? "WAITING_FOR_MODEL" : task?.stage)));
    const asking = Boolean(task?.question && !task.dismissedQuestion);
    const cancelled = build === "CANCELLED" || Boolean(task?.cancelled && task.mode === "module");
    const stopped = Boolean(cancelled || task?.cancelled || task?.noCandidate || task?.question);
    const failed = build === "FAILED" || Boolean(task?.error);
    const ready = build === "READY";
    const stage = asking ? "等待回答" : task?.question ? "追问已取消"
        : task?.noCandidate ? "未生成候选" : cancelled ? "已取消" : stopped ? "已停止" : build === "FAILED" ? "候选构建失败" : failed ? "生成失败" : ready ? "候选就绪"
        : build === "QUEUED" || build === "PENDING" ? "排队构建"
        : build === "BUILDING" ? "正在构建"
        : producing ? "模型正在生成" : GENERATION_STAGES[current][1];
    return {
        stage,
        message: task?.reconnecting ? "连接暂时中断，正在重连"
            : task?.message || task?.error || session?.buildMessage || "",
        active: !failed && !ready && !stopped && Boolean(task || session),
        steps: GENERATION_STAGES.map(([, label], index) => [
            producing && index === current ? "模型正在生成" : label,
            index < current || ready ? "done" : index > current ? "pending"
                : stopped ? "stopped" : failed ? "failed" : "active"
        ])
    };
}

export function generationElapsed(task, session, now = Date.now()) {
    const rollback = rollbackProgress(session);
    const rebuilding = rollback?.active && session.buildStatus === "BUILDING";
    const start = rollback ? (rebuilding ? Date.parse(session.updatedAt) : NaN) : task?.startedAt;
    if (!Number.isFinite(start)) return "";
    const end = rebuilding ? now : (task?.finishedAt || now);
    const seconds = Math.max(0, Math.floor((end - start) / 1000));
    const minutes = Math.floor(seconds / 60);
    const label = rebuilding ? "重建已用时" : "已用时";
    return label + " " + (minutes ? minutes + " 分 " : "") + (seconds % 60) + " 秒";
}

export function codegenVersionTargetKey({
    motionTarget = "",
    themeId = ""
} = {}) {
    return text(motionTarget) === "framework"
        ? `theme:${text(themeId)}`
        : `module:${text(motionTarget)}`;
}

export function normalizeCodegenVersions(input, { targetKey = "" } = {}) {
    const normalizedTargetKey = text(targetKey);
    return listOf(input)
        .map((version) => ({
            versionId: text(version?.versionId),
            targetKey: text(version?.targetKey),
            moduleId: text(version?.moduleId),
            mode: text(version?.mode),
            status: text(version?.status, "UNKNOWN"),
            sessionId: text(version?.sessionId),
            createdAt: text(version?.createdAt),
            relativePath: text(version?.relativePath)
        }))
        .filter((version) => version.versionId)
        .filter((version) =>
            !normalizedTargetKey || version.targetKey === normalizedTargetKey)
        .sort((left, right) =>
            sessionTimestamp(right.createdAt) - sessionTimestamp(left.createdAt));
}

export function normalizeCodegenSessions(input) {
    return listOf(input)
        .map((session) => ({
            sessionId: text(session?.sessionId),
            mode: text(session?.mode),
            moduleId: text(session?.moduleId),
            status: text(session?.status, "GENERATED"),
            buildStatus: text(session?.buildStatus, "PENDING"),
            previewStatus: text(session?.previewStatus, "STOPPED"),
            stepCount: Number(session?.stepCount) || 0,
            candidateNumber: Number.isSafeInteger(session?.candidateNumber) && session.candidateNumber > 0
                ? session.candidateNumber : null,
            createdAt: text(session?.createdAt),
            updatedAt: text(session?.updatedAt)
        }))
        .filter((session) => session.sessionId)
        .sort((left, right) =>
            sessionTimestamp(right.updatedAt) - sessionTimestamp(left.updatedAt));
}

export function moduleCandidateVersions(input, moduleId) {
    if (!moduleId) return [];
    return normalizeCodegenSessions(input)
        .filter((session) => session.mode === "module" && session.moduleId === moduleId && session.candidateNumber)
        .map((session) => ({ ...session, number: session.candidateNumber, selectable: isReadyModuleCandidate(session) }))
        .sort((left, right) => right.number - left.number || left.sessionId.localeCompare(right.sessionId));
}

function isReadyModuleCandidate(session) {
    return session?.mode === "module" && Boolean(session.moduleId && session.sessionId)
        && session.status === "GENERATED" && session.buildStatus === "READY";
}

export function nextModuleCandidate(target, task, session) {
    if (target?.mode !== "module" || task?.mode !== "module" || task.planning || task.error || task.cancelled
            || target.moduleTarget !== (task.moduleTarget ?? "")
            || target.sourceSessionId !== (task.sourceSessionId ?? "")
            || task.sessionId !== session?.sessionId || !isReadyModuleCandidate(session)) return null;
    return { moduleTarget: session.moduleId, sourceSessionId: session.sessionId };
}

export function selectCodegenSession(input, {
    mode = "module",
    moduleId = "",
    allowFallback = true
} = {}) {
    const normalizedMode = text(mode);
    const normalizedModuleId = text(moduleId);
    const candidates = normalizeCodegenSessions(input)
        .filter((session) => session.mode === normalizedMode);
    if (!candidates.length) return null;
    if (normalizedMode === "motion" && !normalizedModuleId) {
        const frameworkSessions = candidates.filter((session) => !session.moduleId);
        if (frameworkSessions.length) return frameworkSessions[0];
    } else if (normalizedModuleId) {
        const exact = candidates.filter(
            (session) => session.moduleId === normalizedModuleId
        );
        if (exact.length) return exact[0];
    }
    if (!allowFallback) return null;
    return candidates[0];
}

export function modulePreviewAspectRatio(display) {
    const { width, height } = display ?? {};
    if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) return 16 / 9;
    const ratio = width / height;
    return Number.isFinite(ratio) && ratio > 0 ? ratio : 16 / 9;
}

export function modulePreviewDesktopFit(display, availableWidth, availableHeight) {
    const width = 1920;
    const height = Math.max(1, Math.round(width / modulePreviewAspectRatio(display)));
    return {
        width,
        height,
        scale: Math.min(availableWidth / width, availableHeight / height)
    };
}

export function matchesModuleMirrorMessage(entry, event) {
    return Boolean(entry?.frame && entry.url && event.source === entry.frame.contentWindow
        && event.origin === entry.url.origin && event.data?.channel === MODULE_MIRROR_CHANNEL
        && event.data.sessionId === entry.sessionId && event.data.moduleId === entry.moduleId);
}

export function codegenPreviewAction(input) {
    const session = input && typeof input === "object" ? input : null;
    if (!session?.sessionId) {
        return { kind: "unavailable", label: "生成后可预览", url: "" };
    }
    if (session.buildStatus !== "READY") {
        const rollback = rollbackProgress(session);
        return { kind: "unavailable", label: rollback?.stage || "等待构建完成", url: "" };
    }
    const url = text(session.previewUrl);
    if (session.previewStatus === "READY" && url) {
        return { kind: "open", label: "打开镜像预览", url };
    }
    return { kind: "start", label: "启动镜像预览", url: "" };
}

export function motionHookKey(entry) {
    return [
        text(entry?.scope),
        text(entry?.state),
        text(entry?.phase)
    ].join("|");
}

export function normalizeMotionScopes(input) {
    return listOf(input)
        .map((entry) => ({
            scope: text(entry?.scope),
            state: text(entry?.state),
            phase: text(entry?.phase)
        }))
        .filter((entry) => entry.scope)
        .filter((entry, index, entries) =>
            entries.findIndex((candidate) =>
                motionHookKey(candidate) === motionHookKey(entry)) === index)
        .slice(0, 8);
}

export function availableMotionScopes({
    motionTarget = "",
    candidateHooks = [],
    currentHooks = []
} = {}) {
    return normalizeMotionScopes([
        ...listOf(candidateHooks),
        ...(motionTarget === "framework" ? listOf(currentHooks) : [])
    ]);
}

export function resolveMotionHook(input, selectedKey = "") {
    const scopes = normalizeMotionScopes(input);
    return scopes.find((entry) => motionHookKey(entry) === selectedKey)
        ?? scopes[0]
        ?? null;
}

export function motionComposerMode({ configured = false, generating = false } = {}) {
    if (!configured) return "api";
    return generating ? "progress" : "prompt";
}

function motionPreviewLoopback(url) {
    return url.protocol === "http:"
        && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
}

export function motionPreviewSource({
    session = null,
    motionTarget = "",
    moduleIds = [],
    appOrigin = ""
} = {}) {
    const target = text(motionTarget, "framework");
    if (target !== "framework" && !listOf(moduleIds).includes(target)) {
        return { kind: "unavailable", label: "目标模块不可预览", url: "" };
    }

    const decorate = (base, kind) => {
        try {
            const url = new URL(base);
            if (!motionPreviewLoopback(url)) {
                return null;
            }
            url.searchParams.set("motionEditor", "1");
            url.searchParams.set("motionPreviewSession", text(session?.sessionId));
            if (target === "framework") {
                url.searchParams.delete("motionPreviewModule");
            } else {
                url.searchParams.set("motionPreviewModule", target);
            }
            return {
                kind,
                label: kind === "candidate" ? "候选真实界面" : "当前真实界面",
                url: url.toString()
            };
        } catch {
            return null;
        }
    };

    const candidateUrl = text(session?.previewUrl);
    if (session?.previewStatus === "READY" && candidateUrl) {
        const candidate = decorate(candidateUrl, "candidate");
        if (candidate) return candidate;
    }

    try {
        const current = decorate(new URL("/", text(appOrigin)).toString(), "current");
        if (current) return current;
    } catch {
        // 调用方会收到明确的不可预览状态，而不是伪造本地地址。
    }
    return { kind: "unavailable", label: "当前界面不可预览", url: "" };
}

export function motionPreviewTransform(
    rect = null,
    width = 0,
    height = 0,
    outputWidth = width,
    outputHeight = height
) {
    const viewportWidth = Number(width);
    const viewportHeight = Number(height);
    const targetWidth = Number(outputWidth);
    const targetHeight = Number(outputHeight);
    const x = Number(rect?.x);
    const y = Number(rect?.y);
    const nodeWidth = Number(rect?.width);
    const nodeHeight = Number(rect?.height);
    if (!(viewportWidth > 0)
            || !(viewportHeight > 0)
            || !(targetWidth > 0)
            || !(targetHeight > 0)
            || ![x, y, nodeWidth, nodeHeight].every(Number.isFinite)
            || nodeWidth <= 0
            || nodeHeight <= 0) {
        return { scale: 1, translateX: 0, translateY: 0 };
    }

    const scale = Math.min(
        3.2,
        0.82 * targetWidth / (nodeWidth * viewportWidth),
        0.82 * targetHeight / (nodeHeight * viewportHeight)
    );
    return {
        scale,
        translateX: targetWidth / 2 - (x + nodeWidth / 2) * viewportWidth * scale,
        translateY: targetHeight / 2 - (y + nodeHeight / 2) * viewportHeight * scale
    };
}

function sessionTimestamp(value) {
    const parsed = Date.parse(text(value));
    return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeThemes(themes) {
    return listOf(themes)
        .map((theme) => ({
            id: text(theme.id),
            label: text(theme.label, text(theme.id)),
            default: theme.default === true
        }))
        .filter((theme) => theme.id);
}

export function moduleProgressFlight(from, to) {
    const scale = .9;
    const width = to.width * scale;
    const height = to.height * scale;
    if (from.width < width + 12 || from.height < height + 8
            || to.left <= from.left || to.top >= from.top) return null;
    const x = from.right - width - 8;
    const y = from.top + Math.min(12, (from.height - height) / 2);
    const dx = to.left - x;
    const dy = to.top - y;
    const bend = Math.min(13, Math.hypot(dx, dy) * .035);
    return {
        scale,
        path: `path("M ${x} ${y} C ${x + dx * .30} ${y + dy * .30 - bend}, ${x + dx * .69} ${y + dy * .69 - bend}, ${to.left} ${to.top}")`,
        duration: 500,
        easing: "cubic-bezier(.52,.08,.28,1)"
    };
}

export function previewAnnotationRegion(bounds, from, to = from) {
    if (!(bounds.width > 0 && bounds.height > 0)
            || ![bounds.left, bounds.top, from.x, from.y, to.x, to.y].every(Number.isFinite)) return null;
    const clamp = (value) => Math.min(1, Math.max(0, value));
    const x1 = clamp((from.x - bounds.left) / bounds.width);
    const y1 = clamp((from.y - bounds.top) / bounds.height);
    const x2 = clamp((to.x - bounds.left) / bounds.width);
    const y2 = clamp((to.y - bounds.top) / bounds.height);
    if (Math.abs(from.x - to.x) < 5 || Math.abs(from.y - to.y) < 5) {
        return { x: x1, y: y1, width: 0, height: 0 };
    }
    return { x: Math.min(x1, x2), y: Math.min(y1, y2), width: Math.abs(x1 - x2), height: Math.abs(y1 - y2) };
}

export function previewAnnotationText(notes) {
    const percentage = (value) => Number((value * 100).toFixed(2)) + "%";
    return notes.map(({ region, comment }, index) => {
        const start = percentage(region.x) + ", " + percentage(region.y);
        const area = region.width && region.height
            ? " 至 " + percentage(region.x + region.width) + ", " + percentage(region.y + region.height) : "";
        return (index + 1) + ". [" + start + area + "] " + comment;
    }).join("\n");
}

export const codegenVisibleModes = Object.freeze([["module", "模块生成", "modules"]]);

export function canApplyModulePreview(session, target, current) {
    return Boolean(session?.mode === "module" && session.status === "GENERATED" && session.buildStatus === "READY"
        && !session.applyVersionId && session.previewStatus === "READY"
        && target?.kind === "candidate" && target.sessionId === session.sessionId && current?.key === target.key);
}

export default async function mount(root, context) {
    const make = context.element;
    const modules = normalizeCodegenModules(context.moduleCatalog);
    const themes = normalizeThemes(context.themeCatalog);
    const initialThemeId = context.themeId
        ?? themes.find((theme) => theme.default)?.id
        ?? themes[0]?.id
        ?? "";
    root.dataset.moduleCatalogSize = String(listOf(context.moduleCatalog).length);
    root.dataset.themeCatalogSize = String(listOf(context.themeCatalog).length);
    latestGeneration ??= resumeGeneration();
    const candidateSelection = readCandidateSelection();
    const running = latestGeneration && !latestGeneration.finishedAt;
    const rememberedModule = !running && candidateSelection?.moduleTarget
        ? candidateSelection : null;
    const state = {
        mode: latestGeneration?.mode ?? "module",
        moduleTarget: rememberedModule?.moduleTarget ?? latestGeneration?.moduleTarget ?? modules[0]?.moduleId ?? "",
        sourceSessionId: rememberedModule?.sessionId ?? latestGeneration?.sourceSessionId ?? "",
        motionTarget: latestGeneration?.motionTarget ?? "framework",
        themeId: latestGeneration?.themeId ?? initialThemeId,
        showPlanStatus: planStatusEnabled(),
        generationView: latestGeneration?.mode === "module" && (latestGeneration.planning === false
            || latestGeneration.planTaskId && !latestGeneration.planning) ? "build" : "plan",
        modulePrompt: running && latestGeneration.mode === "module" ? latestGeneration.submittedDraft ?? "" : "",
        motionPrompt: latestGeneration?.mode === "motion" ? latestGeneration.prompt ?? "" : "",
        status: "",
        session: null,
        moduleSessions: [],
        sessionLoading: false,
        sessionRequestId: 0,
        generation: latestGeneration,
        moduleSideView: "progress",
        planBook: null,
        planRead: 0,
        planReadError: "",
        planOperation: false,
        planClearOpen: false,
        planCommentEditors: new Set(),
        planCommentDrafts: new Map(),
        interfaceSearch: "",
        interfaceKind: "",
        busy: Boolean(latestGeneration && !latestGeneration.finishedAt),
        globalModelConfigured: false,
        codegenMaxOutputTokens: null,
        modelSource: rememberedModelSource(),
        modelSettings: null,
        selectedModel: "",
        reasoningEffort: "",
        modelCatalog: null,
        attachments: [],
        readingAttachments: false,
        moduleTargetExpanded: false,
        motionTargetExpanded: false,
        pendingGenerationKind: "",
        motionGenerating: Boolean(latestGeneration?.mode === "motion" && !latestGeneration.finishedAt),
        selectedMotionHook: "",
        motionPreviewFocus: "overview",
        motionAnnotationTool: "rect",
        motionAnnotations: [],
        motionAnnotationText: "",
        motionAnnotationSequence: 0,
        motionPreviewNodes: [],
        motionPreviewReady: false,
        selectedMotionNode: "",
        motionPreviewSourceKind: "",
        motionPreviewToken: "",
        motionPreviewRequestId: 0,
        motionPreviewOrigin: "",
        motionPreviewListenerBound: false,
        motionProgressExpanded: false,
        motionSideMode: "modify",
        motionVersions: [],
        motionVersionsLoading: false,
        motionVersionsError: "",
        motionRollbackVersionId: ""
    };

    const mirror = {
        requested: null, loading: null, current: null, failed: null
    };
    const mirrorResizeObserver = typeof globalThis.ResizeObserver === "function"
        ? new globalThis.ResizeObserver(syncModuleMirrorSize) : null;
    let mirrorViewport = null;
    let mirrorAnnotationUi = null;
    let previewNoteSource = "";
    let previewNotes = [];
    let previewMarking = false;
    let previewNoteEdit = null;
    let previewGesture = null;
    let previewNoteReselectId = null;
    const submittedPreviewNotes = new Map();

    function icon(name, size = 17) {
        const holder = make("span", "module-codegen-ui-icon");
        holder.innerHTML = context.icon(name, size);
        return holder;
    }

    function button(label, iconName, className = "module-codegen-ui-button") {
        const node = make("button", className);
        node.type = "button";
        if (iconName) node.append(icon(iconName));
        node.append(make("span", "", label));
        return node;
    }

    function previewLink(url, label, className = "module-codegen-ui-button is-small") {
        const node = make("a", `${className} module-codegen-ui-preview-link`);
        node.href = url;
        node.target = "_blank";
        node.rel = "noopener noreferrer";
        node.append(icon("route"), make("span", "", label));
        return node;
    }

    function selectedModule() {
        return modules.find((module) => module.moduleId === state.moduleTarget) ?? null;
    }

    function moduleTargetLabel() {
        const title = selectedModule()?.title || state.moduleTarget;
        if (!title) return "新建模块";
        return state.sourceSessionId ? "继续修改候选 · " + title : "修改已应用模块 · " + title;
    }

    function setStatus(message) {
        state.status = message;
        render();
    }

    async function request(path, { method = "GET", body, action, taskId, signal, previewOwner, keepalive, planning } = {}) {
        const response = await fetch(path, {
            method,
            cache: "no-store",
            headers: {
                Accept: "application/json",
                ...(body === undefined ? {} : { "Content-Type": "application/json" }),
                ...(action ? { "X-Orderly-Action": action } : {}),
                ...(planning ? { "X-Orderly-Plan": "true" } : {}),
                ...(taskId ? { "X-Orderly-Task-Id": taskId } : {}),
                ...(previewOwner ? { "X-Orderly-Preview-Owner": previewOwner } : {})
            },
            signal,
            keepalive,
            ...(body === undefined ? {} : { body: JSON.stringify(body) })
        });
        const bodyText = await response.text();
        let payload = null;
        if (bodyText) {
            try {
                payload = JSON.parse(bodyText);
            } catch {
                payload = bodyText;
            }
        }
        if (!response.ok) {
            const message = payload && typeof payload === "object"
                ? payload.message ?? payload.error
                : payload;
            const error = new Error(text(message, `请求失败（${response.status}）`));
            error.status = response.status;
            throw error;
        }
        return payload;
    }

    function notify(message, { error = false } = {}) {
        state.status = message;
        if (typeof context.toast === "function") {
            context.toast(message, { error });
        }
    }

    function updateModelSettings(settings) {
        if (state.modelSettings?.baseUrl !== settings?.baseUrl
                || state.modelSettings?.mode !== settings?.mode
                || state.modelSettings?.settingsVersion !== settings?.settingsVersion) {
            state.selectedModel = "";
            state.reasoningEffort = "";
            state.modelCatalog = null;
        }
        state.modelSettings = settings;
    }

    const modelSettingsReads = new Map();

    function applyModelSettings(source, settings) {
        modelSettingsReads.delete(source);
        if (source === "global") {
            state.globalModelConfigured = settings?.configured === true;
            state.codegenMaxOutputTokens = settings ? (settings.codegenMaxOutputTokens ?? 0) : null;
        }
        if (state.modelSource === source) updateModelSettings(settings);
    }

    async function refreshModelState(source = state.mode === "motion" ? "global" : state.modelSource) {
        const pending = request(modelSettingsPath(source)).catch(() => null);
        modelSettingsReads.set(source, pending);
        const settings = await pending;
        if (modelSettingsReads.get(source) !== pending) {
            return state.modelSource === source ? state.modelSettings : null;
        }
        applyModelSettings(source, settings);
        if (root.isConnected && (source === "global" || state.modelSource === source)) render();
        return settings;
    }

    async function ensureModelConfigured(kind) {
        const source = kind === "module" ? state.modelSource : "global";
        const settings = await request(modelSettingsPath(source));
        applyModelSettings(source, settings);
        return settings?.configured === true && (kind !== "module" || state.modelSource === source);
    }

    function selectModelSource(source) {
        if (source === state.modelSource) return;
        state.modelSource = source;
        updateModelSettings(null);
        try {
            globalThis.sessionStorage.setItem(MODEL_SOURCE_KEY, source);
        } catch {
            // Selection remains available until this view is remounted.
        }
        render();
    }

    async function connectModuleModel(input) {
        const apiKey = input.value.trim();
        if (!apiKey || state.busy) return;
        const source = state.modelSource;
        input.value = "";
        state.busy = true;
        state.status = "正在接入模型…";
        render();
        try {
            const settings = await request(modelSettingsPath(source), {
                method: "PUT",
                action: "configure-codegen-model",
                body: { mode: "DEEPSEEK", apiKey, verifyConnection: true }
            });
            applyModelSettings(source, settings);
            if (!settings?.configured) throw new Error("模型服务未返回已接入状态。");
            if (source === "global") void context.refreshAiSettings?.();
            notify("模型连接验证成功，已接入。");
        } catch (error) {
            notify(error.message, { error: true });
        } finally {
            state.busy = false;
            render();
        }
    }

    function openApiDialog(kind) {
        root.querySelector(".module-codegen-ui-api-dialog")?.remove();
        state.pendingGenerationKind = kind;
        const dialog = make("dialog", "module-codegen-ui-api-dialog");
        dialog.setAttribute("aria-labelledby", "module-codegen-api-title");
        const form = make("form", "module-codegen-ui-api-dialog-form");
        const title = make("h2", "", "配置 API");
        title.id = "module-codegen-api-title";
        const description = make(
            "p",
            "module-codegen-ui-api-dialog-copy",
            "首次生成需要 DeepSeek API Key；凭据只发送到本机 AI 服务。"
        );
        const field = make("label", "module-codegen-ui-field");
        field.append(make("span", "module-codegen-ui-label", "API Key"));
        const input = make("input", "module-codegen-ui-input");
        input.type = "password";
        input.autocomplete = "off";
        input.spellcheck = false;
        input.placeholder = "输入 DeepSeek API Key";
        field.append(input);
        const error = make("p", "module-codegen-ui-api-dialog-error");
        error.setAttribute("role", "alert");
        error.hidden = true;
        const actions = make("footer", "module-codegen-ui-api-dialog-actions");
        const cancel = make("button", "module-codegen-ui-button", "取消");
        cancel.type = "button";
        const submit = make("button", "module-codegen-ui-button is-primary", "保存并继续");
        submit.type = "submit";
        actions.append(cancel, submit);
        form.append(title, description, field, error, actions);
        dialog.append(form);

        const cleanup = () => {
            input.value = "";
            dialog.remove();
        };
        cancel.addEventListener("click", () => dialog.close());
        dialog.addEventListener("click", (event) => {
            if (event.target === dialog) dialog.close();
        });
        dialog.addEventListener("close", cleanup, { once: true });
        form.addEventListener("submit", async (event) => {
            event.preventDefault();
            const apiKey = input.value.trim();
            if (!apiKey) {
                error.textContent = "请输入 API Key。";
                error.hidden = false;
                input.focus();
                return;
            }
            submit.disabled = true;
            cancel.disabled = true;
            error.hidden = true;
            try {
                const settings = await request("/api/ai/settings", {
                    method: "PUT",
                    body: { mode: "DEEPSEEK", apiKey, verifyConnection: true }
                });
                input.value = "";
                applyModelSettings("global", settings);
                void context.refreshAiSettings?.();
                const pendingKind = state.pendingGenerationKind;
                state.pendingGenerationKind = "";
                dialog.close();
                if (pendingKind) {
                    await startGeneration(pendingKind);
                }
            } catch (requestError) {
                error.textContent = requestError.message;
                error.hidden = false;
                submit.disabled = false;
                cancel.disabled = false;
                input.focus();
            }
        });
        root.append(dialog);
        dialog.showModal();
        input.focus();
    }

    function applySession(payload, { previewChanged = false } = {}) {
        state.session = normalizeCodegenSession(payload);
        if (state.session?.previewStatus === "STOPPED"
                && (previewChanged || mirror.current?.sessionId === state.session.sessionId)) {
            invalidateModuleMirror(state.session.sessionId);
        }
        if (state.session) {
            if (state.generation?.sessionId === state.session.sessionId) {
                state.generation.session = state.session;
            }
            if (state.session.mode) state.mode = state.session.mode;
            if (state.session.mode === "module") {
                state.moduleSessions = normalizeCodegenSessions([
                    state.session,
                    ...state.moduleSessions.filter(({ sessionId }) => sessionId !== state.session.sessionId)
                ]);
            }
            if (state.sourceSessionId === state.session.sessionId && state.session.status !== "GENERATED") {
                state.sourceSessionId = "";
                if (state.session.status !== "APPLIED" && !selectedModule()) state.moduleTarget = "";
            }
            if (state.session.mode === "motion" && state.session.motionTarget === "framework") {
                state.motionTarget = "framework";
            } else if (state.session.mode === "motion"
                    && state.session.motionTarget === "module" && state.session.moduleId) {
                state.motionTarget = state.session.moduleId;
            }
            if (state.session.themeId) state.themeId = state.session.themeId;
        }
    }

    function activateModuleCandidate(session) {
        ++state.sessionRequestId;
        state.sessionLoading = false;
        state.moduleTarget = session.moduleId;
        state.sourceSessionId = session.sessionId;
        state.moduleTargetExpanded = false;
        state.interfaceSearch = "";
        state.interfaceKind = "";
        state.generationView = "plan";
        rememberCandidateSelection(session);
        applySession(session);
    }

    async function selectModuleCandidateVersion(version) {
        if (state.busy || state.planOperation || state.sessionLoading || state.readingAttachments) return;
        const requestId = ++state.sessionRequestId;
        const moduleId = version.moduleId;
        state.sessionLoading = true;
        render();
        try {
            // Each successful build owns an independent snapshot. Select it, never rewrite it.
            const candidate = normalizeCodegenSession(await request(
                "/api/codegen/sessions/" + encodeURIComponent(version.sessionId)
            ));
            if (!root.isConnected || state.mode !== "module" || requestId !== state.sessionRequestId) return;
            if (!isReadyModuleCandidate(candidate) || candidate.moduleId !== moduleId
                    || candidate.sessionId !== version.sessionId) {
                throw new Error("这个候选版本已不可用，请选择其他版本。");
            }
            if (state.generation?.mode === "module") {
                forgetGenerationResume(state.generation);
                latestGeneration = state.generation = null;
            }
            activateModuleCandidate(candidate);
            notify("已切换到候选版本 V" + version.number + "，正式模块未更改。");
        } catch (error) {
            if (root.isConnected && requestId === state.sessionRequestId) notify(error.message, { error: true });
        } finally {
            if (root.isConnected && (requestId === state.sessionRequestId
                    || state.sourceSessionId === version.sessionId)) {
                state.sessionLoading = false;
                render();
            }
        }
    }

    async function restoreSession({
        mode = state.mode,
        moduleId = state.moduleTarget,
        sourceSessionId = "",
        preferredSessionId = "",
        allowFallback = true
    } = {}) {
        const requestId = ++state.sessionRequestId;
        state.sessionLoading = true;
        state.status = "";
        render();
        try {
            const sessions = await request("/api/codegen/sessions");
            if (requestId !== state.sessionRequestId || state.mode !== mode) return;
            if (mode === "module") {
                state.moduleSessions = normalizeCodegenSessions(sessions).filter((entry) => entry.mode === "module");
            }
            const selected = sourceSessionId
                ? state.moduleSessions.find((entry) => entry.sessionId === sourceSessionId)
                : normalizeCodegenSessions(sessions).find((entry) =>
                    entry.sessionId === preferredSessionId && entry.mode === mode)
                    ?? selectCodegenSession(sessions, { mode, moduleId, allowFallback });
            if (!selected) {
                state.session = null;
                if (mode === "module" && sourceSessionId === state.sourceSessionId && sourceSessionId) {
                    state.sourceSessionId = "";
                    if (!selectedModule()) state.moduleTarget = "";
                    rememberCandidateSelection(null);
                }
                return;
            }
            const payload = await request(
                `/api/codegen/sessions/${encodeURIComponent(selected.sessionId)}`
            );
            if (requestId !== state.sessionRequestId || state.mode !== mode) return;
            applySession(payload);
            if (rollbackProgress(state.session)?.active) {
                state.busy = true;
                pollSession(state.session.sessionId);
            }
        } catch (error) {
            if (requestId !== state.sessionRequestId || state.mode !== mode) return;
            notify(`恢复生成记录失败：${error.message}`, { error: true });
        } finally {
            if (requestId === state.sessionRequestId && state.mode === mode) {
                state.sessionLoading = false;
                render();
            }
        }
    }

    function pollSession(sessionId) {
        globalThis.setTimeout(async () => {
            if (!root.isConnected || state.session?.sessionId !== sessionId) return;
            try {
                const payload = await request(`/api/codegen/sessions/${encodeURIComponent(sessionId)}`, {
                    signal: AbortSignal.timeout(8000)
                });
                if (!root.isConnected || state.session?.sessionId !== sessionId) return;
                applySession(payload);
                const buildStatus = state.session?.buildStatus;
                if (candidateBuilding.has(buildStatus)) {
                    state.status = "";
                    render();
                    pollSession(sessionId);
                    return;
                }
                state.busy = false;
                state.motionGenerating = false;
                const rollback = rollbackProgress(state.session);
                state.status = rollback?.message || state.session?.buildMessage
                    || (buildStatus === "READY" ? "候选已就绪，可打开镜像预览。" : "候选构建结束。");
                if (buildStatus === "READY") {
                    notify(rollback ? "剩余候选重建完成，可以打开镜像预览。" : "候选构建完成，可以打开镜像预览。");
                } else if (buildStatus === "FAILED") {
                    notify(
                        state.session?.buildMessage || "候选构建失败，请检查生成步骤。",
                        { error: true }
                    );
                }
                render();
            } catch (error) {
                if (!root.isConnected || state.session?.sessionId !== sessionId) return;
                if (rollbackProgress(state.session)?.active && retryableGenerationError(error)) {
                    state.status = "连接暂时中断，正在重连候选构建状态…";
                    render();
                    pollSession(sessionId);
                    return;
                }
                state.busy = false;
                state.motionGenerating = false;
                notify(error.message, { error: true });
                render();
            }
        }, 900);
    }

    function finishGeneration(task, message, error = Boolean(task.error)) {
        if (task.finishedAt) return;
        task.finishedAt = Date.now();
        saveGenerationResume(task);
        state.busy = false;
        state.motionGenerating = false;
        if (state.mode === task.mode) {
            state.status = "";
            if (message) notify(message, { error });
        }
    }

    function retryableGenerationError(error) {
        return !error.status || error.status === 408 || error.status === 429 || error.status >= 500;
    }

    function markGenerationCancelled(task) {
        task.cancelled = true;
        task.reconnecting = false;
        finishGeneration(task, task.mode === "module" ? "已取消" : undefined);
    }

    function confirmModuleCancellation(task, key) {
        if (state.generation !== task) return;
        const decision = moduleCancelDecision(task, key);
        if (decision === "ignore") return;
        if (decision === "cancel") {
            task.cancelConfirm = null;
            void stopGeneration(task);
            return;
        }
        const confirmation = { key, expires: Date.now() + 4000 };
        task.cancelConfirm = confirmation;
        render();
        root.querySelector("[data-module-codegen-submit]")?.focus({ preventScroll: true });
        globalThis.setTimeout(() => {
            if (state.generation !== task || task.cancelConfirm !== confirmation) return;
            task.cancelConfirm = null;
            if (root.isConnected) render();
        }, 4000);
    }

    async function stopGeneration(task) {
        if (task.finishedAt || task.submitting || task.stopping) return;
        task.stopping = true;
        if (task.buildAfterPlan) {
            task.buildAfterPlan = false;
            saveGenerationResume(task);
        }
        render();
        try {
            if (task.sessionId) {
                const result = await request(`/api/codegen/sessions/${encodeURIComponent(task.sessionId)}/cancel-build`, {
                    method: "POST", action: "stop-codegen", taskId: task.session.buildId, signal: AbortSignal.timeout(8000)
                });
                task.cancelAccepted = result.accepted === true;
                if (!result.accepted && !task.finishedAt) notify("该次构建已结束或正在收尾，未取消。");
                return;
            }
            const current = await request(`/api/codegen/tasks/${task.taskId}/cancel`, {
                method: "POST",
                action: "stop-codegen",
                signal: AbortSignal.timeout(8000)
            });
            if (state.generation === task && current.status === "CANCELLED") {
                task.planTaskId = "";
                task.stage = current.stage;
                task.events = listOf(current.events);
                markGenerationCancelled(task);
            } else if (current.status === "GENERATED" && task.mode === "module" && !task.finishedAt) {
                notify("已进入本地构建。如需停止，请确认取消当前构建。");
            }
        } catch (error) {
            if (root.isConnected && state.generation === task && !task.finishedAt) {
                notify(error.message, { error: true });
            }
        } finally {
            task.stopping = false;
            if (root.isConnected && state.generation === task) render();
        }
    }

    function pollGeneration(task) {
        globalThis.setTimeout(async () => {
            const previousBuildMessage = task.session?.buildMessage;
            if (!root.isConnected || state.generation !== task) return;
            if (task.submitting) {
                pollGeneration(task);
                return;
            }
            if (task.finishedAt) {
                state.busy = false;
                state.motionGenerating = false;
                render();
                return;
            }
            const previous = [task.stage, task.session?.buildStatus, task.reconnecting, task.events?.length,
                task.previewFrame?.stage, task.plan?.length];
            try {
                const options = { signal: AbortSignal.timeout(8000) };
                if (!task.sessionId) {
                    const current = await request(`/api/codegen/tasks/${task.taskId}`, options);
                    if (!root.isConnected || state.generation !== task || task.finishedAt) return;
                    task.stage = current.stage;
                    task.plan = listOf(current.plan);
                    if (current.planning) task.planning = true;
                    task.events = listOf(current.events);
                    task.modelUsage = current.modelUsage;
                    acceptModulePreviewFrames(task, current.previewFrames);
                    task.modelFinished = current.status !== "RUNNING";
                    task.startedAt = Date.parse(current.startedAt);
                    if (current.status === "PLANNED") {
                        const refreshed = await refreshPlanBook();
                        if (!root.isConnected || state.generation !== task || task.finishedAt) return;
                        if (!refreshed) {
                            task.reconnecting = true;
                            render();
                            pollGeneration(task);
                            return;
                        }
                        task.planTaskId = task.taskId;
                        const version = activePlanVersion();
                        const continueToBuild = shouldAutoBuildModulePlan(task, version, state);
                        if (task.previewNotesSnapshot && version?.id === task.planTaskId) {
                            rememberPreviewNotes(version.id, task.previewNotesSnapshot);
                        }
                        if (state.modulePrompt === task.submittedDraft) state.modulePrompt = "";
                        finishGeneration(task);
                        if (continueToBuild) {
                            await startPlanBuild(task);
                            return;
                        }
                    } else if (current.status === "NEEDS_CLARIFICATION") {
                        task.question = current.message;
                        task.answer = "";
                        task.plan = [];
                        task.previewFrame = null;
                        finishGeneration(task);
                    } else if (current.status === "FAILED") {
                        task.error = current.message;
                        finishGeneration(task, task.error);
                    } else if (current.status === "NO_CANDIDATE") {
                        task.noCandidate = true;
                        task.message = current.message;
                        finishGeneration(task, current.message);
                    } else if (current.status === "CANCELLED") {
                        markGenerationCancelled(task);
                    }
                    task.sessionId = current.sessionId;
                    if (task.sessionId && !task.finishedAt) saveGenerationResume(task);
                }
                if (task.sessionId) {
                    const payload = await request(
                        `/api/codegen/sessions/${encodeURIComponent(task.sessionId)}`, options
                    );
                    if (!root.isConnected || state.generation !== task) return;
                    task.session = normalizeCodegenSession(payload);
                    if (task.mode === "module" && task.session.buildStatus !== previous[1]) {
                        task.buildEvents ??= [];
                        task.buildEvents.push({ status: task.session.buildStatus, at: task.session.updatedAt });
                    }
                    const moduleTargetUnchanged = task.moduleTarget === state.moduleTarget
                        && (task.sourceSessionId ?? "") === state.sourceSessionId;
                    const nextCandidate = nextModuleCandidate(state, task, task.session);
                    if (nextCandidate) {
                        if (task.submittedDraft != null && state.modulePrompt === task.submittedDraft) {
                            state.modulePrompt = "";
                        }
                        activateModuleCandidate(task.session);
                    } else if (state.mode === task.mode && (task.mode !== "module"
                            || (moduleTargetUnchanged && !state.sourceSessionId))) {
                        applySession(payload);
                    }
                    if (task.session.buildStatus === "CANCELLED") {
                        markGenerationCancelled(task);
                    } else if (task.session.buildStatus === "FAILED") {
                        finishGeneration(task, task.session.buildMessage || "候选构建失败。", true);
                    } else if (task.session.buildStatus === "READY") {
                        finishGeneration(task, "候选构建完成，可以启动镜像预览。");
                    } else if (task.session.buildStatus === "ROLLED_BACK" || task.session.status === "PARTIALLY_ROLLED_BACK") {
                        finishGeneration(task, rollbackProgress(task.session)?.message);
                    }
                }
                task.reconnecting = false;
            } catch (error) {
                if (!root.isConnected || state.generation !== task || task.finishedAt) return;
                if (retryableGenerationError(error)) {
                    task.reconnecting = true;
                } else {
                    task.error = error.message;
                    finishGeneration(task, task.error);
                }
            }
            if (task.finishedAt || previous[0] !== task.stage
                    || previous[1] !== task.session?.buildStatus || previous[2] !== task.reconnecting
                    || previousBuildMessage !== task.session?.buildMessage
                    || previous[3] !== task.events?.length
                    || previous[4] !== task.previewFrame?.stage || previous[5] !== task.plan?.length) {
                if (task.finishedAt || state.mode === task.mode) render();
            }
            const elapsed = root.querySelector("[data-generation-elapsed]");
            if (elapsed && state.mode === task.mode) elapsed.textContent = generationElapsed(task, task.session);
            const metric = root.querySelector(".module-codegen-ui-module-metric");
            if (metric && task.mode === "module") metric.textContent = moduleTokenRate(task);
            if (!task.finishedAt) pollGeneration(task);
        }, task.reconnecting ? 2000 : 900);
    }

    async function startGeneration(kind, planning, buildAfterPlan = false) {
        const submittedDraft = kind === "module" ? state.modulePrompt : null;
        const previewRequest = kind === "module" ? previewNoteRequest(submittedDraft) : null;
        const prompt = text(previewRequest?.draft ?? state.motionPrompt);
        if (previewRequest?.excess) {
            notify("需求和批注合计超过 8,000 字符，请缩短后再提交。", { error: true });
            render();
            return;
        }
        if (!prompt || state.busy || (kind === "module" && state.readingAttachments)) return;
        if (kind === "module" && !isConcreteModuleRequest(submittedDraft) && !previewRequest.concreteNotes) {
            notify("请说明要改什么，例如「给列表加搜索」。", { error: true });
            render();
            return;
        }
        const moduleTarget = state.moduleTarget;
        const sourceSessionId = kind === "module" ? state.sourceSessionId : "";
        const attachments = kind === "module" ? state.attachments : [];
        const settings = state.modelSettings;
        const modelSource = state.modelSource;
        const modelSettingsVersion = settings?.settingsVersion;
        if (kind === "module" && (settings?.configured !== true
                || !Number.isSafeInteger(modelSettingsVersion) || modelSettingsVersion < 0)) {
            notify("无法确认当前模型配置，请重新接入或刷新后再试。", { error: true });
            return;
        }
        const listedDefault = settings?.mode === "DEEPSEEK"
            && state.modelCatalog?.models?.some(({ id }) => id === settings.model);
        const model = state.selectedModel || (listedDefault ? settings.model : "");
        const reasoningEffort = state.reasoningEffort;
        if (attachments.length && !await confirmAttachments(attachments, settings, modelSource, model || settings?.model)) return;
        if (!root.isConnected || state.mode !== kind || state.busy) return;
        if (kind === "module" && (moduleTarget !== state.moduleTarget
                || sourceSessionId !== state.sourceSessionId || state.planOperation || activePlanVersion()
                || submittedDraft !== state.modulePrompt || previewNoteRequest(submittedDraft).draft !== prompt)) return;
        if (kind === "module" && (modelSource !== state.modelSource
                || modelSettingsVersion !== state.modelSettings?.settingsVersion)) {
            notify("模型配置已变更，请重新确认后提交。", { error: true });
            render();
            return;
        }
        state.busy = true;
        if (kind === "module") {
            state.generationView = planning ? "plan" : "build";
        }
        if (attachments.length) state.attachments = [];
        const task = {
            taskId: globalThis.crypto.randomUUID(),
            mode: kind,
            planning: kind === "module" && planning,
            buildAfterPlan: kind === "module" && planning && buildAfterPlan,
            prompt,
            submittedDraft,
            previewNotesSnapshot: previewRequest?.snapshot,
            originalAttachments: attachments,
            moduleTarget,
            sourceSessionId,
            motionTarget: state.motionTarget,
            themeId: state.themeId,
            stage: "PREPARING",
            startedAt: Date.now(),
            submitting: true
        };
        latestGeneration = task;
        state.generation = task;
        ++state.sessionRequestId;
        state.sessionLoading = false;
        if (!sourceSessionId) state.session = null;
        if (kind === "motion") {
            state.motionGenerating = true;
            state.motionProgressExpanded = false;
        }
        state.status = "";
        render();
        try {
            const options = {
                method: "POST",
                action: "generate-codegen",
                taskId: task.taskId,
                planning: task.planning,
                body: {
                    mode: kind,
                    prompt,
                    ...(kind === "module" ? {
                        ...(sourceSessionId ? { sourceSessionId } : {}),
                        interactivePreview: true,
                        ...(model ? { model } : {}),
                        ...(reasoningEffort ? { reasoningEffort } : {}),
                        ...(attachments.length ? { attachments, attachmentsConfirmed: true } : {}),
                        modelSource, modelSettingsVersion
                    } : {}),
                    targetModuleId: kind === "module"
                        ? task.moduleTarget
                        : task.motionTarget !== "framework" ? task.motionTarget : "",
                    motionTarget: kind === "motion"
                        ? state.motionTarget === "framework" ? "framework" : "module"
                        : "",
                    themeId: state.themeId,
                    moduleCatalog: context.moduleCatalog ?? [],
                    motionScopes: currentMotionScopes(),
                    motionNodes: state.motionPreviewNodes,
                    motionAnnotations: state.motionAnnotations.map((annotation) => ({
                        annotationId: annotation.annotationId,
                        kind: annotation.kind,
                        points: annotation.points,
                        text: annotation.text,
                        targetNode: annotation.targetNode,
                        selector: annotation.selector,
                        sourceHint: annotation.sourceHint,
                        nodes: annotation.nodes
                    }))
                }
            };
            try {
                await request("/api/codegen/tasks", { ...options, signal: AbortSignal.timeout(8000) });
            } catch (error) {
                if (!retryableGenerationError(error)) throw error;
                await request("/api/codegen/tasks", { ...options, signal: AbortSignal.timeout(8000) });
            }
        } catch (error) {
            if (!retryableGenerationError(error)) {
                task.error = error.message;
                finishGeneration(task, task.error);
                render();
            } else {
                task.reconnecting = true;
                render();
            }
        } finally {
            task.submitting = false;
            if (!task.finishedAt) {
                saveGenerationResume(task);
                pollGeneration(task);
            }
            if (root.isConnected && state.generation === task) render();
        }
    }

    async function startPlanBuild(planTask) {
        const active = activePlanVersion();
        if (state.busy || state.planOperation || !active || active.id !== planTask?.planTaskId
                || planHasRejectedSteps(active) || !canStartPlannedBuild(planTask)) return;
        const task = {
            taskId: globalThis.crypto.randomUUID(),
            mode: "module",
            prompt: planTask.prompt ?? active.prompt,
            moduleTarget: planTask.moduleTarget,
            sourceSessionId: planTask.sourceSessionId,
            planTaskId: planTask.planTaskId,
            plan: planTask.plan,
            planEvents: planTask.planEvents ?? planTask.events,
            stage: "PREPARING",
            startedAt: Date.now(),
            submitting: true
        };
        state.busy = true;
        state.generationView = "build";
        ++state.sessionRequestId;
        state.sessionLoading = false;
        latestGeneration = state.generation = task;
        render();
        const path = `/api/codegen/tasks/${task.planTaskId}/build`;
        const options = { method: "POST", action: "generate-codegen", taskId: task.taskId };
        try {
            try {
                await request(path, { ...options, signal: AbortSignal.timeout(8000) });
            } catch (error) {
                if (!retryableGenerationError(error)) throw error;
                await request(path, { ...options, signal: AbortSignal.timeout(8000) });
            }
        } catch (error) {
            if (retryableGenerationError(error)) task.reconnecting = true;
            else {
                task.error = error.message;
                finishGeneration(task, task.error);
            }
        } finally {
            task.submitting = false;
            if (!task.finishedAt) {
                saveGenerationResume(task);
                pollGeneration(task);
            }
            if (root.isConnected && state.generation === task) render();
        }
    }

    async function generate(kind, { buildAfterPlan = false } = {}) {
        if (state.busy || (kind === "module" && (!state.planBook || state.planOperation))) return;

        const prompt = kind === "module" ? previewNoteRequest(state.modulePrompt).draft : text(state.motionPrompt);
        if (!prompt && (kind !== "module" || !previewNotes.length)) {
            setStatus("请先输入生成需求。");
            return;
        }
        const moduleTarget = state.moduleTarget;
        const sourceSessionId = state.sourceSessionId;
        if (kind === "module") state.moduleSideView = "progress";
        state.status = "正在检查模型配置…";
        render();
        try {
            const configured = await ensureModelConfigured(kind);
            if (!root.isConnected || state.mode !== kind || state.busy) return;
            if (!configured) {
                state.status = "";
                render();
                if (kind === "motion") openApiDialog(kind);
                return;
            }
            state.status = "";
            if (kind === "module" && (state.moduleTarget !== moduleTarget
                    || state.sourceSessionId !== sourceSessionId)) {
                render();
                return;
            }
            await startGeneration(kind, kind === "module", buildAfterPlan);
        } catch (error) {
            notify(error.message, { error: true });
            render();
        }
    }

    async function saveMotionApiKey(apiKey) {
        const value = text(apiKey);
        if (!value || state.busy) return;
        state.busy = true;
        state.status = "正在验证 API 连接…";
        render();
        try {
            const settings = await request("/api/ai/settings", {
                method: "PUT",
                body: { mode: "DEEPSEEK", apiKey: value }
            });
            applyModelSettings("global", settings);
            if (!state.globalModelConfigured) {
                throw new Error("模型服务未返回已连接状态");
            }
            void context.refreshAiSettings?.();
            notify("AI 连接成功");
        } catch (error) {
            notify(error.message, { error: true });
        } finally {
            state.busy = false;
            render();
        }
    }

    async function startPreview({ restart = false } = {}) {
        if (state.mode === "module") return;
        if (!state.session?.sessionId || state.busy) return;
        const action = codegenPreviewAction(state.session);
        if (!restart && action.kind !== "start") return;
        const sessionId = state.session.sessionId;
        state.busy = true;
        state.status = "正在启动独立镜像宿主，最长约 45 秒…";
        render();
        try {
            applySession(await request(
                `/api/codegen/sessions/${encodeURIComponent(sessionId)}/preview`,
                {
                    method: "POST",
                    action: "preview-codegen"
                }
            ));
            const updatedAction = codegenPreviewAction(state.session);
            if (updatedAction.kind !== "open" || !updatedAction.url) {
                throw new Error("镜像预览已启动，但宿主未返回有效地址");
            }
            state.status = "镜像预览已就绪，请点击“打开镜像预览”。";
        } catch (error) {
            notify(error.message, { error: true });
        } finally {
            state.busy = false;
            render();
        }
    }

    async function rebuildCandidate() {
        if (!state.session?.sessionId || state.busy) return;
        state.busy = true;
        state.status = "正在重新构建候选…";
        render();
        try {
            const response = await request(
                `/api/codegen/sessions/${encodeURIComponent(state.session.sessionId)}/rebuild`,
                { method: "POST", action: "rebuild-codegen" }
            );
            applySession(response, { previewChanged: true });
            if (state.session.mode === "module") {
                const task = {
                    mode: "module", taskId: globalThis.crypto.randomUUID(), planning: false,
                    moduleTarget: state.moduleTarget, sourceSessionId: state.sourceSessionId,
                    sessionId: state.session.sessionId, session: state.session, startedAt: Date.now()
                };
                latestGeneration = state.generation = task;
                state.moduleSideView = "progress";
                saveGenerationResume(task);
                pollGeneration(task);
                render();
            } else pollSession(state.session.sessionId);
        } catch (error) {
            state.busy = false;
            notify(error.message, { error: true });
            render();
        }
    }

    async function applyVersion() {
        if (!state.session?.sessionId || state.busy) return;
        const accepted = typeof globalThis.confirm === "function"
            ? globalThis.confirm("应用后当前运行实例仍保持旧版本，新版本将在下次启动生效。是否继续？")
            : false;
        if (!accepted) return;
        state.busy = true;
        state.status = "正在应用候选版本…";
        render();
        try {
            applySession(await request(
                `/api/codegen/sessions/${encodeURIComponent(state.session.sessionId)}/apply`,
                { method: "POST", action: "apply-codegen-version" }
            ), { previewChanged: true });
            if (state.session?.mode === "module") {
                state.moduleTarget = state.session.moduleId;
                state.sourceSessionId = "";
                rememberCandidateSelection(null);
            }
            state.status = "版本已应用；当前程序继续运行旧版本，下次启动使用新版本。";
        } catch (error) {
            notify(error.message, { error: true });
        } finally {
            state.busy = false;
            render();
        }
    }

    async function rollbackStep(step) {
        if (!state.session?.sessionId || state.busy) return;
        const accepted = typeof globalThis.confirm === "function"
            ? globalThis.confirm(`回滚“${step.title}”会同时回滚其后的所有步骤。是否继续？`)
            : false;
        if (!accepted) return;
        state.busy = true;
        state.status = `正在回滚 ${step.title} 及其后续步骤…`;
        render();
        try {
            applySession(await request(
                `/api/codegen/sessions/${encodeURIComponent(state.session.sessionId)}`
                    + `/steps/${encodeURIComponent(step.stepId)}/rollback`,
                { method: "POST", action: "rollback-codegen-step" }
            ), { previewChanged: true });
            state.status = rollbackProgress(state.session)?.message || "步骤已连带回滚。";
            if (candidateBuilding.has(state.session?.buildStatus)) {
                pollSession(state.session.sessionId);
            }
        } catch (error) {
            notify(error.message, { error: true });
        } finally {
            if (!candidateBuilding.has(state.session?.buildStatus)) {
                state.busy = false;
            }
            render();
        }
    }

    function currentMotionVersionTargetKey() {
        return codegenVersionTargetKey({
            motionTarget: state.motionTarget,
            themeId: state.themeId
        });
    }

    async function loadMotionVersions({ quiet = false } = {}) {
        state.motionVersionsLoading = true;
        state.motionVersionsError = "";
        if (!quiet) render();
        try {
            state.motionVersions = normalizeCodegenVersions(
                await request("/api/codegen/versions"),
                { targetKey: currentMotionVersionTargetKey() }
            );
        } catch (error) {
            state.motionVersions = [];
            state.motionVersionsError = error.message;
        } finally {
            state.motionVersionsLoading = false;
            if (root.isConnected) render();
        }
    }

    function setMotionSideMode(mode) {
        const nextMode = mode === "rollback" ? "rollback" : "modify";
        if (state.motionSideMode === nextMode) return;
        state.motionSideMode = nextMode;
        state.motionTargetExpanded = false;
        state.motionVersionsError = "";
        render();
        if (nextMode === "rollback") {
            loadMotionVersions({ quiet: true });
        }
    }

    async function rollbackMotionVersion(version) {
        if (!version?.sessionId
                || state.busy
                || ["ROLLED_BACK", "PARTIALLY_ROLLED_BACK"].includes(version.status)) {
            return;
        }
        const accepted = typeof globalThis.confirm === "function"
            ? globalThis.confirm(
                "回滚此版本会恢复该次生成前的文件，并连带回滚该版本内后续步骤。"
                + "当前程序仍运行旧版本，是否继续？"
            )
            : false;
        if (!accepted) return;
        state.busy = true;
        state.motionRollbackVersionId = version.versionId;
        state.status = "正在读取版本步骤…";
        render();
        try {
            const session = normalizeCodegenSession(await request(
                `/api/codegen/sessions/${encodeURIComponent(version.sessionId)}`
            ));
            const step = session?.steps.find(
                (candidate) => candidate.status !== "ROLLED_BACK"
            );
            if (!step) {
                throw new Error("该版本没有可回滚的步骤");
            }
            const updated = await request(
                `/api/codegen/sessions/${encodeURIComponent(version.sessionId)}`
                    + `/steps/${encodeURIComponent(step.stepId)}/rollback`,
                { method: "POST", action: "rollback-codegen-step" }
            );
            if (state.session?.sessionId === version.sessionId) {
                applySession(updated);
            }
            state.status = "版本已回滚，生成前文件已恢复。";
            notify("版本已回滚，生成前文件已恢复。");
        } catch (error) {
            notify(error.message, { error: true });
        } finally {
            state.busy = false;
            state.motionRollbackVersionId = "";
            await loadMotionVersions({ quiet: true });
            render();
        }
    }

    function buildTabs() {
        const tabs = make("div", "module-codegen-ui-tabs");
        tabs.setAttribute("role", "tablist");
        tabs.setAttribute("aria-label", "生成模式");
        codegenVisibleModes.forEach(([mode, label, iconName]) => {
            const tab = button(label, iconName, "module-codegen-ui-tab");
            tab.setAttribute("role", "tab");
            tab.setAttribute("aria-selected", String(state.mode === mode));
            tab.disabled = state.busy && (!state.generation || Boolean(state.generation.finishedAt));
            tab.addEventListener("click", () => {
                if (state.mode === mode) return;
                if (state.mode === "module") closeModuleMirror();
                state.mode = mode;
                void refreshModelState();
                ++state.sessionRequestId;
                state.sessionLoading = false;
                state.session = null;
                state.status = "";
                state.moduleTargetExpanded = false;
                state.motionTargetExpanded = false;
                state.motionPreviewFocus = "overview";
                state.selectedMotionHook = "";
                resetMotionAnnotations();
                state.motionSideMode = "modify";
                state.motionVersions = [];
                state.motionVersionsError = "";
                render();
                const task = state.generation;
                if (task?.mode === mode && !task.finishedAt
                        && !(mode === "module" && state.sourceSessionId)) {
                    if (task.session) {
                        applySession(task.session);
                        render();
                    }
                } else {
                    restoreSession({
                        mode,
                        moduleId: mode === "module" ? state.moduleTarget : "",
                        sourceSessionId: mode === "module" ? state.sourceSessionId : "",
                        preferredSessionId: (mode === "module" ? readCandidateSelection()?.sessionId : "") ||
                            (task?.mode === mode ? task.sessionId : ""),
                        allowFallback: true
                    });
                }
            });
            tabs.append(tab);
        });
        return tabs;
    }

    function buildModulePicker(label = "生成目标") {
        const wrapper = make("div", "module-codegen-ui-field module-codegen-ui-target-field");
        if (label) wrapper.append(make("span", "module-codegen-ui-label", label));
        const list = make("div", "module-codegen-ui-picker");
        list.setAttribute("role", "listbox");
        list.setAttribute("aria-label", "模块生成目标");

        const addTarget = (id, title, description, iconName, sourceSessionId = "") => {
            const item = make("button", "module-codegen-ui-picker-item");
            item.type = "button";
            item.disabled = state.busy;
            item.setAttribute("role", "option");
            item.setAttribute("aria-selected",
                String(state.moduleTarget === id && state.sourceSessionId === sourceSessionId));
            const iconNode = make("span", "module-codegen-ui-picker-icon");
            iconNode.innerHTML = context.icon(iconName, 16);
            const copy = make("span", "module-codegen-ui-picker-copy");
            copy.append(
                make("strong", "", title),
                make("span", "", description)
            );
            item.append(iconNode, copy);
            item.addEventListener("click", () => {
                closeModuleMirror();
                if (state.generation?.mode === "module") {
                    forgetGenerationResume(state.generation);
                    latestGeneration = state.generation = null;
                }
                rememberCandidateSelection(sourceSessionId ? { sessionId: sourceSessionId, moduleId: id } : null);
                state.moduleTarget = id;
                state.sourceSessionId = sourceSessionId;
                state.interfaceSearch = "";
                state.interfaceKind = "";
                state.moduleSideView = "progress";
                state.moduleTargetExpanded = false;
                state.session = null;
                state.status = "";
                render();
                restoreSession({
                    mode: "module",
                    moduleId: id,
                    sourceSessionId,
                    allowFallback: false
                });
            });
            list.append(item);
        };

        addTarget("", "新建模块", "从空白契约开始创建", "spark");
        const visibleModules = new Set(modules.map((module) => module.moduleId));
        state.moduleSessions.forEach((session) => {
            const { moduleId, sessionId, status, createdAt } = session;
            if (!moduleId) return;
            if (isReadyModuleCandidate(session)) {
                const title = modules.find((module) => module.moduleId === moduleId)?.title ?? moduleId;
                const time = sessionTimestamp(createdAt) ? new Date(createdAt).toLocaleString() : "";
                const description = [title, time].filter(Boolean).join(" · ");
                addTarget(moduleId, "继续修改候选", description, "spark", sessionId);
            } else if (status === "APPLIED" && !visibleModules.has(moduleId)) {
                addTarget(moduleId, "修改已应用模块 · " + moduleId, moduleId, "modules");
                visibleModules.add(moduleId);
            }
        });
        modules.forEach((module) => addTarget(
            module.moduleId,
            "修改已应用模块 · " + module.title,
            module.moduleId,
            "modules"
        ));
        wrapper.append(list);
        return wrapper;
    }

    function buildModuleTargetPanel() {
        const panel = make("section", "module-codegen-ui-target-panel");
        const head = make("header", "module-codegen-ui-panel-head");
        const trigger = make("button", "module-codegen-ui-target-trigger");
        trigger.type = "button";
        trigger.setAttribute("aria-expanded", String(state.moduleTargetExpanded));
        trigger.setAttribute("aria-controls", "module-codegen-target-menu");
        trigger.append(
            make("span", "", moduleTargetLabel()),
            make("span", "module-codegen-ui-target-chevron", state.moduleTargetExpanded ? "⌃" : "⌄")
        );
        trigger.addEventListener("click", () => {
            state.moduleTargetExpanded = !state.moduleTargetExpanded;
            render();
        });
        head.append(make("strong", "", "当前模块"), trigger);
        panel.append(head);
        if (state.moduleTargetExpanded) {
            const body = make("div", "module-codegen-ui-target-panel-body");
            body.id = "module-codegen-target-menu";
            body.append(buildModulePicker(""));
            panel.append(body);
        }
        return panel;
    }

    function buildInterfacePanel() {
        const module = selectedModule();
        const candidate = state.session?.mode === "module" ? state.session.interfaces : null;
        const rows = candidate
            ? interfaceRows(candidate)
            : interfaceRows(module);
        const panel = make("section", "module-codegen-ui-interface-panel");
        const head = make("header", "module-codegen-ui-panel-head");
        head.append(
            make("strong", "", "接口列表"),
            make(
                "span",
                "",
                candidate
                    ? `${rows.length} 项候选声明`
                    : module ? `${rows.length} 项声明` : "等待模块契约"
            )
        );
        const search = make("input", "module-codegen-ui-input module-codegen-ui-interface-search");
        search.type = "search";
        search.value = state.interfaceSearch;
        search.placeholder = "搜索接口名称或描述";
        search.setAttribute("aria-label", search.placeholder);
        const filters = make("div", "module-codegen-ui-module-toolbar");
        const list = make("div", "module-codegen-ui-interface-list");

        function updateList() {
            const keyword = state.interfaceSearch.trim().toLowerCase();
            const matching = rows.filter((row) =>
                (!state.interfaceKind || row.kind === state.interfaceKind)
                && [row.id, row.title, row.description, row.detail].some((value) =>
                    value?.toLowerCase().includes(keyword)));
            list.replaceChildren();
            if (!matching.length) {
                const message = rows.length ? "没有符合条件的接口。"
                    : module || candidate ? "该模块当前没有声明接口。"
                        : "生成候选后可查看新模块的接口声明。";
                list.append(make("p", "module-codegen-ui-empty", message));
            }
            matching.forEach((row) => {
                const item = make("div", "module-codegen-ui-interface-row");
                const kind = make("span", "module-codegen-ui-interface-kind", row.kind);
                const copy = make("div", "module-codegen-ui-interface-copy");
                copy.append(
                    make("strong", "", row.id),
                    make("span", "", row.title),
                    make("span", "", [row.description, row.risk, row.detail].filter(Boolean).join(" · "))
                );
                item.append(kind, copy);
                list.append(item);
            });
        }

        search.addEventListener("input", () => {
            state.interfaceSearch = search.value;
            updateList();
        });
        for (const [kind, label] of [["", "全部"], ["Query", "查询"], ["Action", "操作"], ["Plan", "规则"]]) {
            const count = kind ? rows.filter((row) => row.kind === kind).length : rows.length;
            const filter = make("button", "module-codegen-ui-button is-small", `${label} (${count})`);
            filter.type = "button";
            filter.dataset.kind = kind;
            filter.setAttribute("aria-pressed", String(state.interfaceKind === kind));
            filter.addEventListener("click", () => {
                state.interfaceKind = kind;
                for (const control of filters.children) {
                    control.setAttribute("aria-pressed", String(control.dataset.kind === kind));
                }
                updateList();
            });
            filters.append(filter);
        }
        updateList();
        panel.append(head, search, filters, list);
        return panel;
    }

    function mirrorEndpoint(entry, close = false) {
        const path = entry.kind === "installed" ? "modules/" + encodeURIComponent(entry.moduleId)
            : "sessions/" + encodeURIComponent(entry.sessionId);
        return "/api/codegen/" + path + "/preview/inline" + (close ? "/close" : "");
    }

    function releaseMirror(entry) {
        if (!entry) return;
        clearTimeout(entry.timer);
        void request(mirrorEndpoint(entry, true), {
            method: "POST", action: "close-inline-codegen-preview",
            previewOwner: entry.owner, keepalive: true
        }).catch(() => {});
    }

    function invalidateModuleMirror(sessionId) {
        for (const key of ["requested", "loading", "current"]) {
            if (mirror[key]?.sessionId !== sessionId) continue;
            releaseMirror(mirror[key]);
            mirror[key] = null;
        }
    }

    function closeModuleMirror() {
        closeEnlargedPreview(false);
        if (mirror.current?.kind === "candidate" && mirror.current.sessionId === state.session?.sessionId) {
            state.session = { ...state.session, previewStatus: "STOPPED", previewUrl: "" };
            if (state.generation?.sessionId === state.session.sessionId) state.generation.session = state.session;
        }
        for (const entry of new Set([mirror.requested, mirror.loading, mirror.current])) releaseMirror(entry);
        Object.assign(mirror, { requested: null, loading: null, current: null, failed: null });
    }

    function mirrorUrl(payload) {
        if (!/^module_[a-z0-9_]+$/.test(payload.moduleId) || !payload.previewUrl) {
            throw new Error("宿主未返回可用镜像地址。");
        }
        const url = new URL(payload.previewUrl);
        if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || !url.port
                || url.username || url.password || url.origin === globalThis.location.origin) {
            throw new Error("宿主未返回独立的本地镜像地址。");
        }
        url.searchParams.set("moduleMirror", "1");
        url.searchParams.set("motionPreviewModule", payload.moduleId);
        url.searchParams.set("motionPreviewSession", payload.sessionId);
        return url;
    }

    function moduleMirrorTarget() {
        if (state.mode !== "module") return null;
        const session = state.session;
        const task = state.generation?.mode === "module" ? state.generation : null;
        if (session?.mode === "module" && session.status === "GENERATED" && session.buildStatus === "READY"
                && (session.sessionId === state.sourceSessionId || session.sessionId === task?.sessionId)) {
            return { key: session.sessionId, kind: "candidate", moduleId: session.moduleId, sessionId: session.sessionId };
        }
        const module = selectedModule();
        if (module?.enabled) {
            return { key: "installed-" + module.moduleId, kind: "installed", moduleId: module.moduleId };
        }
        return null;
    }

    function ensureModuleMirror() {
        const target = moduleMirrorTarget();
        for (const entry of new Set([mirror.requested, mirror.loading])) {
            if (!entry || entry.key === target?.key) continue;
            if (mirror.requested === entry) mirror.requested = null;
            if (mirror.loading === entry) mirror.loading = null;
            releaseMirror(entry);
        }
        if (mirror.current && (mirror.current.moduleId !== target?.moduleId
                || (target?.kind === "installed" && mirror.current.kind !== "installed"))) {
            releaseMirror(mirror.current);
            mirror.current = null;
        }
        if (mirror.failed?.key !== target?.key) mirror.failed = null;
        if (!target || mirror.requested || mirror.loading || mirror.current?.key === target.key
                || mirror.failed?.key === target.key) return;
        const entry = { ...target, owner: globalThis.crypto.randomUUID() };
        mirror.requested = entry;
        queueMicrotask(async () => {
            if (mirror.requested !== entry || !root.isConnected) return;
            render();
            try {
                const payload = await request(mirrorEndpoint(entry), {
                    method: "POST", action: "open-inline-codegen-preview", previewOwner: entry.owner
                });
                if (mirror.requested !== entry || !root.isConnected) {
                    releaseMirror(entry);
                    return;
                }
                if (payload.moduleId !== target.moduleId || payload.sessionId !== target.key) {
                    throw new Error("镜像地址与当前目标不匹配。");
                }
                entry.url = mirrorUrl(payload);
                entry.sessionId = payload.sessionId;
                if (entry.kind === "candidate") entry.session = normalizeCodegenSession(payload);
                mirror.loading = entry;
                entry.timer = setTimeout(() => failModuleMirror(entry, "镜像页面未在时限内就绪。"), 12000);
            } catch (error) {
                if (mirror.requested === entry) failModuleMirror(entry, error.message, error.status !== 404);
            } finally {
                if (mirror.requested === entry) {
                    mirror.requested = null;
                    if (root.isConnected) render();
                }
            }
        });
    }

    function failModuleMirror(entry, message, retryable = true) {
        if (mirror.loading === entry) mirror.loading = null;
        mirror.failed = { key: entry.key, message, retryable };
        releaseMirror(entry);
        if (root.isConnected) render();
    }

    function onModuleMirrorMessage(event) {
        const payload = event.data;
        if (payload?.type === "close-enlarged") {
            if (matchesModuleMirrorMessage(mirror.current, event)) closeEnlargedPreview();
            return;
        }
        const entry = mirror.loading;
        if (!matchesModuleMirrorMessage(entry, event)) return;
        if (payload.type === "unavailable") {
            failModuleMirror(entry, "此模块无可预览界面。", false);
        } else if (payload.type === "ready") {
            clearTimeout(entry.timer);
            releaseMirror(mirror.current);
            mirror.current = entry;
            mirror.loading = null;
            if (entry.kind === "candidate" && state.session?.sessionId === entry.sessionId) {
                state.session = { ...state.session, previewStatus: entry.session.previewStatus,
                    previewUrl: entry.session.previewUrl };
                if (state.generation?.sessionId === entry.sessionId) state.generation.session = state.session;
            }
            if (root.isConnected) render();
        }
    }

    function acceptModulePreviewFrames(task, input) {
        if (task.mode !== "module") return;
        const [layout, style] = listOf(input);
        if (!layout || task.previewFrame?.stage === "STYLE") return;
        if (!task.previewFrame) {
            task.previewFrame = layout;
            task.previewLayoutAt = Date.now();
        }
        if (!style || task.previewStyleTimer) return;
        const delay = Math.max(0, 500 - (Date.now() - task.previewLayoutAt));
        if (!delay) {
            task.previewFrame = style;
            return;
        }
        task.previewStyleTimer = setTimeout(() => {
            task.previewStyleTimer = null;
            task.previewFrame = style;
            if (root.isConnected && state.generation === task && state.mode === "module") render();
        }, delay);
    }

    function modulePreviewDraft() {
        const task = state.generation?.mode === "module" ? state.generation : null;
        if (task?.sessionId && (state.session?.sessionId !== task.sessionId
                || state.session.status !== "GENERATED")) return null;
        const frame = task?.previewFrame;
        return frame && (!task.sessionId || mirror.current?.sessionId !== task.sessionId) ? frame : null;
    }

    function buildModuleStagePreview(frame) {
        const layout = frame.layout;
        const stage = make("article", "module-codegen-ui-stage-preview");
        stage.dataset.palette = frame.style?.palette ?? "neutral";
        stage.dataset.density = frame.style?.density ?? "comfortable";
        stage.dataset.layout = layout.layout;
        stage.append(make("h3", "", layout.title));
        const sections = make("div", "module-codegen-ui-stage-sections");
        for (const section of layout.sections) {
            const card = make("section", "module-codegen-ui-stage-card");
            card.dataset.kind = section.kind;
            card.append(make("h4", "", section.title));
            const items = make("ul", "");
            for (const item of section.items) items.append(make("li", "", item));
            card.append(items);
            sections.append(card);
        }
        stage.append(sections);
        return stage;
    }

    function openEnlargedPreview() {
        if (!mirrorViewport?.isConnected || mirrorViewport.matches(":modal")) return;
        // Changing the existing dialog's mode keeps its iframe connected.
        mirrorViewport.removeAttribute("open");
        mirrorViewport.showModal();
        mirrorViewport.querySelector(".module-codegen-ui-preview-expand").setAttribute("aria-expanded", "true");
        syncModuleMirrorSize();
        syncPreviewAnnotations();
    }

    function closeEnlargedPreview(restoreFocus = true) {
        if (!mirrorViewport?.matches(":modal")) return;
        setPreviewMarking(false);
        previewNoteEdit = null;
        previewNoteReselectId = null;
        mirrorViewport.close();
        mirrorViewport.setAttribute("open", "");
        syncPreviewAnnotations();
        const launch = mirrorViewport.querySelector(".module-codegen-ui-preview-expand");
        launch?.setAttribute("aria-expanded", "false");
        syncModuleMirrorSize();
        if (restoreFocus) launch?.focus({ preventScroll: true });
    }

    function syncModuleMirrorSize() {
        if (!mirrorViewport) return;
        const rect = mirrorViewport.getBoundingClientRect();
        const fit = modulePreviewDesktopFit(globalThis.screen, rect.width, rect.height);
        mirrorViewport.style.setProperty("--module-codegen-mirror-width", fit.width + "px");
        mirrorViewport.style.setProperty("--module-codegen-mirror-height", fit.height + "px");
        mirrorViewport.style.setProperty("--module-codegen-mirror-scale", String(fit.scale));
        syncPreviewAnnotationBounds();
    }

    function syncModuleMirrorFrames() {
        const viewport = root.querySelector(".module-codegen-ui-preview-viewport");
        if (viewport !== mirrorViewport) {
            mirrorResizeObserver?.disconnect();
            mirrorViewport = viewport;
            mirrorAnnotationUi = viewport ? buildPreviewAnnotationUi() : null;
            if (viewport) {
                const ui = mirrorAnnotationUi;
                viewport.append(ui.layer, ui.toolbar, ui.dismiss, ui.editor);
                mirrorResizeObserver?.observe(viewport);
            }
        }
        if (!viewport) return;
        syncModuleMirrorSize();
        const frames = viewport.querySelector(".module-codegen-ui-mirror-frames");
        if (!frames) return;
        const showingDraft = Boolean(modulePreviewDraft());
        for (const frame of [...frames.children]) {
            if (frame !== mirror.current?.frame && frame !== mirror.loading?.frame) frame.remove();
        }
        for (const entry of [mirror.current, mirror.loading]) {
            if (!entry) continue;
            if (!entry.frame) {
                const frame = make("iframe", "module-codegen-ui-module-mirror");
                frame.title = entry.kind === "installed" ? "当前模块镜像" : "模块候选镜像";
                frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
                frame.referrerPolicy = "no-referrer";
                frame.src = entry.url.href;
                entry.frame = frame;
                frames.append(frame);
            }
            entry.frame.hidden = entry !== mirror.current || showingDraft;
        }
        frames.hidden = !mirror.current || showingDraft;
        // Loading frames remain connected in a hidden container so the candidate can signal readiness.
        syncPreviewAnnotations();
    }

    function previewAnnotationSource() {
        const draft = modulePreviewDraft();
        if (draft) return "draft-" + moduleGenerationTask()?.taskId + "-" + draft.stage;
        const target = moduleMirrorTarget();
        if (!target || mirror.current?.key !== target.key) return "";
        const published = state.session?.moduleId === target.moduleId ? state.session.applyVersionId : "";
        return target.key + (target.kind === "installed" && published ? "-" + published : "");
    }

    function readPreviewNotes(key) {
        if (!key) return [];
        try {
            return listOf(JSON.parse(globalThis.sessionStorage.getItem("orderly.preview.notes:" + key)))
                .filter(({ id, comment, region }) => typeof id === "string" && typeof comment === "string"
                    && validPreviewNoteRegion(region))
                .slice(0, 30);
        } catch { return []; }
    }

    function currentPreviewNoteBatch() {
        const source = previewAnnotationSource();
        if (!source || source !== previewNoteSource) return null;
        const entry = modulePreviewDraft() ? null : mirror.current;
        const frame = entry?.frame;
        return {
            source, notes: previewNotes, signature: JSON.stringify(previewNotes),
            basis: { kind: entry?.kind,
                viewport: frame ? { width: frame.clientWidth, height: frame.clientHeight } : null }
        };
    }

    function recordedPreviewNotes(version) {
        if (!version) return null;
        try {
            const saved = JSON.parse(globalThis.sessionStorage.getItem("orderly.preview.plan-notes"));
            if (saved?.planId === version.id) return saved.snapshot;
        } catch { /* Storage is optional. */ }
        return submittedPreviewNotes.get(version.id) ?? null;
    }

    function rememberPreviewNotes(planId, snapshot) {
        if (!snapshot) return;
        submittedPreviewNotes.clear();
        submittedPreviewNotes.set(planId, snapshot);
        try {
            globalThis.sessionStorage.setItem("orderly.preview.plan-notes", JSON.stringify({ planId, snapshot }));
        } catch { /* The current tab still has the snapshot. */ }
    }

    function previewNotesChanged(version, batch = currentPreviewNoteBatch()) {
        if (!batch) return false;
        const previous = recordedPreviewNotes(version);
        return previous?.source === batch.source
            ? previous.signature !== batch.signature : batch.notes.length > 0;
    }

    function previewNoteRequest(draft, version = null) {
        const batch = currentPreviewNoteBatch();
        const changed = previewNotesChanged(version, batch);
        const notes = changed ? batch.notes : [];
        const request = preparePreviewAnnotationRequest(draft, notes, batch?.basis, Boolean(version && changed));
        const snapshot = batch ? { source: batch.source, signature: batch.signature } : recordedPreviewNotes(version);
        return { ...request, snapshot, concreteNotes: notes.some(({ comment }) => isConcreteModuleRequest(comment)) };
    }

    function savePreviewNotes() {
        if (!previewNoteSource) return;
        try {
            globalThis.sessionStorage.setItem("orderly.preview.notes:" + previewNoteSource, JSON.stringify(previewNotes));
        } catch { /* Keep the current preview usable when browser storage is unavailable. */ }
    }

    function setPreviewMarking(enabled) {
        previewMarking = enabled;
        previewGesture = null;
        if (!mirrorAnnotationUi) return;
        const { capture, selection, mode, markingHint } = mirrorAnnotationUi;
        mode.disabled = state.busy || state.planOperation;
        markingHint.textContent = "为这条批注拖出新选区";
        markingHint.hidden = !enabled || !previewNoteReselectId;
        capture.hidden = !enabled;
        selection.hidden = true;
        mode.setAttribute("aria-pressed", String(enabled));
    }

    function syncPreviewAnnotationBounds() {
        if (!mirrorAnnotationUi || !mirrorViewport) return;
        const { layer } = mirrorAnnotationUi;
        const outer = mirrorViewport.getBoundingClientRect();
        const inner = modulePreviewDraft() ? outer : mirror.current?.frame?.getBoundingClientRect();
        if (!inner) return;
        layer.style.left = inner.left - outer.left + "px";
        layer.style.top = inner.top - outer.top + "px";
        layer.style.width = inner.width + "px";
        layer.style.height = inner.height + "px";
        if (previewNoteEdit && !mirrorAnnotationUi.editor.hidden) {
            const { editor } = mirrorAnnotationUi;
            const position = previewNotePosition(outer, inner, previewNoteEdit.region, editor.offsetWidth, editor.offsetHeight);
            editor.style.left = position.left + "px";
            editor.style.top = position.top + "px";
        }
    }

    function syncPreviewAnnotations() {
        if (!mirrorAnnotationUi) return;
        const source = previewAnnotationSource();
        const { toolbar, layer, editor, dismiss } = mirrorAnnotationUi;
        if (source !== previewNoteSource) {
            previewNoteSource = source;
            previewNotes = readPreviewNotes(source);
            previewNoteEdit = null;
            previewNoteReselectId = null;
            setPreviewMarking(false);
        }
        const enlarged = mirrorViewport.matches(":modal");
        layer.hidden = !source;
        toolbar.hidden = !source || !enlarged;
        mirrorAnnotationUi.mode.disabled = state.busy || state.planOperation;
        editor.hidden = dismiss.hidden = !source || !enlarged || !previewNoteEdit;
        if (source) syncPreviewAnnotationBounds();
        drawPreviewNotes();
    }

    function placePreviewRegion(node, region) {
        for (const [property, value] of Object.entries({
            left: region.x, top: region.y, width: region.width, height: region.height
        })) node.style[property] = value * 100 + "%";
    }

    function drawPreviewNotes() {
        const { marks } = mirrorAnnotationUi;
        const rows = previewNotes.map((note, index) => {
            const item = make("div", "module-codegen-ui-preview-note" + (note.region.width ? " is-box" : ""));
            placePreviewRegion(item, note.region);
            const mark = make("button", "module-codegen-ui-preview-note-pin", String(index + 1));
            mark.type = "button";
            mark.title = note.comment;
            mark.setAttribute("aria-label", "批注 " + (index + 1) + "：" + note.comment);
            if (note.region.x > .85) mark.classList.add("is-right-edge");
            if (note.region.y > .85) mark.classList.add("is-bottom-edge");
            mark.addEventListener("click", () => {
                openEnlargedPreview();
                editPreviewNote(note);
            });
            item.append(mark);
            return item;
        });
        marks.replaceChildren(...rows);
        refreshPreviewNoteCards();
    }

    function buildPreviewNoteCards() {
        const holder = make("div", "module-codegen-ui-note-shelf");
        const trigger = button("查看批注 (0)", null, "module-codegen-ui-button is-small module-codegen-ui-note-shelf-trigger");
        trigger.setAttribute("aria-controls", "module-codegen-note-cards");
        const flyout = make("div", "module-codegen-ui-note-shelf-flyout");
        const cards = make("div", "module-codegen-ui-note-shelf-cards");
        cards.id = "module-codegen-note-cards";
        cards.setAttribute("aria-label", "预览批注列表");
        flyout.append(cards);
        holder.append(trigger, flyout);
        return holder;
    }

    function canChangePreviewNotes() {
        return Boolean(previewNoteSource && previewAnnotationSource() === previewNoteSource && !state.busy && !state.planOperation);
    }

    function refreshPreviewNoteCards() {
        const holder = root.querySelector(".module-codegen-ui-note-shelf");
        if (!holder) return;
        const trigger = holder.querySelector(".module-codegen-ui-note-shelf-trigger");
        const cards = holder.querySelector(".module-codegen-ui-note-shelf-cards");
        const key = JSON.stringify([previewNoteSource, previewNotes, state.busy, state.planOperation]);
        if (holder.noteRenderKey === key) return;
        holder.noteRenderKey = key;
        trigger.lastElementChild.textContent = "查看批注 (" + previewNotes.length + ")";
        const viewSource = previewNoteSource;
        const editable = canChangePreviewNotes();
        const usable = () => editable && viewSource === previewNoteSource && canChangePreviewNotes();
        const rows = previewNotes.map((note, index) => {
            const number = String(index + 1);
            const row = make("article", "module-codegen-ui-note-shelf-card");
            const numberLabel = make("span", "module-codegen-ui-note-shelf-number", number);
            const description = button(note.comment, null, "module-codegen-ui-note-shelf-text");
            description.title = "双击编辑批注 " + number;
            description.disabled = !editable;
            const actions = make("div", "module-codegen-ui-note-shelf-actions");
            const remove = button("×", null, "module-codegen-ui-button is-small");
            remove.setAttribute("aria-label", "删除批注 " + number);
            const reselect = button("重新选区", null, "module-codegen-ui-button is-small");
            reselect.setAttribute("aria-label", "为批注 " + number + " 重新选区");
            remove.disabled = reselect.disabled = !editable;
            actions.append(remove, reselect);
            row.append(numberLabel, description, actions);
            function beginEditing() {
                if (!usable() || !description.isConnected) return;
                const form = make("form", "module-codegen-ui-note-shelf-edit");
                const input = make("textarea", "module-codegen-ui-input");
                input.setAttribute("aria-label", "修改批注 " + number);
                input.value = note.comment;
                input.maxLength = 500;
                input.rows = 3;
                const save = button("确定", null, "module-codegen-ui-button is-small");
                save.type = "submit";
                form.append(input, save);
                description.replaceWith(form);
                input.focus();
                input.select();
                input.addEventListener("keydown", (event) => {
                    if (event.key === "Escape" && !event.isComposing && event.keyCode !== 229) {
                        event.preventDefault();
                        form.replaceWith(description);
                        description.focus();
                    } else if (isModuleSubmitKey(event)) {
                        event.preventDefault();
                        if (!event.repeat) form.requestSubmit(save);
                    }
                });
                form.addEventListener("submit", (event) => {
                    event.preventDefault();
                    const comment = input.value.trim();
                    if (!usable() || !comment) return;
                    previewNotes = previewNotes.map((item) => item.id === note.id ? { ...item, comment } : item);
                    savePreviewNotes();
                    trigger.focus();
                    drawPreviewNotes();
                });
            }
            description.addEventListener("dblclick", beginEditing);
            description.addEventListener("keydown", (event) => {
                if (event.key === "Enter" && !event.isComposing) {
                    event.preventDefault();
                    beginEditing();
                }
            });
            remove.addEventListener("click", () => {
                if (!usable()) return;
                previewNotes = previewNotes.filter((item) => item.id !== note.id);
                savePreviewNotes();
                trigger.focus();
                drawPreviewNotes();
            });
            reselect.addEventListener("click", () => {
                if (!usable()) return;
                openEnlargedPreview();
                if (!mirrorViewport?.matches(":modal") || !usable()) return;
                previewNoteEdit = null;
                syncPreviewAnnotations();
                previewNoteReselectId = note.id;
                setPreviewMarking(true);
                mirrorAnnotationUi.capture.focus({ preventScroll: true });
            });
            return row;
        });
        cards.replaceChildren(...(rows.length ? rows
            : [make("p", "module-codegen-ui-empty-small", "当前预览没有批注。可在放大预览中添加。")]));
    }

    function editPreviewNote(note) {
        if (!previewNoteSource) return;
        if (state.busy || state.planOperation || !mirrorViewport?.matches(":modal")) return;
        setPreviewMarking(false);
        previewNoteReselectId = null;
        previewNoteEdit = note;
        const { editor, input, remove, dismiss, selection } = mirrorAnnotationUi;
        placePreviewRegion(selection, note.region);
        selection.hidden = false;
        selection.classList.toggle("is-point", !note.region.width);
        editor.hidden = dismiss.hidden = false;
        input.value = note.comment ?? "";
        remove.hidden = !note.id;
        syncPreviewAnnotationBounds();
        input.focus({ preventScroll: true });
    }

    function buildPreviewAnnotationUi() {
        const layer = make("div", "module-codegen-ui-preview-annotations");
        const marks = make("div", "module-codegen-ui-preview-note-marks");
        const capture = make("button", "module-codegen-ui-preview-note-capture");
        capture.type = "button";
        capture.setAttribute("aria-label", "点击定位或拖动框选；用键盘可在预览中心添加批注");
        capture.hidden = true;
        const selection = make("span", "module-codegen-ui-preview-note-selection");
        selection.hidden = true;
        layer.append(marks, capture, selection);

        const toolbar = make("div", "module-codegen-ui-preview-note-toolbar");
        toolbar.hidden = true;
        const mode = button("批注", "file", "module-codegen-ui-button is-small");
        mode.setAttribute("aria-pressed", "false");
        mode.title = "在预览上点击或拖框，添加本地批注";
        const markingHint = make("span", "module-codegen-ui-empty-small");
        markingHint.setAttribute("role", "status");
        markingHint.hidden = true;
        toolbar.append(mode, markingHint);

        const dismiss = make("div", "module-codegen-ui-preview-note-dismiss");
        dismiss.hidden = true;
        dismiss.setAttribute("aria-hidden", "true");
        const editor = make("form", "module-codegen-ui-preview-note-editor");
        editor.hidden = true;
        const label = make("label", "module-codegen-ui-label", "批注内容");
        const input = make("textarea", "module-codegen-ui-input");
        input.maxLength = 500;
        input.rows = 3;
        input.placeholder = "比如：把这个按钮移到右侧";
        label.append(input);
        const actions = make("div", "module-codegen-ui-inline-actions");
        const save = button("确定", "check-plain", "module-codegen-ui-button is-small is-primary");
        save.type = "submit";
        const remove = button("删除批注", "trash", "module-codegen-ui-button is-small");
        actions.append(save, remove);
        editor.append(label, actions);

        const closeEditor = () => {
            previewNoteEdit = null;
            editor.hidden = dismiss.hidden = true;
            selection.hidden = true;
            mode.focus({ preventScroll: true });
        };
        const begin = (region) => {
            if (!region || previewAnnotationSource() !== previewNoteSource || state.busy || state.planOperation) return;
            if (previewNoteReselectId) {
                if (!region.width || !region.height) return; // Only a completed drag replaces an existing region.
                previewNotes = updatePreviewNoteRegion(previewNotes, previewNoteReselectId, region);
                previewNoteReselectId = null;
                savePreviewNotes();
                setPreviewMarking(false);
                drawPreviewNotes();
                mode.focus({ preventScroll: true });
            } else if (previewNotes.length < 30) {
                editPreviewNote({ region, comment: "" });
            } else notify("最多保存 30 条预览批注。", { error: true });
        };
        mode.addEventListener("click", () => {
            if (previewNoteEdit) closeEditor();
            previewNoteReselectId = null;
            setPreviewMarking(!previewMarking);
            if (previewMarking) capture.focus({ preventScroll: true });
        });
        editor.addEventListener("submit", (event) => {
            event.preventDefault();
            const comment = input.value.trim();
            if (!previewNoteEdit || !comment || previewAnnotationSource() !== previewNoteSource) return;
            const id = previewNoteEdit.id;
            const note = { ...previewNoteEdit, id: id ?? globalThis.crypto.randomUUID(), comment };
            previewNotes = id ? previewNotes.map((item) => item.id === id ? note : item) : [...previewNotes, note];
            savePreviewNotes();
            closeEditor();
            drawPreviewNotes();
        });
        dismiss.addEventListener("click", closeEditor);
        editor.addEventListener("focusout", (event) => {
            if (previewNoteEdit && event.relatedTarget && !editor.contains(event.relatedTarget)) closeEditor();
        });
        let composing = false;
        input.addEventListener("compositionstart", () => { composing = true; });
        input.addEventListener("compositionend", () => { composing = false; });
        input.addEventListener("keydown", (event) => {
            if (composing || !isModuleSubmitKey(event)) return;
            event.preventDefault();
            if (!event.repeat) editor.requestSubmit(save);
        });
        remove.addEventListener("click", () => {
            const id = previewNoteEdit?.id;
            if (!id || previewAnnotationSource() !== previewNoteSource) return;
            previewNotes = previewNotes.filter((note) => note.id !== id);
            savePreviewNotes();
            closeEditor();
            drawPreviewNotes();
        });
        const point = (event) => ({ x: event.clientX, y: event.clientY });
        capture.addEventListener("pointerdown", (event) => {
            if (!previewMarking || !event.isPrimary || event.button !== 0) return;
            previewGesture = { start: point(event), id: event.pointerId, source: previewNoteSource };
            capture.setPointerCapture(event.pointerId);
        });
        capture.addEventListener("pointermove", (event) => {
            if (previewGesture?.id !== event.pointerId) return;
            const region = previewAnnotationRegion(layer.getBoundingClientRect(), previewGesture.start, point(event));
            if (!region) return;
            selection.classList.remove("is-point");
            selection.hidden = !region.width;
            placePreviewRegion(selection, region);
        });
        capture.addEventListener("pointerup", (event) => {
            if (previewGesture?.id !== event.pointerId) return;
            const { start, source } = previewGesture;
            previewGesture = null;
            selection.hidden = true;
            if (source === previewAnnotationSource()) begin(previewAnnotationRegion(layer.getBoundingClientRect(), start, point(event)));
        });
        capture.addEventListener("pointercancel", () => {
            previewGesture = null;
            selection.hidden = true;
        });
        capture.addEventListener("click", (event) => {
            if (event.detail === 0 && previewMarking) begin({ x: .5, y: .5, width: 0, height: 0 });
        });
        return { layer, toolbar, editor, dismiss, capture, marks, mode, selection, markingHint, input, remove };
    }

    function buildPlanHistory() {
        const history = make("section", "module-codegen-ui-plan-history");
        history.append(make("strong", "", "历史计划版本"));
        const versions = listOf(state.planBook?.versions).filter((version) => version.id !== state.planBook.activePlanId);
        if (!versions.length) history.append(make("p", "module-codegen-ui-empty", "暂无历史计划。"));
        for (const version of versions) {
            const entry = make("details", "module-codegen-ui-plan-history-entry");
            const label = version.prompt || version.draft || "归档计划";
            const date = typeof context.formatDate === "function" ? context.formatDate(version.createdAt) : version.createdAt;
            const title = make("summary", "");
            const chevron = icon("arrow", 14);
            chevron.setAttribute("aria-hidden", "true");
            title.append(chevron, make("span", "", `${date} · ${label}`));
            entry.append(title);
            for (const [index, item] of listOf(version.plan).entries()) {
                const review = listOf(version.reviews).find((note) => note.index === index);
                entry.append(make("strong", "", `${index + 1}. ${item.title}${review?.rejected ? "（已否定）" : ""}`),
                    make("p", "", item.detail));
                if (review?.comment) entry.append(make("p", "", `批注：${review.comment}`));
            }
            if (version.draft) entry.append(make("p", "", `未提交需求：${version.draft}`));
            for (const attachment of listOf(version.attachments)) {
                const file = make("details", "");
                file.append(make("summary", "", attachment.name), make("pre", "", attachment.content));
                entry.append(file);
            }
            history.append(entry);
        }
        return history;
    }

    function buildRevisionPanel() {
        const panel = make("section", "module-codegen-ui-revision-panel");
        const head = make("header", "module-codegen-ui-panel-head");
        const session = state.session;
        head.append(
            make("strong", "", "版本与步骤"),
            make(
                "span",
                "",
                state.sessionLoading
                    ? "读取记录中"
                    : session ? `${session.steps.length} 步 · ${session.status}` : "无记录"
            )
        );
        const body = make("div", "module-codegen-ui-revision-body");
        body.append(buildPlanHistory());
        const versions = moduleCandidateVersions(state.moduleSessions, state.moduleTarget || session?.moduleId);
        if (versions.length) {
            const history = make("div", "module-codegen-ui-version-list is-candidate-history");
            history.append(make("span", "module-codegen-ui-label", "候选版本"));
            const currentId = state.sourceSessionId || session?.sessionId;
            const currentNumber = versions.find((entry) => entry.sessionId === currentId)?.number;
            for (const version of versions) {
                const row = make("div", "module-codegen-ui-step-row");
                const copy = make("div", "module-codegen-ui-step-copy");
                const date = sessionTimestamp(version.createdAt)
                    ? new Date(version.createdAt).toLocaleString() : version.sessionId.slice(0, 8);
                copy.append(make("strong", "", "V" + version.number), make("span", "", date));
                row.append(copy);
                if (version.sessionId === currentId) {
                    row.setAttribute("aria-current", "true");
                    row.append(make("span", "module-codegen-ui-version-chip",
                        version.status === "APPLIED" ? "已应用 · 当前记录"
                            : version.selectable ? "当前版本" : "当前记录 · 不可回退"));
                } else if (version.status === "APPLIED") {
                    row.append(make("span", "module-codegen-ui-version-chip", "已应用"));
                } else if (!version.selectable) {
                    row.append(make("span", "module-codegen-ui-version-chip",
                        candidateBuilding.has(version.buildStatus) ? "重建中" : "不可回退"));
                } else {
                    const label = currentNumber && version.number < currentNumber ? "回退到此版本" : "切换到此版本";
                    const select = button(label, "route", "module-codegen-ui-button is-small");
                    select.setAttribute("aria-label", label + " V" + version.number);
                    select.disabled = state.busy || state.planOperation || state.sessionLoading || state.readingAttachments;
                    select.addEventListener("click", () => void selectModuleCandidateVersion(version));
                    row.append(select);
                }
                history.append(row);
            }
            body.append(history);
        }
        if (state.sessionLoading) {
            body.append(make("p", "module-codegen-ui-empty", "正在恢复最近一次生成步骤…"));
        } else if (!session) {
            body.append(
                make("p", "module-codegen-ui-empty", "尚无候选版本或生成步骤记录。"),
                make("p", "module-codegen-ui-empty-small",
                    "步骤只用于查看；回退以完整候选版本为单位。")
            );
        } else {
            const summary = make("div", "module-codegen-ui-build-summary");
            summary.append(
                make("strong", "", `构建：${session.buildStatus}`),
                make("span", "", session.buildMessage || "等待宿主返回构建结果"),
                make("small", "", session.summary)
            );
            body.append(summary);

            const actions = make("div", "module-codegen-ui-inline-actions");
            if (session.status === "GENERATED") {
                const previewAction = codegenPreviewAction(session);
                if (previewAction.kind === "open") actions.append(previewLink(previewAction.url, previewAction.label));
            }
            const rebuildButton = button(
                "重新构建",
                "spark",
                "module-codegen-ui-button is-small"
            );
            rebuildButton.disabled = state.busy
                || session.status === "APPLIED"
                || session.steps.every((step) => step.status === "ROLLED_BACK");
            rebuildButton.addEventListener("click", rebuildCandidate);
            actions.append(rebuildButton);
            body.append(actions);

            const list = make("div", "module-codegen-ui-step-list");
            session.steps.forEach((step) => {
                const details = make("details", "module-codegen-ui-version-step");
                const row = make("summary", "module-codegen-ui-step-row");
                const copy = make("div", "module-codegen-ui-step-copy");
                copy.append(
                    make("strong", "", step.title),
                    make("span", "", `${step.path} · ${step.bytes} B`)
                );
                const status = make(
                    "span",
                    `module-codegen-ui-step-status is-${step.status.toLowerCase()}`
                );
                status.textContent = step.status;
                row.append(copy, status);
                const fullPath = make("p", "", step.path);
                details.append(row, fullPath);
                list.append(details);
            });
            body.append(list);

            if (session.versions.length) {
                const history = make("div", "module-codegen-ui-version-list");
                history.append(make("span", "module-codegen-ui-label", "正式版本记录"));
                session.versions.slice(0, 5).forEach((version) => {
                    history.append(make(
                        "span",
                        "module-codegen-ui-version-chip",
                        `${version.status} · ${version.versionId.slice(0, 8)}`
                    ));
                });
                body.append(history);
            }
        }
        panel.append(head, body);
        return panel;
    }

    function buildModuleClarification(awaiting) {
        if (!awaiting) return null;
        const question = make("div", "module-codegen-ui-clarification");
        question.dataset.task = awaiting.taskId;
        const message = make("p", "", awaiting.question);
        message.id = "module-codegen-clarification-question";
        message.tabIndex = 0;
        question.append(message);
        const cancel = button("取消", null, "module-codegen-ui-button is-small");
        cancel.addEventListener("click", () => {
            if (state.generation !== awaiting || state.busy) return;
            awaiting.dismissedQuestion = true;
            forgetGenerationResume(awaiting);
            void request(`/api/codegen/tasks/${encodeURIComponent(awaiting.taskId)}/cancel`, {
                method: "POST", action: "stop-codegen", signal: AbortSignal.timeout(8000)
            }).catch(() => { /* The discarded question cannot be answered from the composer. */ });
            if (awaiting.originalAttachments?.length && !state.attachments.length) {
                state.attachments = awaiting.originalAttachments;
            }
            render();
            root.querySelector(".module-codegen-ui-module-entry")?.focus();
        });
        question.append(cancel);
        return question;
    }

    function buildModulePreviewPanel(awaiting) {
        const panel = make("section", "module-codegen-ui-preview-panel");
        const head = make("header", "module-codegen-ui-panel-head");
        head.append(make("strong", "", "预览"));
        const body = make("div", "module-codegen-ui-preview-panel-body");
        const viewport = make("dialog", "module-codegen-ui-preview-viewport");
        viewport.setAttribute("open", "");
        viewport.setAttribute("aria-label", "模块预览");
        const expand = make("button", "module-codegen-ui-preview-expand");
        expand.type = "button";
        expand.title = "点击放大预览";
        expand.setAttribute("aria-label", "放大预览");
        expand.setAttribute("aria-haspopup", "dialog");
        expand.setAttribute("aria-expanded", "false");
        expand.addEventListener("click", openEnlargedPreview);
        viewport.addEventListener("cancel", (event) => {
            event.preventDefault();
            closeEnlargedPreview();
        });
        const exit = button("退出放大", "close", "module-codegen-ui-button is-small module-codegen-ui-preview-exit");
        exit.autofocus = true;
        exit.addEventListener("click", () => closeEnlargedPreview());
        const draft = make("div", "module-codegen-ui-mirror-draft");
        const frames = make("div", "module-codegen-ui-mirror-frames");
        const status = make("div", "module-codegen-ui-mirror-status");
        const message = make("p", "module-codegen-ui-empty");
        message.setAttribute("role", "status");
        const frame = modulePreviewDraft();
        const task = state.generation?.mode === "module" ? state.generation : null;
        const target = moduleMirrorTarget();
        const failure = mirror.failed?.key === target?.key ? mirror.failed : null;
        const current = mirror.current?.moduleId === target?.moduleId ? mirror.current : null;
        const loading = target && current?.key !== target.key && !failure;
        expand.disabled = !current && !frame;
        const uncreated = !state.moduleTarget && !target && !frame;
        if (frame) {
            draft.append(buildModuleStagePreview(frame));
        } else if (uncreated) {
            const empty = make("div", "module-codegen-ui-uncreated");
            const symbol = icon("modules", 42);
            symbol.setAttribute("aria-hidden", "true");
            empty.append(symbol, make("strong", "", "模块尚未创建"));
            draft.append(empty);
        }
        draft.hidden = !frame && !uncreated;
        message.textContent = failure?.message
            || (loading ? (target.kind === "installed" ? "正在加载当前模块…" : "正在加载候选镜像…")
                : candidateBuilding.has(task?.session?.buildStatus) ? "候选构建中"
                    : frame ? (frame.stage === "STYLE" ? "样式预览" : "布局预览")
                        : task && !task.finishedAt ? "正在生成，等待阶段预览"
                            : current?.kind === "installed" ? "当前运行版本"
                                : current ? "候选镜像"
                                    : state.moduleTarget ? "当前目标暂无可预览版本。" : "");
        if (task?.error || task?.session?.buildStatus === "FAILED" || task?.noCandidate) {
            message.textContent = task.error || task.session?.buildMessage || task.message || "未生成新候选。";
            const usage = task.modelUsage;
            if (task.error && !usage?.live && !usage?.estimated && Number.isSafeInteger(usage?.completionTokens)) {
                const details = [`输出 ${usage.completionTokens.toLocaleString()} token`];
                if (Number.isSafeInteger(usage.reasoningTokens)) {
                    details.push(`其中推理 ${usage.reasoningTokens.toLocaleString()} token`);
                }
                message.textContent += "。" + details.join("，");
            }
            if (frame) message.textContent += " · 最后可用的阶段预览";
        }
        status.append(message);
        if (canApplyModulePreview(state.session, target, current)) {
            const apply = button("应用模块", "check", "module-codegen-ui-button is-primary is-small module-codegen-ui-preview-apply");
            apply.disabled = state.busy || state.planOperation;
            apply.addEventListener("click", () => {
                if (canApplyModulePreview(state.session, moduleMirrorTarget(), mirror.current)) void applyVersion();
            });
            status.append(apply);
        }
        if (task?.session?.buildStatus === "BUILDING" && task.session.buildMessage?.startsWith("自动修复：")) {
            message.textContent = task.session.buildMessage;
        }
        if (failure?.retryable) {
            const retry = make("button", "module-codegen-ui-button is-small", "重试镜像");
            retry.type = "button";
            retry.addEventListener("click", () => {
                mirror.failed = null;
                render();
            });
            status.append(retry);
        }
        viewport.append(draft, expand, frames, exit);
        body.append(viewport);
        panel.append(head, body, status);
        const clarification = buildModuleClarification(awaiting);
        if (clarification) panel.append(clarification);
        return panel;
    }

    function modelPopover(label, value, type) {
        const trigger = button(value, "", "module-codegen-ui-button is-small module-codegen-ui-model-trigger");
        const caption = trigger.lastElementChild;
        const chevron = make("span", "", "⌃");
        chevron.setAttribute("aria-hidden", "true");
        trigger.append(chevron);
        trigger.setAttribute("aria-label", label);
        trigger.setAttribute("aria-controls", "module-codegen-picker-" + type);
        trigger.setAttribute("aria-expanded", "false");
        trigger.disabled = state.busy;
        const panel = make("div", "module-codegen-ui-model-popover is-" + type);
        panel.id = "module-codegen-picker-" + type;
        panel.setAttribute("popover", "auto");
        panel.setAttribute("aria-label", label);
        panel.setAttribute("role", "group");

        const position = () => {
            const rect = trigger.getBoundingClientRect();
            const width = Math.min(panel.offsetWidth, document.documentElement.clientWidth - 16);
            panel.style.left = Math.max(8, Math.min(rect.left, document.documentElement.clientWidth - width - 8)) + "px";
            panel.style.bottom = Math.max(8, document.documentElement.clientHeight - rect.top + 6) + "px";
            panel.style.maxHeight = Math.max(0, rect.top - 14) + "px";
        };
        trigger.addEventListener("click", () => {
            if (panel.matches(":popover-open")) {
                panel.hidePopover();
            } else {
                panel.showPopover({ source: trigger });
                position();
                panel.dispatchEvent(new Event("codegen-picker-open"));
            }
        });
        panel.addEventListener("toggle", (event) => {
            trigger.setAttribute("aria-expanded", String(event.newState === "open"));
        });
        panel.addEventListener("keydown", (event) => {
            if (event.key === "Escape") trigger.focus();
        });
        return { trigger, panel, caption };
    }

    function buildModuleModelOptions() {
        const settings = state.modelSettings;
        const options = make("div", "module-codegen-ui-module-toolbar module-codegen-ui-module-options");
        const source = state.modelSource;
        const registeredKey = source + ":" + (settings?.baseUrl ?? "");
        const registered = registeredModels.get(registeredKey) ?? new Map();
        const selectedId = () => state.selectedModel || settings?.model;
        const model = modelPopover("模型选择", moduleModelLabel(source, selectedId(), settings?.configured), "models");
        const effort = modelPopover("思考强度", settings?.configured
            ? "思考强度 · " + effortLabels.get(state.reasoningEffort) : "未接入模型", "effort");
        if (!settings?.configured) {
            model.trigger.disabled = true;
            effort.trigger.disabled = true;
        }
        options.append(model.trigger, model.panel, effort.trigger, effort.panel);

        function action(label, callback, selected) {
            const item = make("button", "module-codegen-ui-model-option", label);
            item.type = "button";
            if (selected !== undefined) item.setAttribute("aria-pressed", String(selected));
            item.addEventListener("click", callback);
            return item;
        }

        function modelOption(id, isDefault) {
            return action(isDefault ? id + "（服务默认）" : id, () => {
                const chosen = isDefault ? "" : id;
                if (chosen !== state.selectedModel) {
                    state.selectedModel = chosen;
                    state.reasoningEffort = "";
                }
                model.panel.hidePopover();
                render();
                root.querySelector('[aria-label="模型选择"]')?.focus();
            }, id === selectedId());
        }

        function catalogMessage(panel, message) {
            panel.replaceChildren(make("p", "module-codegen-ui-model-note", message));
        }

        function fillModels() {
            if (!settings?.configured) {
                catalogMessage(model.panel, "请在模组设置中连接模型服务。");
                return;
            }
            if (settings.mode === "CUSTOM") {
                model.panel.replaceChildren(modelOption(settings.model, true));
                for (const id of registered.keys()) {
                    if (id !== settings.model) model.panel.append(modelOption(id, false));
                }
                model.panel.append(action("登记模型", () => {
                    model.panel.hidePopover();
                    openModelRegistration(settings, registered, registeredKey);
                }));
                return;
            }
            const catalog = state.modelCatalog;
            if (catalog?.error) {
                catalogMessage(model.panel, catalog.error);
                model.panel.append(action("重试", () => void loadCatalog()));
                return;
            }
            if (!catalog?.models) {
                catalogMessage(model.panel, "正在读取 DeepSeek 模型列表…");
                return;
            }
            model.panel.replaceChildren();
            for (const { id } of catalog.models) model.panel.append(modelOption(id, id === settings.model));
            if (!catalog.models.length) catalogMessage(model.panel, "当前 API 未返回可用模型。");
            model.panel.append(action("刷新模型列表", () => void loadCatalog()));
        }

        function fillEffort() {
            const catalog = state.modelCatalog;
            const levels = settings?.mode === "CUSTOM"
                ? (registered.get(selectedId()) === true ? ["low", "medium", "high"] : [])
                : catalog?.models?.find(({ id }) => id === selectedId())?.reasoningEfforts ?? [];
            if (!levels.length) {
                if (!settings?.configured) catalogMessage(effort.panel, "请先连接模型服务。");
                else if (settings.mode === "DEEPSEEK" && !catalog?.models) {
                    catalogMessage(effort.panel, catalog?.error || "正在读取模型支持的思考档位…");
                    if (catalog?.error) effort.panel.append(action("重试", () => void loadCatalog()));
                } else {
                    catalogMessage(effort.panel, "当前模型没有可调节的思考档位，使用服务默认。");
                }
                return;
            }
            const stops = ["", ...levels];
            const slider = make("input", "module-codegen-ui-effort-slider");
            slider.type = "range";
            slider.min = "0";
            slider.max = String(stops.length - 1);
            slider.step = "1";
            slider.value = String(Math.max(0, stops.indexOf(state.reasoningEffort)));
            slider.setAttribute("aria-label", "思考强度档位");
            const labels = make("div", "module-codegen-ui-effort-stops");
            const update = () => {
                state.reasoningEffort = stops[Number(slider.value)];
                const label = effortLabels.get(state.reasoningEffort);
                slider.setAttribute("aria-valuetext", label);
                effort.caption.textContent = "思考强度 · " + label;
                for (const [index, item] of [...labels.children].entries()) {
                    item.setAttribute("aria-pressed", String(index === Number(slider.value)));
                }
            };
            for (const [index, level] of stops.entries()) {
                labels.append(action(effortLabels.get(level), () => {
                    slider.value = String(index);
                    update();
                }));
            }
            slider.addEventListener("input", update);
            effort.panel.replaceChildren(slider, labels);
            update();
        }

        async function loadCatalog() {
            if (state.modelSource !== source || state.modelSettings?.settingsVersion !== settings.settingsVersion) return;
            if (state.modelCatalog?.loading) return;
            const pending = { loading: true };
            state.modelCatalog = pending;
            fillModels();
            fillEffort();
            try {
                const catalog = await request(modelCatalogPath(source));
                if (state.modelCatalog !== pending) return;
                if (catalog.settingsVersion !== settings.settingsVersion) {
                    await refreshModelState();
                    return;
                }
                state.modelCatalog = catalog;
                const activeId = state.selectedModel || settings.model;
                const active = catalog.models.find(({ id }) => id === activeId);
                const invalidModel = !active && state.selectedModel;
                const invalidEffort = state.reasoningEffort && !active?.reasoningEfforts.includes(state.reasoningEffort);
                if (invalidModel) state.selectedModel = "";
                if (invalidEffort) state.reasoningEffort = "";
                if (invalidModel || invalidEffort) {
                    notify("原选项已不可用，已恢复服务默认，请重新确认。");
                }
                if (activeId !== (state.selectedModel || settings.model)) {
                    model.caption.textContent = moduleModelLabel(source, settings.model, true);
                }
                effort.caption.textContent = "思考强度 · " + effortLabels.get(state.reasoningEffort);
            } catch (error) {
                if (state.modelCatalog !== pending) return;
                state.modelCatalog = { error: error.message || "无法读取模型列表。" };
            }
            if (!options.isConnected) {
                if (root.isConnected) render();
                return;
            }
            fillModels();
            fillEffort();
        }

        model.panel.addEventListener("codegen-picker-open", () => {
            fillModels();
            if (settings?.configured && settings.mode === "DEEPSEEK" && !state.modelCatalog) void loadCatalog();
        });
        effort.panel.addEventListener("codegen-picker-open", () => {
            fillEffort();
            if (settings?.configured && settings.mode === "DEEPSEEK" && !state.modelCatalog) void loadCatalog();
            effort.panel.querySelector("input")?.focus();
        });
        return options;
    }

    function openModelRegistration(settings, models, registeredKey) {
        const dialog = make("dialog", "module-codegen-ui-api-dialog");
        const form = make("form", "module-codegen-ui-api-dialog-form");
        const id = make("input", "module-codegen-ui-input");
        id.required = true;
        id.maxLength = 128;
        id.setAttribute("aria-label", "模型标识");
        id.placeholder = "模型标识";
        id.addEventListener("input", () => id.setCustomValidity(""));
        const capability = make("label", "");
        const supportsEffort = make("input", "");
        supportsEffort.type = "checkbox";
        capability.append(supportsEffort, "我已确认该模型支持 reasoning_effort");
        form.append(make("h2", "", "登记当前服务的模型"), id, capability);
        const actions = make("footer", "module-codegen-ui-api-dialog-actions");
        const cancel = make("button", "module-codegen-ui-button", "取消");
        cancel.type = "button";
        cancel.addEventListener("click", () => dialog.close());
        const submit = make("button", "module-codegen-ui-button is-primary", "登记");
        submit.type = "submit";
        actions.append(cancel, submit);
        form.append(actions);
        form.addEventListener("submit", (event) => {
            event.preventDefault();
            if (!modelIdPattern.test(id.value)) {
                id.setCustomValidity("请输入有效的模型标识。");
                id.reportValidity();
                return;
            }
            models.set(id.value, supportsEffort.checked);
            registeredModels.set(registeredKey, models);
            state.selectedModel = id.value === settings.model ? "" : id.value;
            state.reasoningEffort = "";
            dialog.close();
            render();
        });
        dialog.addEventListener("close", () => dialog.remove(), { once: true });
        dialog.append(form);
        root.append(dialog);
        dialog.showModal();
    }

    async function readModuleAttachments(files) {
        if (!files.length || state.busy || state.readingAttachments) return;
        state.readingAttachments = true;
        render();
        try {
            const combined = [...state.attachments];
            if (combined.length + files.length > 3) throw new Error("最多可添加 3 份附件。");
            for (const file of files) {
                if (file.size > 24000 || file.name.length > 128 || !/\.(txt|md|json)$/i.test(file.name)) {
                    throw new Error("请选择不超过 24000 字节的 .txt、.md 或 .json 文件。");
                }
                const content = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
                if (!content.trim() || content.length > 8000 || content.includes("\0")) {
                    throw new Error("每份附件须为非空文本，最多 8000 字符。");
                }
                if (/\.json$/i.test(file.name)) JSON.parse(content);
                combined.push({ name: file.name, content });
            }
            if (combined.reduce((total, file) => total + file.content.length, 0) > 16000) {
                throw new Error("附件正文合计不能超过 16000 字符。");
            }
            state.attachments = combined;
            state.status = "";
        } catch (error) {
            state.status = error instanceof SyntaxError ? "JSON 附件的格式无效。"
                : error instanceof TypeError ? "附件必须使用 UTF-8 编码。" : error.message;
        } finally {
            state.readingAttachments = false;
            if (root.isConnected) render();
        }
    }

    function confirmAttachments(attachments, settings, source, model) {
        return new Promise((resolve) => {
            const dialog = make("dialog", "module-codegen-ui-api-dialog");
            const body = make("div", "module-codegen-ui-api-dialog-form module-codegen-ui-attachment-review");
            body.append(make("h2", "", "确认发送附件正文"), make("p", "",
                `以下正文将发送至 ${settings?.baseUrl ?? ""}（${moduleModelLabel(source, model, true)}）。`));
            for (const file of attachments) {
                body.append(make("strong", "", file.name), make("pre", "", file.content));
            }
            const actions = make("footer", "module-codegen-ui-api-dialog-actions");
            for (const [value, title] of [["cancel", "取消"], ["send", "确认发送并生成"]]) {
                const action = make("button", "module-codegen-ui-button", title);
                action.type = "button";
                action.addEventListener("click", () => dialog.close(value));
                actions.append(action);
            }
            body.append(actions);
            dialog.addEventListener("close", () => {
                dialog.remove();
                resolve(dialog.returnValue === "send");
            }, { once: true });
            dialog.append(body);
            root.append(dialog);
            dialog.showModal();
        });
    }

    async function refreshPlanBook() {
        const read = ++state.planRead;
        try {
            const book = await request("/api/codegen/plans", { signal: AbortSignal.timeout(8000) });
            if (!root.isConnected || read !== state.planRead) return false;
            state.planBook = book;
            state.planReadError = "";
            return true;
        } catch (error) {
            if (root.isConnected && read === state.planRead) state.planReadError = error.message;
            return false;
        }
    }

    function activePlanVersion() {
        return currentCodegenPlan(state.planBook, state.moduleTarget, state.sourceSessionId);
    }

    function planHasRejectedSteps(version) {
        return listOf(version?.reviews).some((review) => review.rejected);
    }

    function hasUnsavedPlanComments(version) {
        return listOf(version?.plan).some((_, index) => state.planCommentDrafts.has(`${version.id}:${index}`));
    }

    function buildablePlan(version, task) {
        if (!version) return null;
        if (task?.planTaskId === version.id) return task;
        return {
            mode: "module",
            taskId: version.id,
            planTaskId: version.id,
            prompt: version.prompt,
            planning: true,
            finishedAt: 1,
            moduleTarget: state.moduleTarget,
            sourceSessionId: state.sourceSessionId,
            plan: version.plan
        };
    }

    async function updatePlanReview(version, index, comment, rejected) {
        if (state.busy || state.planOperation || activePlanVersion()?.id !== version.id) return;
        state.planOperation = true;
        ++state.planRead;
        render();
        try {
            state.planBook = await request(`/api/codegen/plans/${encodeURIComponent(version.id)}/review`, {
                method: "PUT", action: "review-codegen-plan", body: { index, comment, rejected },
                signal: AbortSignal.timeout(8000)
            });
            state.planReadError = "";
            const key = `${version.id}:${index}`;
            if (state.planCommentDrafts.get(key) === comment) state.planCommentDrafts.delete(key);
        } catch (error) {
            notify(error.message, { error: true });
            await refreshPlanBook();
        } finally {
            state.planOperation = false;
            if (root.isConnected) render();
        }
    }

    async function reviseModulePlan(version, { buildAfterPlan = false } = {}) {
        if (state.busy || state.planOperation || activePlanVersion()?.id !== version.id) return;
        if (hasUnsavedPlanComments(version)) {
            notify("请先保存步骤批注。", { error: true });
            render();
            return;
        }
        const notesChanged = previewNotesChanged(version);
        const draft = buildAfterPlan && isStartBuildCommand(state.modulePrompt) ? "" : state.modulePrompt;
        const previewRequest = previewNoteRequest(draft, version);
        if (previewRequest.excess) {
            notify("需求和批注合计超过 8,000 字符，请缩短后再提交。", { error: true });
            render();
            return;
        }
        if (!notesChanged && (text(draft) || !listOf(version.reviews).length) && !isConcreteModuleRequest(draft)) {
            notify("请说明要改什么，或保存具体的步骤批注。", { error: true });
            render();
            return;
        }
        const task = {
            mode: "module",
            taskId: globalThis.crypto.randomUUID(),
            moduleTarget: state.moduleTarget,
            sourceSessionId: state.sourceSessionId,
            planning: true,
            prompt: version.prompt || "",
            buildAfterPlan,
            previewNotesSnapshot: previewRequest.snapshot,
            submittedDraft: state.modulePrompt,
            stage: "PREPARING",
            startedAt: Date.now(),
            submitting: true
        };
        state.busy = true;
        state.generationView = "plan";
        state.moduleSideView = "progress";
        state.status = "";
        latestGeneration = state.generation = task;
        render();
        const path = `/api/codegen/plans/${encodeURIComponent(version.id)}/revise`;
        const options = {
            method: "POST", action: "generate-codegen", taskId: task.taskId,
            body: planRevisionBody(previewRequest.draft)
        };
        try {
            try {
                await request(path, { ...options, signal: AbortSignal.timeout(8000) });
            } catch (error) {
                if (!retryableGenerationError(error)) throw error;
                await request(path, { ...options, signal: AbortSignal.timeout(8000) });
            }
        } catch (error) {
            if (retryableGenerationError(error)) task.reconnecting = true;
            else {
                task.error = error.message;
                finishGeneration(task, task.error);
            }
        } finally {
            task.submitting = false;
            if (!task.finishedAt) {
                saveGenerationResume(task);
                pollGeneration(task);
            }
            if (root.isConnected && state.generation === task) render();
        }
    }

    async function answerModuleQuestion(parent) {
        const answer = text(parent.answer);
        if (!answer || state.busy || state.generation !== parent || !parent.question) return;
        const task = {
            taskId: globalThis.crypto.randomUUID(), mode: "module", planning: parent.planning,
            buildAfterPlan: parent.buildAfterPlan === true,
            previewNotesSnapshot: parent.previewNotesSnapshot,
            moduleTarget: parent.moduleTarget, sourceSessionId: parent.sourceSessionId, prompt: parent.prompt,
            submittedDraft: parent.submittedDraft, originalAttachments: parent.originalAttachments,
            stage: "PREPARING", startedAt: Date.now(), submitting: true
        };
        state.busy = true;
        latestGeneration = state.generation = task;
        render();
        const path = `/api/codegen/tasks/${encodeURIComponent(parent.taskId)}/answer`;
        const submit = () => request(path, {
            method: "POST", action: "generate-codegen", taskId: task.taskId, body: { answer },
            signal: AbortSignal.timeout(8000)
        });
        try {
            try { await submit(); } catch (error) {
                if (!retryableGenerationError(error)) throw error;
                await submit();
            }
        } catch (error) {
            if (retryableGenerationError(error)) task.reconnecting = true;
            else {
                state.busy = false;
                latestGeneration = state.generation = parent;
                if (error.status === 409) parent.question = "";
                notify(error.message, { error: true });
                render();
                return;
            }
        } finally {
            task.submitting = false;
        }
        saveGenerationResume(task);
        pollGeneration(task);
        if (root.isConnected && state.generation === task) render();
    }

    async function clearModulePlan(version) {
        if (state.busy || state.planOperation || state.readingAttachments
                || (activePlanVersion()?.id ?? "") !== (version?.id ?? "")) return;
        if (hasUnsavedPlanComments(version)) {
            notify("请先保存步骤批注，再清空计划。", { error: true });
            render();
            return;
        }
        state.planOperation = true;
        ++state.planRead;
        render();
        try {
            const book = await request("/api/codegen/plans/clear", {
                method: "POST", action: "clear-codegen-plan", signal: AbortSignal.timeout(8000),
                body: planClearBody(version, state.modulePrompt, state.attachments)
            });
            state.planBook = book;
            state.planReadError = "";
            state.modulePrompt = "";
            state.attachments = [];
            state.planCommentEditors.clear();
            state.planCommentDrafts.clear();
            state.planClearOpen = false;
            state.generationView = "plan";
            state.moduleSideView = "progress";
            if (moduleGenerationTask()) latestGeneration = state.generation = null;
            notify("计划上下文已归档。");
        } catch (error) {
            notify(error.message, { error: true });
            await refreshPlanBook();
        } finally {
            state.planOperation = false;
            if (root.isConnected) {
                render();
                root.querySelector(".module-codegen-ui-module-entry")?.focus({ preventScroll: true });
            }
        }
    }

    function moduleGenerationTask() {
        const task = state.generation;
        if (task?.mode !== "module") return null;
        return (task.moduleTarget === state.moduleTarget && (task.sourceSessionId ?? "") === state.sourceSessionId)
            || (task.finishedAt && task.sessionId && task.sessionId === state.sourceSessionId) ? task : null;
    }

    function reportStatusIcon(status, label) {
        const holder = make("span", `module-codegen-ui-report-status is-${status}`);
        holder.setAttribute("role", "img");
        holder.setAttribute("aria-label", label);
        holder.title = label;
        if (status === "passed" || status === "failed") holder.append(icon(status === "passed" ? "check" : "close", 15));
        return holder;
    }

    function buildModuleProgressReport() {
        const report = make("section", "module-codegen-ui-module-report");
        report.append(make("strong", "", "AI 进度报告"));
        const session = state.session;
        const task = moduleGenerationTask();
        const planRun = task?.planTaskId || task?.taskId;
        const active = activePlanVersion();
        const planVersion = !task?.planning || active?.id === planRun ? active : null;
        report.dataset.progressRun = (task?.planning ? planRun : planVersion?.id)
            || planRun || session?.sessionId || "";
        report.dataset.progressTask = task?.taskId || "";
        const list = make("ol", "module-codegen-ui-report-cards");
        const candidate = task ? task.session : session;
        const contractPaused = candidate?.buildStatus === "FAILED"
            && candidate.buildMessage?.startsWith("候选模块契约未通过校验：");
        const appendStage = (key, label, at, status) => {
            const row = make("li", "module-codegen-ui-report-card");
            row.dataset.progressEvent = key;
            row.dataset.reportRevision = JSON.stringify([label, at, status]);
            row.append(reportStatusIcon(status, {
                active: "正在执行", passed: "成功", failed: "失败", stopped: "已停止", unconfirmed: "未生成候选"
            }[status]), make("strong", "", label));
            if (Number.isFinite(Date.parse(at))) {
                const stamp = make("time", "", new Date(at).toLocaleTimeString());
                stamp.dateTime = at;
                row.append(stamp);
            }
            list.append(row);
        };

        const planEvents = task?.planning ? task.events : task?.planEvents;
        const steps = planVersion?.plan ?? task?.plan ?? [];
        for (const { stage, step, index } of modulePlanReportCards(
            planEvents, steps, !task?.planning || Boolean(task.finishedAt)
        )) {
            if (stage) appendStage(`${planRun}:${stage.key}`, stage.label, stage.at, stage.status);
            else list.append(buildPlanStepCard(step, index, planVersion, planRun));
        }
        if (task && !task.planning) {
            const cards = moduleStageCards(task.events, false);
            for (const card of cards) {
                const status = contractPaused && card === cards.at(-1) && card.stage === "VALIDATING"
                    ? "failed" : card.status;
                appendStage(`${task.taskId}:${card.key}`, card.label, card.at, status);
            }
        }
        const rollback = rollbackProgress(candidate);
        const build = contractPaused ? null : moduleBuildCard(task, candidate);
        if (rollback) {
            const status = rollback.active ? "active" : candidate.buildStatus === "FAILED" ? "failed" : "passed";
            appendStage(`rollback:${candidate.sessionId}`, rollback.stage, candidate.updatedAt, status);
        } else if (build) {
            appendStage(`build:${candidate.sessionId}`, "构建候选", build.at, build.status);
        }
        const empty = make("p", "module-codegen-ui-empty", "暂无进度报告。");
        list.hidden = !list.children.length;
        empty.hidden = !list.hidden;
        report.append(list, empty);
        return report;
    }

    function buildPlanStepCard(item, index, version, planRun) {
        const key = `${version?.id || planRun}:${index}`;
        const review = listOf(version?.reviews).find((entry) => entry.index === index);
        const rejected = review?.rejected === true;
        const comment = review?.comment || "";
        const readOnly = state.busy || state.planOperation;
        const row = make("li", `module-codegen-ui-report-card is-plan${rejected ? " is-rejected" : ""}`);
        row.dataset.progressEvent = `plan:${key}`;
        row.dataset.reportRevision = JSON.stringify([item.title, item.detail, version?.id, comment, rejected, readOnly, state.showPlanStatus]);
        const details = make("details", "module-codegen-ui-report-plan");
        const title = make("summary", "");
        const expand = make("span", "module-codegen-ui-report-chevron");
        expand.setAttribute("aria-hidden", "true");
        title.append(make("strong", "", item.title), expand);
        details.append(title, make("p", "", item.detail));
        row.append(details);

        if (!version) {
            const number = make("span", "module-codegen-ui-plan-number module-codegen-ui-report-index", String(index + 1));
            number.setAttribute("aria-label", `计划步骤 ${index + 1}`);
            row.append(number);
            return row;
        }

        const number = make("button", "module-codegen-ui-plan-number module-codegen-ui-report-index", String(index + 1));
        number.type = "button";
        number.title = comment ? "编辑批注" : "添加批注";
        number.setAttribute("aria-label", `步骤 ${index + 1} · ${number.title}`);
        const editor = make("div", "module-codegen-ui-plan-comment");
        editor.id = `module-codegen-comment-${key.replace(":", "-")}`;
        editor.hidden = !state.planCommentEditors.has(key);
        number.setAttribute("aria-controls", editor.id);
        number.setAttribute("aria-expanded", String(!editor.hidden));
        const input = make("textarea", "module-codegen-ui-textarea");
        input.value = state.planCommentDrafts.get(key) ?? comment;
        input.rows = 2;
        input.maxLength = 1000;
        input.placeholder = "这一步有哪些要调整？";
        input.setAttribute("aria-label", `步骤 ${index + 1} 批注`);
        input.disabled = readOnly;
        input.addEventListener("input", () => {
            if (input.value === comment) state.planCommentDrafts.delete(key);
            else state.planCommentDrafts.set(key, input.value);
        });
        const save = make("button", "module-codegen-ui-button is-small", "保存批注");
        save.type = "button";
        save.disabled = readOnly;
        save.addEventListener("click", () => {
            const nextComment = input.value.trim();
            if (nextComment === comment) {
                input.value = comment;
                state.planCommentDrafts.delete(key);
                return;
            }
            state.planCommentDrafts.set(key, nextComment);
            void updatePlanReview(version, index, nextComment, rejected);
        });
        editor.append(input, save);
        number.addEventListener("click", () => {
            editor.hidden = !editor.hidden;
            number.setAttribute("aria-expanded", String(!editor.hidden));
            if (editor.hidden) state.planCommentEditors.delete(key);
            else {
                state.planCommentEditors.add(key);
                if (!input.disabled) input.focus();
            }
        });
        const reject = make("button", "module-codegen-ui-plan-reject");
        reject.type = "button";
        reject.disabled = readOnly;
        reject.title = rejected ? "撤销否定" : "否定步骤";
        reject.setAttribute("aria-label", `${reject.title} ${index + 1}`);
        reject.setAttribute("aria-pressed", String(rejected));
        if (rejected || !state.showPlanStatus) reject.append(icon("close", 15));
        else reject.append(reportStatusIcon("unconfirmed", "待独立验收"));
        reject.addEventListener("click", () => updatePlanReview(version, index, comment, !rejected));
        row.append(number, reject, editor);
        return row;
    }

    function clearPlanDisabled(version) {
        return state.busy || state.planOperation || state.readingAttachments
            || (!version && !text(state.modulePrompt) && !state.attachments.length);
    }

    function buildClearPlanControl(version) {
        const holder = make("div", "module-codegen-ui-clear-plan");
        const opener = make("button", "module-codegen-ui-button is-small", "清空计划");
        opener.type = "button";
        opener.disabled = clearPlanDisabled(version);
        opener.setAttribute("aria-expanded", String(state.planClearOpen));
        opener.setAttribute("aria-controls", "module-codegen-clear-plan-confirm");
        opener.addEventListener("click", () => {
            state.planClearOpen = !state.planClearOpen;
            render();
            focusClearPlanControl();
        });
        holder.append(opener);
        if (!state.planClearOpen) return holder;
        const confirmation = make("div", "module-codegen-ui-clear-plan-confirm");
        confirmation.id = "module-codegen-clear-plan-confirm";
        confirmation.setAttribute("role", "group");
        confirmation.setAttribute("aria-label", "确认清空计划");
        confirmation.append(make("strong", "", "清空当前计划？"),
            make("p", "", "当前计划、批注和输入草稿将归入历史。"));
        const buttons = make("div", "module-codegen-ui-inline-actions");
        const cancel = make("button", "module-codegen-ui-button is-small", "取消");
        const confirm = make("button", "module-codegen-ui-button is-small is-danger", "确认清空");
        for (const control of [cancel, confirm]) {
            control.type = "button";
            control.disabled = state.planOperation;
        }
        cancel.addEventListener("click", closeClearPlanControl);
        confirm.addEventListener("click", () => clearModulePlan(version));
        buttons.append(cancel, confirm);
        confirmation.append(buttons);
        holder.append(confirmation);
        return holder;
    }

    function focusClearPlanControl() {
        const selector = state.planClearOpen
            ? ".module-codegen-ui-clear-plan-confirm button" : ".module-codegen-ui-clear-plan > button";
        root.querySelector(selector)?.focus({ preventScroll: true });
    }

    function closeClearPlanControl() {
        state.planClearOpen = false;
        render();
        focusClearPlanControl();
    }

    function buildModulePromptPanel(awaiting) {
        const configured = state.modelSettings?.configured === true;
        const panel = make("section", "module-codegen-ui-module-prompt-panel");
        const head = make("header", "module-codegen-ui-composer-head");
        const title = make("div", "module-codegen-ui-composer-title");
        title.append(
            make("h2", "", "生成需求"),
            make("span", "", moduleTargetLabel())
        );
        const activeTask = moduleGenerationTask();
        const running = activeTask && !activeTask.finishedAt ? activeTask : null;
        const cancelKey = moduleCancelIdentity(running);
        const cancelling = running?.stopping || running?.cancelAccepted || running?.session?.buildCancelling;
        const badge = modulePromptBadge(configured, activeTask, state.session);
        head.append(title, make("span", `module-codegen-ui-badge${badge.ready ? " is-ready" : ""}`, badge.label));

        const body = make("div", "module-codegen-ui-module-prompt-body");
        const options = buildModuleModelOptions();
        const version = activePlanVersion();
        const task = buildablePlan(version, moduleGenerationTask());
        const needsReplan = planHasRejectedSteps(version);
        const building = !needsReplan && state.generationView === "build";
        const canBuild = !needsReplan && canStartPlannedBuild(task);
        const workflow = make("button", "module-codegen-ui-button is-small module-codegen-ui-module-workflow");
        workflow.type = "button";
        workflow.disabled = state.busy || state.planOperation || needsReplan || Boolean(awaiting);
        workflow.setAttribute("aria-label", building ? "当前为构建，点击切换到计划" : "当前为计划，点击切换到构建");
        for (const [view, label] of [["plan", "计划"], ["build", "构建"]]) {
            const segment = make("span", view === state.generationView ? "is-active" : "", label);
            segment.setAttribute("aria-hidden", "true");
            workflow.append(segment);
        }
        workflow.addEventListener("click", () => {
            state.generationView = building ? "plan" : "build";
            render();
            root.querySelector(".module-codegen-ui-module-workflow")?.focus();
        });
        const workflowGroup = make("div", "module-codegen-ui-module-workflow-group");
        if (configured && building && !version && !state.busy) {
            const advice = make("span", "module-codegen-ui-module-workflow-advice", "将先生成计划，再自动构建");
            advice.id = "module-codegen-workflow-advice";
            workflowGroup.append(advice);
        }
        if (!awaiting && state.planBook && (version || !state.planBook.activePlanId)) {
            workflowGroup.append(buildClearPlanControl(version));
        }
        workflowGroup.append(workflow);
        options.append(buildPreviewNoteCards(), workflowGroup);
        const composer = make("div", "module-codegen-ui-module-input");
        const attachment = make("button", "module-codegen-ui-button is-small", "添加附件");
        attachment.type = "button";
        attachment.disabled = !configured || state.busy || state.planOperation || state.readingAttachments || Boolean(version || awaiting);
        const picker = make("input", "");
        picker.type = "file";
        picker.accept = ".txt,.md,.json";
        picker.multiple = true;
        picker.hidden = true;
        attachment.addEventListener("click", () => picker.click());
        picker.addEventListener("change", () => readModuleAttachments([...picker.files]));
        const prompt = configured
            ? make("textarea", "module-codegen-ui-textarea")
            : modelKeyInput("请输入 deepseek API key");
        prompt.classList.add("module-codegen-ui-module-entry");
        if (configured) {
            prompt.setAttribute("aria-label", "需求描述");
            prompt.maxLength = MODULE_PROMPT_LIMIT;
            prompt.value = awaiting ? awaiting.answer : state.modulePrompt;
            prompt.disabled = state.planOperation;
            if (awaiting) {
                prompt.setAttribute("aria-label", "回答追问");
                prompt.setAttribute("aria-describedby", "module-codegen-clarification-question");
            }
            prompt.placeholder = awaiting ? "输入回答" : version ? "说明希望怎样调整计划" : state.sourceSessionId
                ? "描述希望在当前候选上修改什么" : "描述模块功能、接口、风险确认和界面要求";
            prompt.addEventListener("input", () => {
                if (awaiting) awaiting.answer = prompt.value;
                else state.modulePrompt = prompt.value;
                generateButton.lastElementChild.textContent = buttonLabel();
                generateButton.disabled = submitDisabled();
                const clearButton = workflowGroup.querySelector(".module-codegen-ui-clear-plan > button");
                if (clearButton) clearButton.disabled = clearPlanDisabled(version);
            });
            let composing = false;
            prompt.addEventListener("compositionstart", () => { composing = true; });
            prompt.addEventListener("compositionend", () => { composing = false; });
            prompt.addEventListener("keydown", (event) => {
                if (composing || !isModuleSubmitKey(event)) return;
                event.preventDefault();
                if (!running && !event.repeat && !generateButton.disabled) generateButton.click();
            });
        } else {
            prompt.setAttribute("aria-label", "DeepSeek API Key");
            prompt.dataset.modelKeySource = state.modelSource;
            prompt.disabled = state.busy;
            prompt.addEventListener("keydown", (event) => {
                if (event.key === "Enter") void connectModuleModel(prompt);
            });
        }
        const buttonLabel = () => {
            if (running) {
                if (cancelling) return "取消中…";
                if (cancelKey && running.cancelConfirm?.key === cancelKey && Date.now() < running.cancelConfirm.expires) return "确认？";
                return running.planning ? "取消计划" : "取消构建";
            }
            if (awaiting) return "回答";
            if (!configured) return "接入";
            if (needsReplan) return "重新计划";
            if (building) return "开始构建";
            return version ? "修改计划" : "生成计划";
        };
        const submitDisabled = () => running
            ? !cancelKey || Boolean(cancelling)
            : awaiting ? !text(awaiting.answer) || state.busy || state.planOperation
            : state.busy || state.planOperation || state.readingAttachments
            || (configured && (state.modulePrompt.length > MODULE_PROMPT_LIMIT
                || !state.planBook || state.planReadError || (building && version && !canBuild && !previewNotesChanged(version))));
        const generateButton = button(buttonLabel(), "spark", "module-codegen-ui-button is-primary");
        generateButton.disabled = submitDisabled();
        generateButton.dataset.moduleCodegenSubmit = "";
        generateButton.addEventListener("keydown", (event) => {
            if (running && event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
        });
        if (workflowGroup.querySelector("#module-codegen-workflow-advice")) {
            generateButton.setAttribute("aria-describedby", "module-codegen-workflow-advice");
        }
        generateButton.addEventListener("click", (event) => {
            if (running) {
                if (event.detail > 1) return;
                confirmModuleCancellation(running, cancelKey);
            } else if (awaiting) {
                void answerModuleQuestion(awaiting);
            } else if (!configured) {
                void connectModuleModel(prompt);
            } else if (version && previewNotesChanged(version)) {
                void reviseModulePlan(version, { buildAfterPlan: !needsReplan
                    && (building || isStartBuildCommand(state.modulePrompt)) });
            } else if (isStartBuildCommand(state.modulePrompt)) {
                if (!canBuild || hasUnsavedPlanComments(version)) {
                    notify(needsReplan ? "请先重新计划，再开始构建。" : "请先生成可用的计划并保存批注，再开始构建。", { error: true });
                    render();
                    return;
                }
                state.modulePrompt = "";
                void startPlanBuild(task);
            } else if (building && canBuild) {
                if (hasUnsavedPlanComments(version)) {
                    notify("请先保存步骤批注。", { error: true });
                    render();
                    return;
                }
                void startPlanBuild(task);
            } else if (version && !building) {
                void reviseModulePlan(version);
            } else if (!version) {
                void generate("module", { buildAfterPlan: building });
            }
        });
        composer.append(attachment, picker, prompt, generateButton);
        body.append(options);
        body.append(composer);
        if (state.planReadError && !state.busy) {
            const retry = make("button", "module-codegen-ui-button is-small", "重试读取计划");
            retry.type = "button";
            retry.addEventListener("click", async () => {
                retry.disabled = true;
                await refreshPlanBook();
                if (root.isConnected) render();
            });
            body.append(make("p", "module-codegen-ui-empty-small", state.planReadError), retry);
        }
        if (state.attachments.length) {
            const files = make("div", "module-codegen-ui-module-toolbar");
            state.attachments.forEach((file, index) => {
                const remove = make("button", "module-codegen-ui-button is-small", `移除 ${file.name}`);
                remove.type = "button";
                remove.addEventListener("click", () => {
                    state.attachments = state.attachments.filter((_, position) => position !== index);
                    render();
                });
                files.append(remove);
            });
            body.append(files);
        }
        body.append(make("p", "module-codegen-ui-module-metric", moduleTokenRate(state.generation?.mode === "module" ? state.generation : null)));
        panel.append(head, body);
        return panel;
    }

    function buildModuleSidePanel() {
        const side = make("section", "module-codegen-ui-module-side");
        const views = make("div", "module-codegen-ui-module-toolbar");
        views.setAttribute("role", "group");
        views.setAttribute("aria-label", "生成记录视图");
        for (const [view, title] of [["progress", "生成进度"], ["versions", "版本与步骤"]]) {
            const control = make("button", "module-codegen-ui-button is-small", title);
            control.type = "button";
            control.setAttribute("aria-pressed", String(state.moduleSideView === view));
            control.addEventListener("click", () => {
                state.moduleSideView = view;
                clearReportFlights();
                const updated = buildModuleSidePanel();
                side.replaceWith(updated);
                updated.querySelector('[aria-pressed="true"]').focus();
            });
            views.append(control);
        }
        side.append(views);
        if (state.moduleSideView === "versions") {
            side.append(buildRevisionPanel());
        } else {
            const timeline = make("div", "module-codegen-ui-module-timeline");
            const task = moduleGenerationTask();
            const session = task ? task.session : state.session;
            const elapsed = make("span", "module-codegen-ui-report-elapsed", generationElapsed(task, session));
            if (task && !task.finishedAt && !rollbackProgress(session)) elapsed.dataset.generationElapsed = "";
            views.append(elapsed);
            timeline.append(buildModuleProgressReport());
            side.append(timeline, buildModuleProgressControls(task));
        }
        return side;
    }

    function buildModuleProgressControls(task) {
        const controls = make("div", "module-codegen-ui-report-controls");
        const session = task ? task.session : state.session;
        const progress = generationProgress(task, session);
        if (task?.error || task?.reconnecting || task?.noCandidate || session?.buildStatus === "FAILED") {
            controls.append(make("p", "module-codegen-ui-generation-message", task?.message || progress.message));
        }
        if (session?.buildStatus === "BUILDING" && session.buildMessage?.startsWith("自动修复：")) {
            controls.append(make("p", "module-codegen-ui-generation-message", session.buildMessage));
        }
        const repairState = moduleRepairStatus(session);
        const repairPaused = repairState === "PAUSED";
        const repairExpired = repairState === "EXPIRED";
        if (repairExpired) controls.append(make("p", "module-codegen-ui-generation-message",
            "本次修复上下文已失效，请修改提示词后重新生成。"));
        if (repairPaused) {
            const retry = make("button", "module-codegen-ui-button is-small", "再试一次");
            retry.type = "button";
            retry.title = "使用所选模型追加一次修复请求，可能产生额外用量。";
            retry.disabled = state.busy;
            retry.addEventListener("click", async () => {
                if (state.busy || state.planOperation || !session?.sessionId) return;
                const previous = state.generation;
                const resumed = task || {
                    mode: "module", taskId: globalThis.crypto.randomUUID(),
                    moduleTarget: state.moduleTarget, sourceSessionId: state.sourceSessionId,
                    sessionId: session.sessionId, startedAt: Date.now(), planning: false
                };
                state.busy = true;
                render();
                const sessionPath = `/api/codegen/sessions/${encodeURIComponent(session.sessionId)}`;
                const trackRetry = (response) => {
                    resumed.session = normalizeCodegenSession(response);
                    resumed.error = "";
                    resumed.message = "";
                    resumed.finishedAt = null;
                    resumed.cancelAccepted = false;
                    resumed.cancelled = false;
                    resumed.cancelConfirm = null;
                    resumed.startingBuild = false;
                    latestGeneration = state.generation = resumed;
                    saveGenerationResume(resumed);
                    if (state.mode === "module" && (!state.sourceSessionId
                            || state.session?.sessionId === session.sessionId)) applySession(response);
                    pollGeneration(resumed);
                };
                try {
                    const response = await request(sessionPath + "/repair", {
                        method: "POST", action: "retry-codegen-repair", signal: AbortSignal.timeout(8000)
                    });
                    if (!root.isConnected || state.generation !== previous) return;
                    trackRetry(response);
                } catch (error) {
                    if (!root.isConnected || state.generation !== previous) return;
                    // A timed-out POST might already have been accepted. Only read its state; never replay it.
                    let tracked = false;
                    try {
                        const response = await request(sessionPath, { signal: AbortSignal.timeout(3000) });
                        if (!root.isConnected || state.generation !== previous) return;
                        if (candidateBuilding.has(response.buildStatus) || response.buildStatus === "READY") {
                            trackRetry(response);
                            tracked = true;
                        } else {
                            if (task) task.session = normalizeCodegenSession(response);
                            if (state.session?.sessionId === session.sessionId) applySession(response);
                        }
                    } catch { /* Keep the displayed error if the host is unreachable. */ }
                    if (!tracked) {
                        state.busy = false;
                        notify(error.message, { error: true });
                    }
                } finally {
                    if (root.isConnected) render();
                }
            });
            controls.append(retry);
        }
        if (task?.error?.includes("自动修复未通过") || repairPaused || repairExpired) {
            const revise = make("button", "module-codegen-ui-button is-small", "修改提示词");
            revise.type = "button";
            revise.addEventListener("click", () => {
                if (activePlanVersion()) {
                    state.generationView = "plan";
                    render();
                }
                const input = root.querySelector(".module-codegen-ui-module-input textarea");
                if (input) {
                    input.focus();
                    input.setSelectionRange(input.value.length, input.value.length);
                }
            });
            controls.append(revise);
        }
        if (repairPaused) {
            const jump = make("button", "module-codegen-ui-button is-small", "查看报错代码");
            jump.type = "button";
            jump.addEventListener("click", async () => {
                if (jump.disabled) return;
                jump.disabled = true;
                try {
                    const location = await request("/api/codegen/sessions/"
                        + encodeURIComponent(session.sessionId) + "/repair-location");
                    if (!controls.isConnected) return;
                    const detail = make("details", "");
                    detail.open = true;
                    const position = Number.isSafeInteger(location.line)
                        ? ":" + location.line + (Number.isSafeInteger(location.column) ? ":" + location.column : "")
                        : "";
                    detail.append(make("summary", "", location.path + position
                        + (location.field ? " · " + location.field : "")));
                    if (location.lines?.length) {
                        const snippet = location.lines.map((row) => (row.line === location.line ? "> " : "  ")
                            + row.line + " │ " + row.content).join("\n");
                        detail.append(make("pre", "module-codegen-ui-repair-snippet", snippet));
                    } else {
                        detail.append(make("p", "", "这条契约诊断只定位到文件或字段，没有可靠行号。"));
                    }
                    jump.replaceWith(detail);
                    detail.querySelector("summary")?.focus();
                } catch (error) {
                    jump.disabled = false;
                    notify(error.message, { error: true });
                }
            });
            controls.append(jump);
        }
        return controls;
    }

    const reportFlights = [];
    let currentReportFlight;
    let reportFlightTimer;
    let reportFlightEpoch = 0;

    function clearReportFlights() {
        reportFlightEpoch++;
        clearTimeout(reportFlightTimer);
        reportFlightTimer = undefined;
        for (const row of reportFlights.splice(0)) row.classList.remove("is-in-flight");
        currentReportFlight?.cancel();
        currentReportFlight = undefined;
    }

    function flyNextReportCard() {
        if (currentReportFlight || reportFlightTimer) return;
        while (reportFlights.length) {
            const row = reportFlights.shift();
            const field = root.querySelector(".module-codegen-ui-module-input textarea");
            const from = field?.getBoundingClientRect();
            const to = row.getBoundingClientRect();
            const timeline = row.closest(".module-codegen-ui-module-timeline");
            const bounds = timeline?.getBoundingClientRect();
            const flight = row.isConnected && from && bounds && !row.closest('[data-motion="none"]')
                && typeof row.animate === "function"
                && globalThis.CSS?.supports("offset-path", 'path("M 0 0 L 1 1")')
                && from.top >= 0 && from.bottom <= window.innerHeight
                && to.top >= Math.max(0, bounds.top) && to.bottom <= Math.min(bounds.bottom, window.innerHeight)
                && moduleProgressFlight(from, to);
            if (!flight) {
                row.classList.remove("is-in-flight");
                continue;
            }
            const layer = make("div", "module-codegen-ui-report-flight-layer");
            layer.setAttribute("aria-hidden", "true");
            const { left:l, top:t, right:r, bottom:b } = from;
            layer.style.clipPath = `polygon(evenodd,0 0,100% 0,100% 100%,0 100%,0 0,${l}px ${t}px,${l}px ${b}px,${r}px ${b}px,${r}px ${t}px,${l}px ${t}px,0 0)`;
            const flyer = row.cloneNode(true);
            flyer.classList.remove("is-in-flight");
            flyer.classList.add("module-codegen-ui-report-flyer");
            Object.assign(flyer.style, { width: `${to.width}px`, height: `${to.height}px`, offsetPath: flight.path });
            layer.append(flyer);
            document.body.append(layer);
            const animation = flyer.animate([
                { offsetDistance: "0%", transform: `scale(${flight.scale})` },
                { offsetDistance: "100%", transform: "scale(1)" }
            ], { duration: flight.duration, easing: flight.easing, fill: "both" });
            currentReportFlight = animation;
            const epoch = reportFlightEpoch;
            const settle = () => {
                layer.remove();
                row.classList.remove("is-in-flight");
                if (currentReportFlight === animation) currentReportFlight = undefined;
                if (epoch === reportFlightEpoch) {
                    reportFlightTimer = setTimeout(() => {
                        reportFlightTimer = undefined;
                        flyNextReportCard();
                    }, 75);
                }
            };
            animation.finished.then(settle, settle);
            return;
        }
    }

    function refreshModuleSidePanel(old, next) {
        const timeline = old.querySelector(".module-codegen-ui-module-timeline");
        const nextTimeline = next.querySelector(".module-codegen-ui-module-timeline");
        if (!timeline || !nextTimeline) {
            clearReportFlights();
            old.replaceWith(next);
            return;
        }
        const report = timeline.firstElementChild;
        const source = nextTimeline.firstElementChild;
        const list = report.querySelector("ol");
        const sourceList = source.querySelector("ol");
        const sameRun = report.dataset.progressRun === source.dataset.progressRun;
        if (!sameRun) clearReportFlights();
        const live = Boolean(source.dataset.progressTask &&
            source.dataset.progressTask === state.generation?.taskId);
        const retained = new Map(sameRun ? [...list.children].map(row => [row.dataset.progressEvent, row]) : []);
        const keys = new Set([...sourceList.children].map(row => row.dataset.progressEvent));
        for (const row of [...list.children]) {
            if (!sameRun || !keys.has(row.dataset.progressEvent)) row.remove();
        }
        // The server reports snapshots, but existing cards stay in their landing
        // order. Only a new run can rebuild the list; new cards always join the tail.
        for (const fresh of [...sourceList.children]) {
            const reused = retained.get(fresh.dataset.progressEvent);
            const row = reused || fresh;
            if (!reused) list.append(row);
            if (reused && reused.dataset.reportRevision !== fresh.dataset.reportRevision) {
                reused.classList.toggle("is-rejected", fresh.classList.contains("is-rejected"));
                reused.dataset.reportRevision = fresh.dataset.reportRevision;
                const oldDetails = reused.querySelector("details");
                const newDetails = fresh.querySelector("details");
                if (oldDetails && newDetails) newDetails.open = oldDetails.open;
                const selector = "summary, button, textarea";
                const focused = [...reused.querySelectorAll(selector)].indexOf(document.activeElement);
                reused.replaceChildren(...fresh.children);
                if (focused >= 0) reused.querySelectorAll(selector)[focused]?.focus({ preventScroll: true });
            }
            if (!reused && live && reportFlights.length < 4) {
                row.classList.add("is-in-flight");
                reportFlights.push(row);
            }
        }
        report.dataset.progressRun = source.dataset.progressRun;
        report.dataset.progressTask = source.dataset.progressTask;
        list.hidden = sourceList.hidden;
        report.lastElementChild.hidden = !list.hidden;
        const elapsed = old.querySelector(".module-codegen-ui-report-elapsed");
        const nextElapsed = next.querySelector(".module-codegen-ui-report-elapsed");
        if (!elapsed.isEqualNode(nextElapsed)) elapsed.replaceWith(nextElapsed);
        const progress = old.lastElementChild;
        const nextProgress = next.lastElementChild;
        if (!sameRun || !progress.isEqualNode(nextProgress)) {
            const focusIndex = [...progress.querySelectorAll("button")].indexOf(document.activeElement);
            const scrollTop = timeline.scrollTop;
            progress.replaceWith(nextProgress);
            if (focusIndex >= 0) {
                const controls = nextProgress.querySelectorAll("button");
                (controls[focusIndex] || controls[0])?.focus({ preventScroll: true });
            }
            if (timeline.scrollTop !== scrollTop) timeline.scrollTop = scrollTop;
        }
    }

    function buildModuleWorkspace() {
        const workspace = make("div", "module-codegen-ui-layout is-module-workspace");
        const left = make("section", "module-codegen-ui-module-left");
        left.append(make("h2", "module-codegen-ui-module-heading", "模块信息"),
            buildModuleTargetPanel(), buildInterfacePanel());
        const task = moduleGenerationTask();
        const awaiting = task?.question && !task.dismissedQuestion ? task : null;
        workspace.append(left, buildModulePreviewPanel(awaiting), buildModulePromptPanel(awaiting), buildModuleSidePanel());
        return workspace;
    }

    function motionTargetModel() {
        if (state.motionTarget === "framework") {
            return {
                id: "framework",
                title: "框架动效",
                description: "当前应用框架与公共挂点",
                icon: "modules"
            };
        }
        const selected = modules.find((module) => module.moduleId === state.motionTarget);
        return selected
            ? {
                id: selected.moduleId,
                title: selected.title,
                description: selected.moduleId,
                icon: "spark"
            }
            : {
                id: "framework",
                title: "框架动效",
                description: "当前应用框架与公共挂点",
                icon: "modules"
            };
    }

    function setMotionTarget(id) {
        if (state.busy) return;
        const exists = id === "framework"
            || modules.some((module) => module.moduleId === id);
        if (!exists) return;
        if (state.generation?.mode === "motion") latestGeneration = state.generation = null;
        state.motionTarget = id;
        state.motionTargetExpanded = false;
        state.selectedMotionHook = "";
        state.motionPreviewFocus = "overview";
        resetMotionAnnotations();
        state.motionVersions = [];
        state.motionVersionsError = "";
        state.status = "";
        render();
        if (state.motionSideMode === "rollback") {
            loadMotionVersions({ quiet: true });
        }
        restoreSession({
            mode: "motion",
            moduleId: id === "framework" ? "" : id,
            allowFallback: false
        });
    }

    function buildThemeSelect() {
        const field = make("label", "module-codegen-ui-field module-codegen-ui-theme-field");
        field.append(make("span", "module-codegen-ui-label", "目标主题"));
        const select = make("select", "module-codegen-ui-select");
        select.disabled = state.busy;
        themes.forEach((theme) => {
            const option = make("option", "", theme.label);
            option.value = theme.id;
            option.selected = theme.id === state.themeId;
            select.append(option);
        });
        if (!themes.length) {
            const option = make("option", "", "当前无可用主题");
            option.value = "";
            select.append(option);
            select.disabled = true;
        }
        select.addEventListener("change", () => {
            state.themeId = select.value;
            if (state.motionSideMode === "rollback") {
                loadMotionVersions({ quiet: true });
            }
        });
        field.append(select);
        return field;
    }

    function currentMotionScopes() {
        const values = state.motionTarget === "framework"
            && typeof context.listMotionScopes === "function"
            ? context.listMotionScopes()
            : [];
        return availableMotionScopes({
            motionTarget: state.motionTarget,
            candidateHooks: state.session?.mode === "motion"
                ? state.session?.interfaces?.motionHooks
                : [],
            currentHooks: values
        });
    }

    function resetMotionAnnotations() {
        state.motionAnnotations = [];
        state.motionAnnotationText = "";
        state.motionAnnotationSequence = 0;
        state.motionPreviewNodes = [];
        state.motionPreviewReady = false;
        state.selectedMotionNode = "";
        state.motionPreviewSourceKind = "";
        state.motionPreviewToken = "";
        state.motionPreviewOrigin = "";
    }

    function selectedMotionHook(scopes = currentMotionScopes()) {
        const hook = resolveMotionHook(scopes, state.selectedMotionHook);
        state.selectedMotionHook = hook ? motionHookKey(hook) : "";
        return hook;
    }

    function selectMotionHook(entry) {
        state.selectedMotionHook = motionHookKey(entry);
        state.motionPreviewFocus = "detail";
        render();
    }

    function toggleMotionPreviewFocus() {
        state.motionPreviewFocus = state.motionPreviewFocus === "overview"
            ? "detail"
            : "overview";
        render();
    }

    function buildMotionTargetOption(id, title, description, iconName) {
        const option = make("button", "module-codegen-ui-motion-target-option");
        option.type = "button";
        option.setAttribute("role", "option");
        option.setAttribute("aria-selected", String(state.motionTarget === id));
        const iconNode = make("span", "module-codegen-ui-motion-target-option-icon");
        iconNode.innerHTML = context.icon(iconName, 17);
        const copy = make("span", "module-codegen-ui-motion-target-option-copy");
        copy.append(make("strong", "", title), make("span", "", description));
        option.append(iconNode, copy);
        option.addEventListener("click", () => setMotionTarget(id));
        return option;
    }

    function buildMotionTargetSelector() {
        const target = motionTargetModel();
        const panel = make("section", "module-codegen-ui-motion-target-panel");
        const head = make("div", "module-codegen-ui-motion-target-head");
        head.append(make("span", "module-codegen-ui-label", "修改对象"));
        const trigger = make("button", "module-codegen-ui-motion-target-trigger");
        trigger.type = "button";
        trigger.setAttribute("aria-expanded", String(state.motionTargetExpanded));
        trigger.setAttribute("aria-controls", "module-codegen-motion-target-options");
        const triggerIcon = make("span", "module-codegen-ui-motion-target-icon");
        triggerIcon.innerHTML = context.icon(target.icon, 18);
        const triggerCopy = make("span", "module-codegen-ui-motion-target-copy");
        triggerCopy.append(
            make("strong", "", target.title),
            make("span", "", target.description)
        );
        trigger.append(
            triggerIcon,
            triggerCopy,
            make(
                "span",
                "module-codegen-ui-motion-target-chevron",
                state.motionTargetExpanded ? "⌃" : "⌄"
            )
        );
        trigger.addEventListener("click", () => {
            state.motionTargetExpanded = !state.motionTargetExpanded;
            render();
        });
        head.append(trigger);
        panel.append(head, buildThemeSelect());
        if (state.motionTargetExpanded) {
            const options = make("div", "module-codegen-ui-motion-target-options");
            options.id = "module-codegen-motion-target-options";
            options.setAttribute("role", "listbox");
            options.append(buildMotionTargetOption(
                "framework",
                "框架动效",
                "当前应用框架与公共挂点",
                "modules"
            ));
            modules.forEach((module) => {
                options.append(buildMotionTargetOption(
                    module.moduleId,
                    module.title,
                    module.moduleId,
                    "spark"
                ));
            });
            panel.append(options);
        }
        return panel;
    }

    function buildMotionHookCard(entry, index) {
        const selected = motionHookKey(entry) === state.selectedMotionHook;
        const card = make(
            "button",
            `module-codegen-ui-hook-card${selected ? " is-selected" : ""}`
        );
        card.type = "button";
        card.setAttribute("aria-pressed", String(selected));
        card.append(
            make("span", "module-codegen-ui-hook-card-index", String(index + 1).padStart(2, "0")),
            make("strong", "", entry.scope),
            make(
                "span",
                "module-codegen-ui-hook-card-meta",
                [entry.state, entry.phase].filter(Boolean).join(" / ") || "默认状态"
            )
        );
        card.addEventListener("click", () => selectMotionHook(entry));
        return card;
    }

    function buildMotionHookPanel() {
        const panel = make("section", "module-codegen-ui-hook-panel");
        panel.id = "module-codegen-motion-side-panel";
        panel.setAttribute("role", "tabpanel");
        const scopes = currentMotionScopes();
        selectedMotionHook(scopes);
        const head = make("header", "module-codegen-ui-motion-panel-head");
        head.append(
            make("strong", "", "挂点"),
            make("span", "", `${scopes.length} 个可用挂点`)
        );
        const list = make("div", "module-codegen-ui-hook-card-list");
        if (!scopes.length) {
            list.append(make(
                "p",
                "module-codegen-ui-empty",
                "当前对象尚未读取到可预览挂点。生成候选后会显示宿主返回的挂点。"
            ));
        } else {
            scopes.forEach((entry, index) => {
                list.append(buildMotionHookCard(entry, index));
            });
        }
        panel.append(buildMotionTargetSelector(), head, list);
        return panel;
    }

    function buildMotionSideTabs() {
        const tabs = make("div", "module-codegen-ui-motion-side-tabs");
        tabs.setAttribute("role", "tablist");
        tabs.setAttribute("aria-label", "动效工作方式");
        [
            ["modify", "修改", "spark"],
            ["rollback", "回滚", "undo"]
        ].forEach(([mode, label, iconName]) => {
            const tab = button(label, iconName, "module-codegen-ui-motion-side-tab");
            tab.setAttribute("role", "tab");
            const selected = state.motionSideMode === mode;
            tab.setAttribute("aria-selected", String(selected));
            tab.setAttribute("aria-controls", "module-codegen-motion-side-panel");
            tab.tabIndex = selected ? 0 : -1;
            tab.addEventListener("click", () => setMotionSideMode(mode));
            tabs.append(tab);
        });
        return tabs;
    }

    function motionVersionStatus(status) {
        return {
            ACTIVE: "当前版本",
            PENDING_RESTART: "待重启",
            READY: "已登记",
            DEPRECATED: "历史版本",
            PARTIALLY_ROLLED_BACK: "部分回滚",
            ROLLED_BACK: "已回滚"
        }[status] ?? status;
    }

    function buildMotionVersionCard(version, index) {
        const unavailable = ["ROLLED_BACK", "PARTIALLY_ROLLED_BACK"].includes(
            version.status
        );
        const rollingBack = state.motionRollbackVersionId === version.versionId;
        const card = make("button", "module-codegen-ui-rollback-version-card");
        card.type = "button";
        card.disabled = state.busy || unavailable;
        card.setAttribute(
            "aria-label",
            `回滚版本 ${version.versionId.slice(0, 8)}`
        );
        card.append(make(
            "span",
            "module-codegen-ui-rollback-version-index",
            String(index + 1).padStart(2, "0")
        ));
        const copy = make("span", "module-codegen-ui-rollback-version-copy");
        copy.append(
            make("strong", "", motionVersionStatus(version.status)),
            make(
                "span",
                "",
                `${version.versionId.slice(0, 8)} · ${
                    typeof context.formatDate === "function"
                        ? context.formatDate(version.createdAt)
                        : version.createdAt || "时间未知"
                }`
            )
        );
        const action = make("span", "module-codegen-ui-rollback-version-action");
        const actionLabel = version.status === "ROLLED_BACK"
            ? "已回滚"
            : version.status === "PARTIALLY_ROLLED_BACK"
                ? "部分回滚"
                : rollingBack
                    ? "回滚中"
                    : "回滚";
        action.append(
            icon("undo", 15),
            make("span", "", actionLabel)
        );
        card.append(copy, action);
        card.addEventListener("click", () => rollbackMotionVersion(version));
        return card;
    }

    function buildMotionRollbackPanel() {
        const target = motionTargetModel();
        const panel = make("section", "module-codegen-ui-motion-rollback-panel");
        panel.id = "module-codegen-motion-side-panel";
        panel.setAttribute("role", "tabpanel");
        const head = make("header", "module-codegen-ui-motion-panel-head");
        head.append(
            make("strong", "", "回滚历史"),
            make(
                "span",
                "",
                state.motionVersionsLoading
                    ? "正在读取版本"
                    : `${state.motionVersions.length} 个版本`
            )
        );
        const list = make("div", "module-codegen-ui-rollback-version-list");
        if (state.motionVersionsLoading) {
            list.append(make("p", "module-codegen-ui-empty", "正在读取历史版本…"));
        } else if (state.motionVersionsError) {
            list.append(make(
                "p",
                "module-codegen-ui-empty is-error",
                `读取版本失败：${state.motionVersionsError}`
            ));
        } else if (!state.motionVersions.length) {
            list.append(make(
                "p",
                "module-codegen-ui-empty",
                `“${target.title}”暂无已应用版本。先在修改界面生成、预览并应用版本。`
            ));
        } else {
            state.motionVersions.forEach((version, index) => {
                list.append(buildMotionVersionCard(version, index));
            });
        }
        panel.append(buildMotionTargetSelector(), head, list);
        return panel;
    }

    function buildPreviewApp(compact = false) {
        const target = motionTargetModel();
        const app = make(
            "span",
            `module-codegen-ui-preview-app${compact ? " is-compact" : ""}`
        );
        const rail = make("span", "module-codegen-ui-preview-rail");
        rail.append(
            make("span", "is-active"),
            make("span"),
            make("span"),
            make("span")
        );
        const canvas = make("span", "module-codegen-ui-preview-canvas");
        const topbar = make("span", "module-codegen-ui-preview-topbar");
        topbar.append(
            make("strong", "", target.title),
            make("span", "", "结构预览")
        );
        const content = make("span", "module-codegen-ui-preview-content");
        const heading = make("span", "module-codegen-ui-preview-heading");
        heading.append(
            make("strong", "", target.title === "框架动效" ? "整个应用界面" : target.title),
            make("span", "", "左侧保留固定导航，主体承载当前模块视图与操作反馈。")
        );
        const cards = make("span", "module-codegen-ui-preview-cards");
        cards.append(
            make("span", "module-codegen-ui-preview-card"),
            make("span", "module-codegen-ui-preview-card"),
            make("span", "module-codegen-ui-preview-card is-wide")
        );
        content.append(heading, cards);
        canvas.append(topbar, content);
        app.append(rail, canvas);
        return app;
    }

    function buildMotionHookMarker(entry, index) {
        const selected = motionHookKey(entry) === state.selectedMotionHook;
        const marker = make(
            "button",
            `module-codegen-ui-preview-hook is-hook-${(index % 5) + 1}${selected ? " is-selected" : ""}`
        );
        marker.type = "button";
        marker.setAttribute("aria-pressed", String(selected));
        marker.setAttribute(
            "aria-label",
            `选择挂点 ${entry.scope}${selected ? "，当前已选中" : ""}`
        );
        marker.append(
            make("span", "module-codegen-ui-preview-hook-dot"),
            make(
                "span",
                "module-codegen-ui-preview-hook-label",
                entry.scope
            )
        );
        marker.addEventListener("click", (event) => {
            event.stopPropagation();
            selectMotionHook(entry);
        });
        return marker;
    }

    function buildMotionOverviewSurface(compact = false) {
        const surface = make(
            "div",
            `module-codegen-ui-motion-surface is-overview${compact ? " is-compact" : ""}`
        );
        surface.append(buildPreviewApp(compact));
        const scopes = currentMotionScopes();
        if (!scopes.length) {
            surface.append(make(
                "span",
                "module-codegen-ui-preview-empty",
                "尚未读取到挂点"
            ));
        } else {
            scopes.slice(0, 5).forEach((entry, index) => {
                if (compact) {
                    const dot = make(
                        "span",
                        `module-codegen-ui-preview-hook-dot-only is-hook-${index + 1}`
                    );
                    if (motionHookKey(entry) === state.selectedMotionHook) {
                        dot.classList.add("is-selected");
                    }
                    surface.append(dot);
                } else {
                    surface.append(buildMotionHookMarker(entry, index));
                }
            });
        }
        return surface;
    }

    function buildMotionDetailSurface(compact = false) {
        const surface = make(
            "div",
            `module-codegen-ui-motion-surface is-detail${compact ? " is-compact" : ""}`
        );
        const hook = selectedMotionHook();
        if (!hook) {
            surface.append(make(
                "span",
                "module-codegen-ui-preview-empty",
                "选择挂点后查看局部放大"
            ));
            return surface;
        }
        const stage = make("span", "module-codegen-ui-detail-stage");
        const card = make("span", "module-codegen-ui-detail-card");
        card.append(
            make("span", "module-codegen-ui-detail-line is-short"),
            make("span", "module-codegen-ui-detail-line"),
            make("span", "module-codegen-ui-detail-line")
        );
        const focus = make("span", "module-codegen-ui-detail-focus");
        focus.append(
            make("strong", "", hook.scope),
            make(
                "span",
                "",
                [hook.state, hook.phase].filter(Boolean).join(" / ") || "默认状态"
            )
        );
        stage.append(card, focus);
        surface.append(
            make("span", "module-codegen-ui-detail-caption", "选中挂点局部放大"),
            stage
        );
        return surface;
    }

    function motionPreviewSessionId() {
        const sessionId = text(state.session?.sessionId);
        if (sessionId) return sessionId;
        if (!state.motionPreviewToken) {
            const randomId = globalThis.crypto?.randomUUID?.();
            state.motionPreviewToken = `preview-${randomId ?? `${Date.now()}-${state.motionPreviewRequestId}`}`;
        }
        return state.motionPreviewToken;
    }

    function currentMotionPreviewSource() {
        const source = motionPreviewSource({
            session: {
                ...(state.session ?? {}),
                sessionId: motionPreviewSessionId()
            },
            motionTarget: state.motionTarget,
            moduleIds: modules.map((module) => module.moduleId),
            appOrigin: globalThis.location?.origin ?? ""
        });
        state.motionPreviewSourceKind = source.kind;
        return source;
    }

    function selectedMotionPreviewNode() {
        const byId = state.motionPreviewNodes.find(
            (node) => node.node === state.selectedMotionNode
        );
        if (byId) return byId;
        const fromAnnotation = state.motionAnnotations
            .flatMap((annotation) => listOf(annotation.nodes))
            .find((node) => node?.node && node?.rect);
        if (fromAnnotation) {
            state.selectedMotionNode = fromAnnotation.node;
            return fromAnnotation;
        }
        const withRect = state.motionPreviewNodes.filter((node) => node?.rect);
        const inViewport = withRect.filter((node) =>
            Number(node.rect.width) <= 0.98
            && Number(node.rect.height) <= 0.95
        );
        const preferredTags = ["article", "button", "input", "h1", "section"];
        const preferred = inViewport
            .map((node, index) => ({
                node,
                index,
                priority: preferredTags.indexOf(node.tag)
            }))
            .filter((entry) => entry.priority >= 0)
            .sort((left, right) =>
                Number(Boolean(right.node.sourceHint)) - Number(Boolean(left.node.sourceHint))
                || left.priority - right.priority
                || left.index - right.index
            )[0]?.node;
        const fallback = preferred
            ?? inViewport.find((node) => node.sourceHint)
            ?? inViewport[0]
            ?? withRect[0]
            ?? null;
        state.selectedMotionNode = fallback?.node ?? "";
        return fallback;
    }

    function updateMotionDetailZoom(target = null) {
        const wrappers = target
            ? [target]
            : [...root.querySelectorAll("[data-motion-preview-detail]")];
        const selected = selectedMotionPreviewNode();
        const sourceFrame = root.querySelector('[data-motion-preview-frame="main"]');
        const sourceWidth = sourceFrame?.clientWidth || 0;
        const sourceHeight = sourceFrame?.clientHeight || 0;
        wrappers.forEach((wrapper) => {
            const frame = wrapper.querySelector("[data-motion-preview-frame]");
            if (!frame) return;
            const transform = motionPreviewTransform(
                selected?.rect,
                sourceWidth || wrapper.clientWidth,
                sourceHeight || wrapper.clientHeight,
                wrapper.clientWidth,
                wrapper.clientHeight
            );
            frame.style.width = `${sourceWidth || wrapper.clientWidth}px`;
            frame.style.height = `${sourceHeight || wrapper.clientHeight}px`;
            frame.style.transform = `translate(${transform.translateX}px, ${transform.translateY}px) scale(${transform.scale})`;
            wrapper.dataset.motionDetailNode = selected?.node ?? "";
            const empty = wrapper.querySelector("[data-motion-detail-empty]");
            if (empty) empty.hidden = Boolean(selected);
            const caption = wrapper.querySelector("[data-motion-detail-caption]");
            if (caption) {
                caption.textContent = selected
                    ? `${selected.tag ?? "元素"} · ${selected.sourceHint || selected.selector || selected.node}`
                    : "正在读取真实界面节点";
            }
        });
    }

    function syncMotionPreviewSelection() {
        const selector = text(selectedMotionPreviewNode()?.selector);
        ["main", "detail"].forEach((target) => {
            postMotionPreview({ type: "highlight", selector }, target);
        });
        updateMotionDetailZoom();
    }

    function postMotionPreview(payload, target = "main") {
        const frame = root.querySelector(
            `[data-motion-preview-frame="${CSS.escape(target)}"]`
        );
        if (!frame?.contentWindow || !state.motionPreviewOrigin) return;
        frame.contentWindow.postMessage({
            channel: MOTION_PREVIEW_CHANNEL,
            sessionId: motionPreviewSessionId(),
            ...payload
        }, state.motionPreviewOrigin);
    }

    function ensureMotionPreviewListener() {
        if (state.motionPreviewListenerBound) return;
        state.motionPreviewListenerBound = true;
        globalThis.addEventListener("message", (event) => {
            if (!root.isConnected) return;
            if (event.origin !== state.motionPreviewOrigin) return;
            const payload = event.data;
            if (!payload || payload.channel !== MOTION_PREVIEW_CHANNEL) return;
            if (payload.sessionId !== motionPreviewSessionId()) return;
            const mainWindow = root.querySelector(
                '[data-motion-preview-frame="main"]'
            )?.contentWindow;
            const fromMain = Boolean(mainWindow && event.source === mainWindow);
            if (payload.type === "ready" || payload.type === "nodes") {
                if (!fromMain) return;
                state.motionPreviewNodes = listOf(payload.nodes).slice(0, 120);
                state.motionPreviewReady = true;
                selectedMotionPreviewNode();
                const canvas = root.querySelector(".module-codegen-ui-annotation-canvas");
                if (canvas) drawMotionAnnotations(canvas);
                syncMotionPreviewSelection();
                return;
            }
            if (payload.type === "region-result") {
                if (!fromMain) return;
                const annotation = state.motionAnnotations.find(
                    (entry) => entry.annotationId === payload.annotationId
                );
                if (!annotation) return;
                annotation.nodes = listOf(payload.nodes).slice(0, 8);
                const first = annotation.nodes[0];
                annotation.targetNode = text(first?.node);
                annotation.selector = text(first?.selector);
                annotation.sourceHint = text(first?.sourceHint);
                state.selectedMotionNode = annotation.targetNode;
                const canvas = root.querySelector(".module-codegen-ui-annotation-canvas");
                if (canvas) drawMotionAnnotations(canvas);
                syncMotionPreviewSelection();
                return;
            }
            if (payload.type === "select" && payload.node) {
                if (!fromMain) return;
                const selected = payload.node;
                state.selectedMotionNode = text(selected.node);
                state.motionAnnotationSequence += 1;
                if (state.motionAnnotations.length >= 16) {
                    notify("一次最多添加 16 条标注。", { error: true });
                    return;
                }
                const rect = selected.rect ?? {};
                const x = Number(rect.x) + Number(rect.width) / 2;
                const y = Number(rect.y) + Number(rect.height) / 2;
                state.motionAnnotations.push({
                    annotationId: `annotation-${state.motionAnnotationSequence}`,
                    kind: "text",
                    points: [[clamp01(x), clamp01(y)]],
                    text: text(state.motionAnnotationText, "选中此元素"),
                    targetNode: text(selected.node),
                    selector: text(selected.selector),
                    sourceHint: text(selected.sourceHint),
                    nodes: [selected]
                });
                root.querySelectorAll("[data-annotation-action]").forEach((action) => {
                    action.disabled = false;
                });
                const canvas = root.querySelector(".module-codegen-ui-annotation-canvas");
                if (canvas) drawMotionAnnotations(canvas);
                syncMotionPreviewSelection();
            }
        });
    }

    function clamp01(value) {
        return Math.min(1, Math.max(0, Number.isFinite(Number(value)) ? Number(value) : 0));
    }

    function annotationColor() {
        const canvas = root.querySelector(".module-codegen-ui-annotation-canvas");
        if (!canvas) return "CanvasText";
        return globalThis.getComputedStyle(canvas)
            .getPropertyValue("--color-accent")
            .trim() || "CanvasText";
    }

    function drawMotionAnnotations(canvas, draft = null) {
        if (!canvas) return;
        const rect = canvas.getBoundingClientRect();
        const scale = globalThis.devicePixelRatio || 1;
        canvas.width = Math.max(1, Math.round(rect.width * scale));
        canvas.height = Math.max(1, Math.round(rect.height * scale));
        const context = canvas.getContext("2d");
        if (!context) return;
        context.setTransform(scale, 0, 0, scale, 0, 0);
        context.clearRect(0, 0, rect.width, rect.height);
        context.strokeStyle = annotationColor();
        context.fillStyle = annotationColor();
        context.lineWidth = 2;
        context.lineCap = "round";
        context.lineJoin = "round";
        const paint = (annotation) => {
            const points = listOf(annotation?.points);
            if (!points.length) return;
            const px = (point) => Number(point?.[0]) * rect.width;
            const py = (point) => Number(point?.[1]) * rect.height;
            if (annotation.kind === "rect" && points.length >= 2) {
                const left = Math.min(px(points[0]), px(points[1]));
                const top = Math.min(py(points[0]), py(points[1]));
                const width = Math.abs(px(points[1]) - px(points[0]));
                const height = Math.abs(py(points[1]) - py(points[0]));
                context.strokeRect(left, top, width, height);
                return;
            }
            if (annotation.kind === "text") {
                context.beginPath();
                context.arc(px(points[0]), py(points[0]), 5, 0, Math.PI * 2);
                context.fill();
                return;
            }
            context.beginPath();
            points.forEach((point, index) => {
                if (index === 0) context.moveTo(px(point), py(point));
                else context.lineTo(px(point), py(point));
            });
            context.stroke();
            if (annotation.kind === "arrow" && points.length >= 2) {
                const last = points[points.length - 1];
                const previous = points[points.length - 2];
                const angle = Math.atan2(py(last) - py(previous), px(last) - px(previous));
                const length = 11;
                context.beginPath();
                context.moveTo(px(last), py(last));
                context.lineTo(
                    px(last) - length * Math.cos(angle - Math.PI / 6),
                    py(last) - length * Math.sin(angle - Math.PI / 6)
                );
                context.moveTo(px(last), py(last));
                context.lineTo(
                    px(last) - length * Math.cos(angle + Math.PI / 6),
                    py(last) - length * Math.sin(angle + Math.PI / 6)
                );
                context.stroke();
            }
        };
        state.motionAnnotations.forEach(paint);
        if (draft) paint(draft);
        root.querySelectorAll("[data-motion-preview-status]").forEach((node) => {
            const label = state.motionPreviewSourceKind === "candidate"
                ? "候选真实界面"
                : "当前真实界面";
            const main = node.dataset.motionPreviewStatus === "main";
            node.textContent = `${label}${main ? "" : " · 局部"} · ${
                state.motionPreviewNodes.length
            } 个可识别元素 · ${state.motionAnnotations.length} 条标注`;
        });
    }

    function buildMotionAnnotationToolbar() {
        const toolbar = make("div", "module-codegen-ui-annotation-toolbar");
        toolbar.setAttribute("role", "toolbar");
        toolbar.setAttribute("aria-label", "动效标注工具");
        const canvas = () => root.querySelector(".module-codegen-ui-annotation-canvas");
        const updateTools = () => {
            toolbar.querySelectorAll(".module-codegen-ui-annotation-tool").forEach((item) => {
                const selected = item.dataset.annotationTool === state.motionAnnotationTool;
                item.classList.toggle("is-selected", selected);
                item.setAttribute("aria-pressed", String(selected));
            });
            canvas()?.classList.toggle("is-browse", state.motionAnnotationTool === "browse");
        };
        const updateActions = () => {
            toolbar.querySelector("[data-annotation-action='undo']").disabled =
                !state.motionAnnotations.length;
            toolbar.querySelector("[data-annotation-action='clear']").disabled =
                !state.motionAnnotations.length;
        };
        [
            ["browse", "浏览"],
            ["rect", "方框"],
            ["arrow", "箭头"],
            ["pen", "画笔"],
            ["text", "文字"]
        ].forEach(([tool, label]) => {
            const item = button(label, "", "module-codegen-ui-annotation-tool");
            item.dataset.annotationTool = tool;
            item.setAttribute("aria-pressed", String(state.motionAnnotationTool === tool));
            if (state.motionAnnotationTool === tool) item.classList.add("is-selected");
            item.addEventListener("click", () => {
                state.motionAnnotationTool = tool;
                postMotionPreview({ type: "mode", mode: tool === "browse" ? "interact" : "select" });
                updateTools();
                drawMotionAnnotations(canvas());
            });
            toolbar.append(item);
        });
        const note = make("input", "module-codegen-ui-annotation-note");
        note.value = state.motionAnnotationText;
        note.placeholder = "可补充标注说明";
        note.setAttribute("aria-label", "标注说明");
        note.addEventListener("input", () => {
            state.motionAnnotationText = note.value;
        });
        const undo = button("撤销", "", "module-codegen-ui-annotation-action");
        undo.dataset.annotationAction = "undo";
        undo.disabled = !state.motionAnnotations.length;
        undo.addEventListener("click", () => {
            state.motionAnnotations.pop();
            updateActions();
            drawMotionAnnotations(canvas());
        });
        const clear = button("清空", "", "module-codegen-ui-annotation-action");
        clear.dataset.annotationAction = "clear";
        clear.disabled = !state.motionAnnotations.length;
        clear.addEventListener("click", () => {
            state.motionAnnotations = [];
            postMotionPreview({ type: "highlight", selector: "" });
            updateActions();
            drawMotionAnnotations(canvas());
        });
        toolbar.append(note, undo, clear);
        globalThis.queueMicrotask(() => {
            updateTools();
            updateActions();
        });
        return toolbar;
    }

    function buildLiveMotionSurface({
        compact = false,
        detailed = false,
        target = "main"
    } = {}) {
        const source = currentMotionPreviewSource();
        const url = source.url;
        if (!url) {
            const fallback = make("div", "module-codegen-ui-live-preview-empty");
            fallback.append(
                make("strong", "", source.label),
                make("span", "", "请选择可用业务模块，或检查当前回环宿主是否仍在运行。")
            );
            if (state.session?.buildStatus === "READY") {
                const start = button("启动真实预览", "route", "module-codegen-ui-button is-small");
                start.disabled = state.busy;
                start.addEventListener("click", () => startPreview());
                fallback.append(start);
            }
            return fallback;
        }
        ensureMotionPreviewListener();
        state.motionPreviewOrigin = new URL(url).origin;
        const wrapper = make(
            "div",
            `module-codegen-ui-live-preview${compact ? " is-compact" : ""}${
                detailed ? " is-detail" : ""
            }${compact || detailed ? " is-passive" : ""}`
        );
        wrapper.dataset.motionPreviewSource = source.kind;
        if (detailed) wrapper.dataset.motionPreviewDetail = "";
        const frame = make("iframe", "module-codegen-ui-live-preview-frame");
        frame.dataset.motionPreviewFrame = target;
        frame.title = detailed ? "真实界面局部放大" : "真实模块动效预览";
        frame.src = url;
        frame.loading = compact ? "lazy" : "eager";
        frame.tabIndex = compact || detailed ? -1 : 0;
        frame.setAttribute("sandbox", "allow-scripts allow-same-origin");
        wrapper.append(frame);
        if (detailed) {
            const empty = make(
                "span",
                "module-codegen-ui-live-preview-detail-empty",
                "正在读取真实界面节点"
            );
            empty.dataset.motionDetailEmpty = "";
            const caption = make("span", "module-codegen-ui-live-preview-detail-caption");
            caption.dataset.motionDetailCaption = "";
            wrapper.append(empty, caption);
        } else {
            const canvas = make("canvas", "module-codegen-ui-annotation-canvas");
            canvas.tabIndex = 0;
            canvas.setAttribute(
                "aria-label",
                "动效标注画布，选择方框、箭头、画笔或文字工具后在预览上绘制"
            );
            if (state.motionAnnotationTool === "browse") canvas.classList.add("is-browse");
            let draft = null;
            const localPoint = (event) => {
                const rect = canvas.getBoundingClientRect();
                return [
                    clamp01((event.clientX - rect.left) / Math.max(1, rect.width)),
                    clamp01((event.clientY - rect.top) / Math.max(1, rect.height))
                ];
            };
            canvas.addEventListener("pointerdown", (event) => {
                if (state.motionAnnotationTool === "browse") return;
                event.preventDefault();
                canvas.setPointerCapture(event.pointerId);
                const point = localPoint(event);
                draft = {
                    kind: state.motionAnnotationTool,
                    points: state.motionAnnotationTool === "rect"
                            || state.motionAnnotationTool === "arrow"
                        ? [point, point]
                        : [point]
                };
                drawMotionAnnotations(canvas, draft);
            });
            canvas.addEventListener("pointermove", (event) => {
                if (!draft) return;
                const point = localPoint(event);
                if (draft.kind === "rect" || draft.kind === "arrow") {
                    draft.points = [draft.points[0], point];
                } else {
                    draft.points.push(point);
                    if (draft.points.length > 128) draft.points.shift();
                }
                drawMotionAnnotations(canvas, draft);
            });
            const finish = (event) => {
                if (!draft) return;
                event.preventDefault();
                const finished = draft;
                draft = null;
                if (state.motionAnnotations.length >= 16) {
                    notify("一次最多添加 16 条标注。", { error: true });
                    drawMotionAnnotations(canvas);
                    return;
                }
                state.motionAnnotationSequence += 1;
                const annotation = {
                    annotationId: `annotation-${state.motionAnnotationSequence}`,
                    kind: finished.kind,
                    points: finished.points,
                    text: text(state.motionAnnotationText),
                    targetNode: "",
                    selector: "",
                    sourceHint: "",
                    nodes: []
                };
                state.motionAnnotations.push(annotation);
                root.querySelectorAll("[data-annotation-action]").forEach((action) => {
                    action.disabled = false;
                });
                state.motionPreviewRequestId += 1;
                postMotionPreview({
                    type: "region",
                    requestId: state.motionPreviewRequestId,
                    annotationId: annotation.annotationId,
                    points: annotation.points
                });
                drawMotionAnnotations(canvas);
            };
            canvas.addEventListener("pointerup", finish);
            canvas.addEventListener("pointercancel", finish);
            wrapper.append(canvas);
        }
        if (!compact && !detailed) wrapper.append(buildMotionAnnotationToolbar());
        const resize = () => {
            if (detailed) updateMotionDetailZoom(wrapper);
            else drawMotionAnnotations(wrapper.querySelector(".module-codegen-ui-annotation-canvas"));
        };
        globalThis.queueMicrotask(resize);
        globalThis.requestAnimationFrame?.(() => {
            resize();
            globalThis.requestAnimationFrame?.(resize);
        });
        if (typeof ResizeObserver === "function") {
            new ResizeObserver(resize).observe(wrapper);
        }
        frame.addEventListener("load", () => {
            postMotionPreview({
                type: "mode",
                mode: target === "main" && !detailed ? "select" : "interact"
            }, target);
            postMotionPreview({
                type: "scan",
                requestId: ++state.motionPreviewRequestId
            }, target);
            syncMotionPreviewSelection();
            resize();
        });
        return wrapper;
    }

    function buildMotionPreviewPane(kind) {
        const isMain = kind === "interface1";
        const panel = make(
            "section",
            `module-codegen-ui-motion-preview-pane ${isMain ? "is-main" : "is-mini"}`
        );
        const source = currentMotionPreviewSource();
        const live = Boolean(source.url);
        const head = make("header", "module-codegen-ui-motion-panel-head");
        const sourceLabel = source.kind === "candidate"
            ? "候选真实界面"
            : source.kind === "current" ? "当前真实界面" : "真实界面不可用";
        const status = make(
            "span",
            "",
            live
                ? `${sourceLabel} · ${
                    state.motionPreviewNodes.length
                } 个可识别元素 · ${state.motionAnnotations.length} 条标注`
                : source.label
        );
        status.dataset.motionPreviewStatus = isMain ? "main" : "mini";
        head.append(make("strong", "", isMain ? "界面 1" : "界面 2"), status);
        const previewIsDetail = isMain
            ? state.motionPreviewFocus === "detail"
            : state.motionPreviewFocus === "overview";
        const surface = live
            ? buildLiveMotionSurface({
                compact: !isMain,
                detailed: previewIsDetail,
                target: isMain ? "main" : "detail"
            })
            : previewIsDetail
                ? buildMotionDetailSurface(!isMain)
                : buildMotionOverviewSurface(!isMain);
        if (isMain) {
            panel.append(head, surface);
        } else {
            const swap = make("div", "module-codegen-ui-motion-swap");
            const canSwap = live
                || Boolean(selectedMotionHook())
                || state.motionAnnotations.length > 0;
            swap.setAttribute("role", "button");
            swap.setAttribute("tabindex", canSwap ? "0" : "-1");
            swap.setAttribute("aria-disabled", String(!canSwap));
            swap.setAttribute("aria-label", "点击交换界面 1 与界面 2");
            swap.append(surface, make(
                "span",
                "module-codegen-ui-motion-swap-hint",
                canSwap ? "点击与界面 1 互换" : "真实预览不可用"
            ));
            if (canSwap) {
                swap.addEventListener("click", toggleMotionPreviewFocus);
                swap.addEventListener("keydown", (event) => {
                    if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        toggleMotionPreviewFocus();
                    }
                });
            } else {
                swap.classList.add("is-disabled");
            }
            panel.append(head, swap);
        }
        return panel;
    }

    function buildMotionCandidateActions(session) {
        const actions = make("div", "module-codegen-ui-motion-progress-actions");
        if (!session) return actions;

        if (session.buildStatus === "READY") {
            const previewAction = codegenPreviewAction(session);
            if (previewAction.kind === "open") {
                actions.append(previewLink(
                    previewAction.url,
                    previewAction.label,
                    "module-codegen-ui-button is-small"
                ));
            } else {
                const previewButton = button(
                    previewAction.label,
                    "route",
                    "module-codegen-ui-button is-small"
                );
                previewButton.disabled = state.busy || previewAction.kind !== "start";
                previewButton.addEventListener("click", () => startPreview());
                actions.append(previewButton);
            }
        }

        const rebuild = button(
            "重新构建",
            "spark",
            "module-codegen-ui-button is-small"
        );
        rebuild.disabled = state.busy
            || session.status === "APPLIED"
            || session.steps.every((step) => step.status === "ROLLED_BACK");
        rebuild.addEventListener("click", rebuildCandidate);
        actions.append(rebuild);

        if (session.buildStatus === "READY"
                && session.previewStatus === "READY"
                && !session.applyVersionId) {
            const apply = button(
                "应用版本",
                "shield",
                "module-codegen-ui-button is-primary is-small"
            );
            apply.disabled = state.busy;
            apply.addEventListener("click", applyVersion);
            actions.append(apply);
        }
        return actions;
    }

    function buildMotionProgressSteps(session) {
        const list = make("div", "module-codegen-ui-step-list");
        session.steps.forEach((step) => {
            const row = make("div", "module-codegen-ui-step-row");
            const copy = make("div", "module-codegen-ui-step-copy");
            copy.append(
                make("strong", "", step.title),
                make("span", "", `${step.path} · ${step.bytes} B`)
            );
            const status = make(
                "span",
                `module-codegen-ui-step-status is-${step.status.toLowerCase()}`
            );
            status.textContent = step.status;
            const rollback = button(
                "回滚",
                "route",
                "module-codegen-ui-icon-button"
            );
            rollback.title = "回滚此步及后续步骤";
            rollback.setAttribute("aria-label", `回滚 ${step.title} 及后续步骤`);
            rollback.disabled = state.busy || step.status === "ROLLED_BACK";
            rollback.addEventListener("click", () => rollbackStep(step));
            row.append(copy, status, rollback);
            list.append(row);
        });
        return list;
    }

    function buildMotionProgressPanel() {
        const session = state.session;
        const currentTask = state.generation?.mode === "motion" ? state.generation : null;
        const task = !session || currentTask?.sessionId === session.sessionId ? currentTask : null;
        const progress = generationProgress(task, session);
        const stage = session?.status === "APPLIED" ? "候选已应用" : progress.stage;
        const key = "motionProgressExpanded";
        const expanded = state[key];
        const panel = make(
            "section",
            `module-codegen-ui-motion-progress${expanded ? " is-expanded" : ""}`
        );
        const toggle = make("button", "module-codegen-ui-motion-progress-toggle");
        toggle.type = "button";
        toggle.setAttribute("aria-expanded", String(expanded));
        const heading = make("strong", "", stage);
        heading.setAttribute("role", "status");
        const elapsedText = generationElapsed(task, session);
        const elapsed = make("span", "", elapsedText);
        if (elapsedText && task && !task.finishedAt && !rollbackProgress(session)) {
            elapsed.dataset.generationElapsed = "";
        }
        toggle.append(
            icon("spark", 18),
            heading,
            elapsed,
            make("span", "module-codegen-ui-motion-progress-chevron", expanded ? "⌃" : "⌄")
        );
        toggle.addEventListener("click", () => {
            state[key] = !state[key];
            const current = buildMotionProgressPanel();
            panel.replaceWith(current);
            current.querySelector("button").focus();
        });
        panel.append(toggle);
        if (task && !task.finishedAt && !task.sessionId && (task.planning || task.stage !== "VALIDATING")) {
            const stop = make("button", "module-codegen-ui-button is-small",
                task.stopping ? "正在停止…" : "停止生成");
            stop.type = "button";
            stop.disabled = Boolean(task.submitting || task.stopping);
            stop.addEventListener("click", () => stopGeneration(task));
            panel.append(stop);
        }
        const message = task?.reconnecting || task?.error ? progress.message
            : state.status || progress.message;
        if (message) panel.append(make("p", "module-codegen-ui-generation-message", message));
        if (progress.active && session?.status !== "APPLIED") {
            const indicator = make("progress", "module-codegen-ui-generation-indicator");
            indicator.setAttribute("aria-label", stage);
            panel.append(indicator);
        }
        const details = make("div", "module-codegen-ui-motion-progress-details");
        details.inert = !expanded;
        details.hidden = !progress.steps.length && !session?.steps?.length;
        progress.steps.forEach(([label, status]) => {
            const row = make(
                "span",
                `module-codegen-ui-motion-progress-step is-${status}`
            );
            row.append(
                make("span", "module-codegen-ui-motion-progress-dot"),
                make("span", "", label),
                make("small", "", {
                    done: "已完成", pending: "待处理", failed: "失败", active: "进行中", stopped: "已停止"
                }[status])
            );
            details.append(row);
        });
        panel.append(buildMotionCandidateActions(session));
        if (session?.steps?.length) {
            details.append(
                make(
                    "span",
                    "module-codegen-ui-motion-progress-meta",
                    `${session.steps.length} 个文件步骤`
                ),
                buildMotionProgressSteps(session)
            );
        }
        panel.append(details);
        return panel;
    }

    function buildMotionComposerInput({ mode }) {
        const shell = make("div", "module-codegen-ui-motion-composer-input");
        const isApi = mode === "api";
        const input = make(
            isApi ? "input" : "textarea",
            `module-codegen-ui-motion-composer-field${isApi ? " is-api" : ""}`
        );
        if (isApi) {
            input.type = "password";
            input.autocomplete = "off";
            input.spellcheck = false;
            input.placeholder = "请输入 API";
        } else {
            input.value = state.motionPrompt;
            input.placeholder = "描述需要修改的动效";
            input.rows = 1;
            input.addEventListener("input", () => {
                state.motionPrompt = input.value;
            });
            input.addEventListener("keydown", (event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    input.form?.requestSubmit();
                }
            });
        }
        const confirm = button(
            "确认",
            isApi ? "shield" : "spark",
            "module-codegen-ui-motion-composer-confirm"
        );
        confirm.type = "submit";
        const syncDisabled = () => {
            confirm.disabled = state.busy || !text(input.value);
        };
        input.addEventListener("input", syncDisabled);
        syncDisabled();
        shell.append(input, confirm);
        return { shell, input };
    }

    function buildMotionRequestComposer() {
        const mode = motionComposerMode({
            configured: state.globalModelConfigured,
            generating: state.motionGenerating
        });
        const composer = make("section", "module-codegen-ui-motion-composer");
        const head = make("header", "module-codegen-ui-motion-composer-head");
        head.append(
            make("strong", "", mode === "api" ? "连接 AI" : "修改需求"),
            make(
                "span",
                "",
                mode === "api"
                    ? "API Key 仅保存在本机 AI 服务内存中"
                    : "Enter 确认，Shift + Enter 换行"
            )
        );
        const form = make("form", "module-codegen-ui-motion-composer-form");
        const { shell, input } = buildMotionComposerInput({ mode });
        form.append(shell);
        form.addEventListener("submit", (event) => {
            event.preventDefault();
            if (mode === "api") {
                const apiKey = input.value;
                input.value = "";
                saveMotionApiKey(apiKey);
                return;
            }
            generate("motion");
        });
        composer.append(head, form);
        return composer;
    }

    function buildMotionComposerRegion() {
        const region = make("div", "module-codegen-ui-motion-composer-region");
        if (state.generation?.mode === "motion" || state.session) {
            region.append(buildMotionProgressPanel());
        }
        if (!state.motionGenerating) {
            region.append(buildMotionRequestComposer());
        }
        return region;
    }

    function buildMotionWorkspace() {
        selectedMotionHook();
        const workspace = make("div", "module-codegen-ui-motion-studio");
        const side = make("aside", "module-codegen-ui-motion-side");
        side.append(buildMotionSideTabs());
        if (state.motionSideMode === "rollback") {
            side.append(buildMotionRollbackPanel());
        } else {
            side.append(
                buildMotionPreviewPane("interface2"),
                buildMotionHookPanel()
            );
        }
        workspace.append(
            buildMotionPreviewPane("interface1"),
            side,
            buildMotionComposerRegion()
        );
        return workspace;
    }

    function modelKeyInput(placeholder) {
        const input = make("input", "module-codegen-ui-input");
        input.type = "password";
        input.autocomplete = "off";
        input.spellcheck = false;
        input.placeholder = placeholder;
        return input;
    }

    function openModuleModelSettings() {
        const dialog = make("dialog", "module-codegen-ui-api-dialog");
        const body = make("div", "module-codegen-ui-api-dialog-form");
        const title = make("h2", "", "模组设置");
        title.id = "module-codegen-model-settings-title";
        dialog.setAttribute("aria-labelledby", title.id);
        const source = make("select", "module-codegen-ui-select");
        for (const [value, label] of [["global", "全局 AI"], ["module", "模组专用"]]) {
            const option = make("option", "", label);
            option.value = value;
            source.append(option);
        }
        source.value = state.modelSource;
        const field = (label, input) => {
            const row = make("label", "module-codegen-ui-field");
            row.append(make("span", "module-codegen-ui-label", label), input);
            return row;
        };
        const planStatus = make("input", "");
        planStatus.type = "checkbox";
        planStatus.checked = state.showPlanStatus;
        planStatus.addEventListener("change", () => {
            state.showPlanStatus = planStatus.checked;
            try {
                globalThis.localStorage.setItem(PLAN_STATUS_KEY, String(planStatus.checked));
            } catch {
                // 当前视图仍保留设置。
            }
            render();
        });
        const statusLabel = make("label", "module-codegen-ui-plan-status-setting");
        statusLabel.append(planStatus, document.createTextNode("显示逐条计划状态"));
        const provider = make("form", "module-codegen-ui-api-dialog-form");
        const baseUrl = make("input", "module-codegen-ui-input");
        baseUrl.type = "url";
        baseUrl.required = true;
        baseUrl.placeholder = "https://provider.example/v1";
        const model = make("input", "module-codegen-ui-input");
        model.required = true;
        model.maxLength = 128;
        const apiKey = modelKeyInput("请输入模组专用 API Key");
        apiKey.required = true;
        const error = make("p", "module-codegen-ui-api-dialog-error");
        error.setAttribute("role", "alert");
        const globalSettings = make("button", "module-codegen-ui-button", "打开全局 AI 设置");
        globalSettings.type = "button";
        globalSettings.disabled = typeof context.openSettings !== "function";
        globalSettings.addEventListener("click", () => {
            dialog.close();
            context.openSettings("ai");
        });
        const save = make("button", "module-codegen-ui-button is-primary", "保存模组 API");
        save.type = "submit";
        const clear = make("button", "module-codegen-ui-button", "清除模组凭据");
        clear.type = "button";
        const done = make("button", "module-codegen-ui-button", "完成");
        done.type = "button";
        done.addEventListener("click", () => dialog.close());
        const actions = make("footer", "module-codegen-ui-api-dialog-actions");
        actions.append(clear, save);
        provider.append(field("Base URL", baseUrl), field("模型", model), field("API Key", apiKey), actions);
        const outputLimit = make("input", "module-codegen-ui-input");
        outputLimit.type = "number";
        outputLimit.min = "1";
        outputLimit.max = "2147483647";
        outputLimit.step = "1";
        outputLimit.placeholder = "使用默认上限";
        outputLimit.value = state.codegenMaxOutputTokens ? String(state.codegenMaxOutputTokens) : "";
        const saveOutputLimit = make("button", "module-codegen-ui-button", "保存输出上限");
        saveOutputLimit.type = "button";
        saveOutputLimit.disabled = state.codegenMaxOutputTokens === null;
        saveOutputLimit.addEventListener("click", async () => {
            if (!outputLimit.reportValidity()) return;
            saveOutputLimit.disabled = true;
            error.textContent = "";
            try {
                const updated = await request(modelSettingsPath("global"), {
                    method: "PUT",
                    body: { codegenMaxOutputTokens: outputLimit.value ? outputLimit.valueAsNumber : 0 }
                });
                applyModelSettings("global", updated);
                globalThis.dispatchEvent(new Event("orderly-ai-settings-changed"));
                notify("生成器输出上限已保存。");
            } catch (failure) {
                error.textContent = failure.message;
            } finally {
                saveOutputLimit.disabled = false;
            }
        });
        const limitLabel = field("生成器单次输出上限（token）", outputLimit);
        const limitHelp = make("p", "module-codegen-ui-empty-small",
            "留空时 DeepSeek 每次最多输出 262,144 token，自定义模式使用模型服务的默认值。仅应用于模块与动效生成。");
        const repairPerError = make("input", "module-codegen-ui-input");
        const repairTotal = make("input", "module-codegen-ui-input");
        for (const [input, max] of [[repairPerError, 3], [repairTotal, 6]]) {
            input.type = "number";
            input.min = "1";
            input.max = String(max);
            input.step = "1";
            input.required = true;
            input.disabled = true;
        }
        const repairSave = make("button", "module-codegen-ui-button", "保存自动修复次数");
        repairSave.type = "button";
        repairSave.disabled = true;
        const repairNotice = make("p", "module-codegen-ui-empty-small",
            "自动修复始终开启，可能产生额外模型用量。达到任一上限后暂停。");
        repairNotice.setAttribute("role", "status");
        function showRepairSettings(settings) {
            repairPerError.value = String(settings.perError);
            repairTotal.value = String(settings.total);
            repairPerError.disabled = repairTotal.disabled = repairSave.disabled = false;
        }
        repairSave.addEventListener("click", async () => {
            if (!repairPerError.reportValidity() || !repairTotal.reportValidity()) return;
            repairSave.disabled = true;
            error.textContent = "";
            try {
                const saved = await request("/api/codegen/repair-settings", {
                    method: "PUT", action: "save-codegen-repair-settings",
                    body: { perError: repairPerError.valueAsNumber, total: repairTotal.valueAsNumber }
                });
                showRepairSettings(saved);
                notify("自动修复次数已保存。");
            } catch (failure) {
                error.textContent = failure.message;
            } finally {
                repairSave.disabled = false;
            }
        });
        body.append(title, statusLabel, limitLabel, limitHelp, saveOutputLimit,
            field("每个错误最多自动修复次数", repairPerError), field("整单最多自动修复次数", repairTotal),
            repairNotice, repairSave, field("API 来源", source), globalSettings, provider, error, done);
        void request("/api/codegen/repair-settings").then(showRepairSettings).catch((failure) => {
            if (dialog.isConnected) repairNotice.textContent = "读取自动修复设置失败：" + failure.message;
        });
        dialog.append(body);
        dialog.addEventListener("close", () => {
            apiKey.value = "";
            dialog.remove();
        }, { once: true });

        function showSource(settings) {
            const dedicated = source.value === "module";
            provider.hidden = !dedicated;
            globalSettings.hidden = dedicated;
            if (dedicated) {
                baseUrl.value = settings?.mode === "CUSTOM" ? settings.baseUrl ?? "" : "";
                model.value = settings?.mode === "CUSTOM" ? settings.model ?? "" : "";
                clear.disabled = settings?.configured !== true;
            }
        }

        source.addEventListener("change", async () => {
            const selected = source.value;
            apiKey.value = "";
            error.textContent = "";
            selectModelSource(selected);
            showSource(null);
            const loadingDedicated = selected === "module";
            for (const control of [baseUrl, model, apiKey, save]) control.disabled = loadingDedicated;
            const settings = await refreshModelState(selected);
            if (source.value !== selected) return;
            for (const control of [baseUrl, model, apiKey, save]) control.disabled = false;
            showSource(settings);
        });

        async function updateDedicated(clearCredentials) {
            const body = clearCredentials ? undefined : {
                mode: "CUSTOM",
                baseUrl: baseUrl.value.trim(),
                model: model.value.trim(),
                apiKey: apiKey.value.trim(),
                verifyConnection: true
            };
            if (body && !body.apiKey) return;
            apiKey.value = "";
            source.disabled = true;
            save.disabled = true;
            clear.disabled = true;
            error.textContent = "";
            try {
                const settings = await request(modelSettingsPath("module"), {
                    method: clearCredentials ? "DELETE" : "PUT", action: "configure-codegen-model", body
                });
                applyModelSettings("module", settings);
                showSource(settings);
                notify(clearCredentials ? "模组凭据已清除。" : "模组 API 设置已保存。");
                render();
            } catch (failure) {
                error.textContent = failure.message;
            } finally {
                clear.disabled = state.modelSettings?.configured !== true;
                source.disabled = false;
                save.disabled = false;
            }
        }

        provider.addEventListener("submit", (event) => {
            event.preventDefault();
            if (!save.disabled) void updateDedicated(false);
        });
        clear.addEventListener("click", () => updateDedicated(true));
        showSource(state.modelSettings);
        root.append(dialog);
        dialog.showModal();
        if (state.codegenMaxOutputTokens === null) {
            void refreshModelState("global").then((settings) => {
                if (!dialog.isConnected || !settings) return;
                outputLimit.value = settings.codegenMaxOutputTokens ? String(settings.codegenMaxOutputTokens) : "";
                saveOutputLimit.disabled = false;
            });
        }
    }

    function buildHeaderActions() {
        const actions = make("div", "module-codegen-ui-header-actions");
        const settings = button(
            "模组设置",
            "settings",
            "module-codegen-ui-button is-small"
        );
        settings.disabled = state.mode === "motion"
            ? typeof context.openSettings !== "function" : state.busy;
        settings.addEventListener("click", () => state.mode === "module"
            ? openModuleModelSettings() : context.openSettings("ai"));
        actions.append(settings, buildTabs());
        return actions;
    }

    function render() {
        const shell = make("section", "module-codegen-ui-shell");
        if (state.mode === "module") shell.classList.add("is-module-workspace-shell");
        const header = make(
            "header",
            `module-codegen-ui-header${state.mode === "motion" ? " is-motion" : ""}`
        );
        const heading = make(
            "div",
            `module-codegen-ui-heading${state.mode === "motion" ? " is-motion" : ""}`
        );
        heading.append(make("h1", "", state.mode === "module" ? "模块生成" : "动效生成"));
        header.append(heading, buildHeaderActions());

        let layout;
        if (state.mode === "module") {
            layout = buildModuleWorkspace();
        } else {
            layout = buildMotionWorkspace();
        }
        shell.append(header, layout);

        if (state.status && state.mode === "module") {
            const status = make("p", "module-codegen-ui-status", state.status);
            status.setAttribute("role", "status");
            shell.append(status);
        }
        const keySelector = "input[data-model-key-source]";
        const previousKey = root.querySelector(keySelector);
        const nextKey = shell.querySelector(keySelector);
        const restoreKeyFocus = previousKey && document.activeElement === previousKey;
        if (previousKey && nextKey?.dataset.modelKeySource === previousKey.dataset.modelKeySource) {
            nextKey.value = previousKey.value;
        }
        if (previousKey) previousKey.value = "";

        const previous = root.querySelector(".is-module-workspace-shell");
        if (state.mode === "module" && previous) {
            const [previousHeader, previousWorkspace, previousStatus] = previous.children;
            const [nextHeader, nextWorkspace, nextStatus] = shell.children;
            previousHeader.replaceWith(nextHeader);
            // Keep the iframe container connected across re-renders.
            for (const [index, next] of [...nextWorkspace.children].entries()) {
                const old = previousWorkspace.children[index];
                if (next.classList.contains("module-codegen-ui-preview-panel")) {
                    const [head, body, status, clarification] = next.children;
                    const viewport = old.querySelector(".module-codegen-ui-preview-viewport");
                    old.children[0].replaceWith(head);
                    const nextViewport = body.firstElementChild;
                    viewport.firstElementChild.replaceWith(nextViewport.firstElementChild);
                    viewport.querySelector(".module-codegen-ui-preview-expand").disabled =
                        nextViewport.querySelector(".module-codegen-ui-preview-expand").disabled;
                    old.children[2].replaceWith(status);
                    const oldClarification = old.children[3];
                    if (!clarification) oldClarification?.remove();
                    else if (!oldClarification) old.append(clarification);
                    else if (oldClarification.querySelector("p").textContent !== clarification.querySelector("p").textContent
                            || oldClarification.dataset.task !== clarification.dataset.task) {
                        oldClarification.replaceWith(clarification);
                    }
                } else if (next.classList.contains("module-codegen-ui-module-side")) {
                    refreshModuleSidePanel(old, next);
                } else {
                    old.replaceWith(next);
                }
            }
            previousStatus?.remove();
            if (nextStatus) previous.append(nextStatus);
        } else {
            clearReportFlights();
            root.replaceChildren(shell);
        }
        flyNextReportCard();
        if (restoreKeyFocus && nextKey?.isConnected) nextKey.focus({ preventScroll: true });
        ensureModuleMirror();
        syncModuleMirrorFrames();
    }

    root.addEventListener("pointerdown", (event) => {
        const target = event.target;
        let changed = false;
        if (state.moduleTargetExpanded
                && !(target && typeof target.closest === "function"
                    && target.closest(".module-codegen-ui-target-panel"))) {
            state.moduleTargetExpanded = false;
            changed = true;
        }
        if (state.motionTargetExpanded
                && !(target && typeof target.closest === "function"
                    && target.closest(".module-codegen-ui-motion-target-panel"))) {
            state.motionTargetExpanded = false;
            changed = true;
        }
        if (changed) render();
    });
    root.addEventListener("keydown", (event) => {
        if (event.key !== "Escape") return;
        if (state.planClearOpen && !state.planOperation) {
            closeClearPlanControl();
            return;
        }
        if (state.moduleTargetExpanded || state.motionTargetExpanded) {
            state.moduleTargetExpanded = false;
            state.motionTargetExpanded = false;
            render();
        }
    });
    const syncPreviewAspectRatio = () => {
        root.style.setProperty("--module-codegen-preview-ratio", String(modulePreviewAspectRatio(globalThis.screen)));
        syncModuleMirrorSize();
    };
    syncPreviewAspectRatio();
    globalThis.addEventListener("resize", syncPreviewAspectRatio);
    globalThis.addEventListener("resize", clearReportFlights);
    globalThis.addEventListener("scroll", clearReportFlights, true);
    globalThis.addEventListener("focus", syncPreviewAspectRatio);
    globalThis.addEventListener("message", onModuleMirrorMessage);
    globalThis.addEventListener("pagehide", closeModuleMirror);
    const refreshGlobalAi = () => { void refreshModelState("global"); };
    globalThis.addEventListener("orderly-ai-settings-changed", refreshGlobalAi);
    const mirrorLifecycle = new MutationObserver(() => {
        if (root.isConnected) return;
        mirrorLifecycle.disconnect();
        mirrorResizeObserver?.disconnect();
        globalThis.removeEventListener("resize", syncPreviewAspectRatio);
        globalThis.removeEventListener("resize", clearReportFlights);
        globalThis.removeEventListener("scroll", clearReportFlights, true);
        clearReportFlights();
        globalThis.removeEventListener("focus", syncPreviewAspectRatio);
        globalThis.removeEventListener("message", onModuleMirrorMessage);
        globalThis.removeEventListener("pagehide", closeModuleMirror);
        globalThis.removeEventListener("orderly-ai-settings-changed", refreshGlobalAi);
        closeModuleMirror();
    });
    mirrorLifecycle.observe(document, { childList: true, subtree: true });
    if (state.generation?.session && (state.mode !== "module" || !state.sourceSessionId
            || state.generation.session.sessionId === state.sourceSessionId)) {
        applySession(state.generation.session);
    }
    render();
    void refreshPlanBook().then(() => { if (root.isConnected) render(); });
    refreshModelState();
    if (state.mode === "module" && state.modelSource === "module") refreshGlobalAi();
    if (state.generation && !state.generation.finishedAt) {
        if (state.mode === "module" && state.sourceSessionId && !state.session) {
            void restoreSession({ mode: "module", sourceSessionId: state.sourceSessionId });
        }
        if (state.mode === "module" && !state.sourceSessionId) {
            void request("/api/codegen/sessions").then((sessions) => {
                if (!root.isConnected || state.mode !== "module") return;
                const known = new Set(state.moduleSessions.map((entry) => entry.sessionId));
                state.moduleSessions = normalizeCodegenSessions([
                    ...state.moduleSessions, ...listOf(sessions).filter((entry) => !known.has(entry.sessionId))
                ]).filter((entry) => entry.mode === "module");
                render();
            }).catch(() => { /* The current session can still be restored by ID. */ });
        }
        pollGeneration(state.generation);
    } else {
        restoreSession({
            mode: state.mode,
            moduleId: state.moduleTarget,
            sourceSessionId: state.mode === "module" ? state.sourceSessionId : "",
            preferredSessionId: (state.mode === "module" ? candidateSelection?.sessionId : "") ||
                state.generation?.sessionId,
            allowFallback: true
        });
    }
}
