import { icon } from "../src/icons.js";
import { createSidebarNoticeController } from "../src/sidebar-notice.js";

const SETTINGS_KEY = "orderly.settings.v1";
const MOTION_VALUES = new Set(["gentle", "minimal", "none"]);
const DESKTOP_SIDEBAR_QUERY = "(min-width: 821px)";
const AI_CALL_RUNNING_MS = 1200;
const AI_CALL_RESULT_HOLD_MS = 2600;
const AI_CALL_RESULT_EXIT_MS = 180;

function readSettings() {
    try {
        const parsed = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}");
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed
            : {};
    } catch {
        return {};
    }
}

function updateSettings(patch) {
    try {
        localStorage.setItem(SETTINGS_KEY, JSON.stringify({
            ...readSettings(),
            ...patch
        }));
    } catch {
        // 预览设置不可写时仍允许刷新页面，由当前界面状态继续工作。
    }
}

function delay(milliseconds) {
    return new Promise((resolve) => {
        window.setTimeout(resolve, Math.max(0, milliseconds));
    });
}

function previewModuleButton() {
    const buttons = [...document.querySelectorAll(".nav-item--module[data-module-id]")];
    return buttons.find((button) => button.classList.contains("is-active"))
        || buttons.find((button) => button.getClientRects().length > 0)
        || buttons[0]
        || null;
}

function positionPreviewAiResult(result, button) {
    const sidebar = document.querySelector("#sidebar");
    if (!result || !button?.isConnected || !sidebar
        || !window.matchMedia(DESKTOP_SIDEBAR_QUERY).matches) {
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

async function playAiModuleCallSequence(button, hint, defaultHint) {
    if (button.dataset.playing === "true") {
        return;
    }
    const moduleButton = previewModuleButton();
    const resultLayer = document.querySelector("#nav-ai-result-layer");
    if (!moduleButton || !resultLayer) {
        hint.textContent = "未找到可预览的模块导航，无法播放 AI 调用动效。";
        return;
    }
    if (document.querySelector(".nav-item[data-ai-activity]")) {
        hint.textContent = "侧栏已有 AI 模块调用状态，未叠加预览动效。";
        return;
    }

    const root = document.documentElement;
    const previousMotion = root.dataset.motion || "gentle";
    button.dataset.playing = "true";
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    hint.textContent = "正在预览 AI 调用模块：侧栏进度条后将显示成功标记；不会请求模型或执行 Action。";
    if (previousMotion === "none") {
        root.dataset.motion = "gentle";
    }
    root.dataset.orderlyPreviewAiCallPlaying = "true";

    let progress = null;
    let result = null;
    let openedMobileSidebar = false;
    let resultHint = "AI 调用模块动效播放完成。";
    try {
        const sidebar = document.querySelector("#sidebar");
        if (window.matchMedia("(max-width: 820px)").matches
            && sidebar && !sidebar.classList.contains("is-open")) {
            document.querySelector("#mobile-menu")?.click();
            openedMobileSidebar = sidebar.classList.contains("is-open");
            if (openedMobileSidebar) {
                await delay(220);
            }
        }
        moduleButton.dataset.aiActivity = "running";
        progress = element("span", "nav-ai-progress");
        progress.setAttribute("role", "progressbar");
        const moduleLabel = moduleButton.querySelector(".nav-copy strong")?.textContent?.trim() || "模块";
        progress.setAttribute("aria-label", `AI 正在调用${moduleLabel}`);
        moduleButton.append(progress);
        await delay(AI_CALL_RUNNING_MS);
        progress.remove();

        result = element("span", "nav-ai-result");
        const resultIcon = element("span", "nav-ai-result__icon");
        resultIcon.innerHTML = icon("check-plain", 12);
        result.append(
            resultIcon,
            element("span", "sr-only", `AI 调用${moduleLabel}成功`)
        );
        result.setAttribute("role", "status");
        result.setAttribute("aria-live", "polite");
        result.dataset.phase = "success";
        result.dataset.moduleId = moduleButton.dataset.moduleId;
        moduleButton.dataset.aiActivity = "success";
        if (window.matchMedia(DESKTOP_SIDEBAR_QUERY).matches) {
            positionPreviewAiResult(result, moduleButton);
            resultLayer.append(result);
        } else {
            moduleButton.append(result);
        }
        await delay(AI_CALL_RESULT_HOLD_MS);
        result.classList.add("is-leaving");
        await delay(AI_CALL_RESULT_EXIT_MS);
        result.remove();
    } catch {
        resultHint = "AI 调用动效预览中断，未修改其他界面状态。";
    } finally {
        progress?.remove();
        result?.remove();
        delete moduleButton.dataset.aiActivity;
        delete root.dataset.orderlyPreviewAiCallPlaying;
        root.dataset.motion = previousMotion;
        if (openedMobileSidebar) {
            document.querySelector("#mobile-scrim")?.click();
        }
        button.dataset.playing = "false";
        button.disabled = false;
        button.setAttribute("aria-busy", "false");
        hint.textContent = resultHint;
        window.setTimeout(() => {
            if (button.dataset.playing !== "true") {
                hint.textContent = defaultHint;
            }
        }, 2200);
    }
}

function createSidebarNoticePreview() {
    let controller = null;
    let dismissActive = null;
    let preparing = false;
    let layerNode = null;
    let followFrame = null;
    let followUntil = 0;

    const splitCssTokens = (value) => {
        const tokens = [];
        let depth = 0;
        let start = 0;
        for (let index = 0; index < value.length; index += 1) {
            const character = value[index];
            if (character === "(") {
                depth += 1;
            } else if (character === ")") {
                depth = Math.max(0, depth - 1);
            } else if (/\s/.test(character) && depth === 0) {
                const token = value.slice(start, index).trim();
                if (token) tokens.push(token);
                start = index + 1;
            }
        }
        const finalToken = value.slice(start).trim();
        if (finalToken) tokens.push(finalToken);
        return tokens;
    };

    const cssLengthToPixels = (value, percentageBasis) => {
        const normalized = String(value ?? "").trim();
        if (!normalized) return null;
        if (/^-?(?:\d+\.?\d*|\.\d+)px$/.test(normalized)) {
            return Number.parseFloat(normalized);
        }
        if (/^-?(?:\d+\.?\d*|\.\d+)%$/.test(normalized)) {
            return percentageBasis * Number.parseFloat(normalized) / 100;
        }
        const calc = normalized.match(
            /^calc\(\s*(-?(?:\d+\.?\d*|\.\d+))%\s*([+-])\s*(-?(?:\d+\.?\d*|\.\d+))px\s*\)$/
        );
        if (!calc) return null;
        const percentage = Number.parseFloat(calc[1]);
        const offset = Number.parseFloat(calc[3]) * (calc[2] === "-" ? -1 : 1);
        return percentageBasis * percentage / 100 + offset;
    };

    const rightClipInset = (sidebar, width) => {
        const clipPath = getComputedStyle(sidebar).clipPath;
        if (!clipPath || clipPath === "none") return 0;
        const inset = clipPath.match(/^inset\((.*)\)$/);
        if (!inset) return null;
        const tokens = splitCssTokens(inset[1]);
        const rightToken = tokens.length >= 3 ? tokens[1] : tokens.length === 2 ? tokens[1] : tokens[0];
        const parsed = cssLengthToPixels(rightToken, width);
        return parsed == null ? null : Math.max(0, Math.min(width, parsed));
    };

    const activeNotice = () => layerNode?.querySelector(
        '.module-sidebar-notice[data-notice-key="dev-preview-sidebar-notice"]'
    ) || null;

    const stopFollowing = () => {
        if (followFrame != null) {
            window.cancelAnimationFrame(followFrame);
            followFrame = null;
        }
        followUntil = 0;
    };

    const positionActiveNotice = () => {
        const notice = activeNotice();
        const sidebar = document.querySelector("#sidebar");
        if (!notice || !sidebar || !window.matchMedia(DESKTOP_SIDEBAR_QUERY).matches) {
            return;
        }
        const sidebarRect = sidebar.getBoundingClientRect();
        const rootStyle = getComputedStyle(document.documentElement);
        const collapsedWidth = Number.parseFloat(rootStyle.getPropertyValue("--sidebar-width"))
            || sidebarRect.width;
        const clipInset = rightClipInset(sidebar, sidebarRect.width);
        const visibleRight = clipInset == null
            ? sidebar.classList.contains("is-expanded")
                ? sidebarRect.right
                : Math.min(sidebarRect.right, sidebarRect.left + collapsedWidth)
            : sidebarRect.right - clipInset;
        const gap = Number.parseFloat(rootStyle.getPropertyValue("--space-3")) || 12;
        const viewportMargin = Number.parseFloat(rootStyle.getPropertyValue("--space-2")) || 8;
        const width = notice.getBoundingClientRect().width;
        const left = Math.max(
            viewportMargin,
            Math.min(visibleRight + gap, window.innerWidth - width - viewportMargin)
        );
        notice.style.left = `${left}px`;
    };

    const followSidebarMotion = (durationMs = 520) => {
        if (!activeNotice()) {
            return;
        }
        followUntil = Math.max(followUntil, performance.now() + durationMs);
        if (followFrame != null) {
            return;
        }
        const tick = () => {
            followFrame = null;
            positionActiveNotice();
            if (performance.now() < followUntil) {
                followFrame = window.requestAnimationFrame(tick);
            }
        };
        followFrame = window.requestAnimationFrame(tick);
    };

    const sidebar = document.querySelector("#sidebar");
    if (sidebar) {
        const sidebarObserver = new MutationObserver(() => followSidebarMotion());
        sidebarObserver.observe(sidebar, { attributes: true, attributeFilter: ["class"] });
        window.addEventListener("resize", () => followSidebarMotion(220), { passive: true });
    }

    return async function toggleSidebarNoticePreview(button, hint, defaultHint) {
        if (button.dataset.previewing === "true") {
            dismissActive?.();
            return;
        }
        if (preparing) {
            return;
        }
        const moduleButton = previewModuleButton();
        const layer = document.querySelector("#module-sidebar-notice-layer");
        if (!moduleButton || !layer) {
            hint.textContent = "未找到可预览的模块导航，无法播放侧栏通知。";
            return;
        }

        preparing = true;
        button.disabled = true;
        button.setAttribute("aria-busy", "true");
        hint.textContent = "正在准备模块侧栏通知快速预览；不会触发真实模块事件。";

        let openedMobileSidebar = false;
        try {
            const sidebar = document.querySelector("#sidebar");
            if (window.matchMedia("(max-width: 820px)").matches
                && sidebar && !sidebar.classList.contains("is-open")) {
                document.querySelector("#mobile-menu")?.click();
                openedMobileSidebar = sidebar.classList.contains("is-open");
                if (openedMobileSidebar) {
                    await delay(220);
                }
            }

            if (!controller) {
                layerNode = layer;
                controller = createSidebarNoticeController({
                    layer,
                    enterModule: async (moduleId) => {
                        hint.textContent = `已响应通知正文点击（${moduleId}）；预览不会切换真实模块。`;
                    },
                    onError: (error) => {
                        hint.textContent = `侧栏通知预览失败：${error instanceof Error ? error.message : String(error)}`;
                    }
                });
            }

            const moduleId = moduleButton.dataset.moduleId;
            const moduleTitle = moduleButton.querySelector(".nav-copy strong")?.textContent?.trim()
                || moduleId;
            const notice = controller.show(
                { moduleId, title: moduleTitle },
                {
                    key: "dev-preview-sidebar-notice",
                    title: `${moduleTitle}通知预览`,
                    mode: "transient",
                    durationMs: 12000,
                    width: window.matchMedia(DESKTOP_SIDEBAR_QUERY).matches ? 380 : 340,
                    height: window.matchMedia(DESKTOP_SIDEBAR_QUERY).matches ? 250 : 232,
                    renderBody(root) {
                        const eyebrow = element("p", "preview-sidebar-notice__eyebrow", "MODULE NOTICE");
                        const heading = element("strong", "preview-sidebar-notice__title", "模块已准备好下一步");
                        const copy = element(
                            "p",
                            "preview-sidebar-notice__copy",
                            `${moduleTitle}主动发出通知。真实通知可组合文字、图片与动效，点击正文进入模块。`
                        );
                        const status = element("span", "preview-sidebar-notice__status");
                        const statusIcon = element("span", "preview-sidebar-notice__status-icon");
                        statusIcon.setAttribute("aria-hidden", "true");
                        statusIcon.innerHTML = icon("check-plain", 13);
                        status.append(
                            statusIcon,
                            document.createTextNode("侧栏通知 · 12 秒后自动收起")
                        );
                        root.append(eyebrow, heading, copy, status);
                        return () => {
                            stopFollowing();
                            layerNode = null;
                            dismissActive = null;
                            button.dataset.previewing = "false";
                            button.setAttribute("aria-pressed", "false");
                            hint.textContent = defaultHint;
                            if (openedMobileSidebar) {
                                openedMobileSidebar = false;
                                document.querySelector("#mobile-scrim")?.click();
                            }
                        };
                    },
                    actions: [
                        {
                            id: "later",
                            label: "稍后",
                            closeOnSelect: true,
                            onSelect: async () => {}
                        },
                        {
                            id: "open",
                            label: "知道了",
                            tone: "primary",
                            closeOnSelect: true,
                            onSelect: async () => {}
                        }
                    ]
                }
            );
            dismissActive = notice.dismiss;
            positionActiveNotice();
            followSidebarMotion();
            button.dataset.previewing = "true";
            button.setAttribute("aria-pressed", "true");
            hint.textContent = "正在预览模块侧栏通知；点击正文、关闭按钮或“知道了”可退出。再次点击控制条按钮也可收起。";
        } catch (error) {
            if (openedMobileSidebar) {
                document.querySelector("#mobile-scrim")?.click();
            }
            hint.textContent = `侧栏通知预览失败：${error instanceof Error ? error.message : String(error)}`;
        } finally {
            preparing = false;
            button.disabled = false;
            button.setAttribute("aria-busy", "false");
        }
    };
}

function element(tagName, className = "", text = "") {
    const node = document.createElement(tagName);
    if (className) {
        node.className = className;
    }
    if (text) {
        node.textContent = text;
    }
    return node;
}

function createPreviewDemoDialog(trigger, hint, defaultHint) {
    const dialog = element("dialog", "preview-demo-dialog");
    dialog.id = "preview-demo-dialog";
    dialog.setAttribute("aria-labelledby", "preview-demo-title");
    dialog.setAttribute("aria-describedby", "preview-demo-description");

    const frame = element("div", "preview-demo-dialog__frame");
    const head = element("header", "preview-demo-dialog__head");
    const heading = element("div", "preview-demo-dialog__heading");
    const badge = element("span", "preview-demo-dialog__badge");
    badge.innerHTML = icon("spark", 15);
    badge.append(document.createTextNode("AI 调用预览"));
    const title = element("h2", "", "确认调用待办模块？");
    title.id = "preview-demo-title";
    const description = element(
        "p",
        "",
        "这次演示会展示一次写入动作的确认弹窗。它只操作预览界面，不会请求模型、写入文件或执行 Action。"
    );
    description.id = "preview-demo-description";
    heading.append(badge, title, description);

    const closeButton = element("button", "preview-demo-dialog__close");
    closeButton.type = "button";
    closeButton.setAttribute("aria-label", "关闭弹窗演示");
    closeButton.title = "关闭（Esc）";
    closeButton.innerHTML = icon("close", 17);
    head.append(heading, closeButton);

    const body = element("div", "preview-demo-dialog__body");
    const actionLine = element("div", "preview-demo-dialog__action");
    const actionIcon = element("span", "preview-demo-dialog__action-icon");
    actionIcon.innerHTML = icon("route", 20);
    const actionCopy = element("div", "preview-demo-dialog__action-copy");
    actionCopy.append(
        element("strong", "", "在今日清单中创建一条待办"),
        element("span", "", "AI 将调用“待办”模块，参数会先经过宿主校验。")
    );
    const risk = element("span", "preview-demo-dialog__risk", "写入");
    actionLine.append(actionIcon, actionCopy, risk);

    const facts = element("dl", "preview-demo-dialog__facts");
    [
        ["目标模块", "待办"],
        ["动作类型", "创建待办"],
        ["保护措施", "执行前快照 · 可回滚"]
    ].forEach(([label, value]) => {
        facts.append(element("dt", "", label), element("dd", "", value));
    });

    const note = element("p", "preview-demo-dialog__note");
    const noteIcon = element("span", "preview-demo-dialog__note-icon");
    noteIcon.innerHTML = icon("shield", 16);
    note.append(
        noteIcon,
        document.createTextNode("风险确认、审计记录与回滚能力由宿主统一担保。")
    );
    body.append(actionLine, facts, note);

    const footer = element("footer", "preview-demo-dialog__actions");
    const cancelButton = element("button", "secondary-button", "取消");
    cancelButton.type = "button";
    const confirmButton = element("button", "primary-button", "确认调用");
    confirmButton.type = "button";
    const confirmIcon = element("span", "preview-demo-dialog__confirm-icon");
    confirmIcon.innerHTML = icon("check-plain", 15);
    confirmButton.prepend(confirmIcon);
    footer.append(cancelButton, confirmButton);

    frame.append(head, body, footer);
    dialog.append(frame);

    const confirmedHint = "自定义弹窗演示已确认；未执行任何 Action，也未修改宿主数据。";
    const closeDialog = (returnValue = "") => {
        hint.textContent = returnValue === "confirm" ? confirmedHint : defaultHint;
        if (dialog.open) {
            dialog.close(returnValue);
        }
    };

    closeButton.addEventListener("click", () => closeDialog());
    cancelButton.addEventListener("click", () => closeDialog());
    confirmButton.addEventListener("click", () => closeDialog("confirm"));
    dialog.addEventListener("click", (event) => {
        if (event.target === dialog) {
            closeDialog();
        }
    });
    dialog.addEventListener("close", () => {
        if (dialog.returnValue !== "confirm") {
            hint.textContent = defaultHint;
        }
        window.queueMicrotask(() => trigger.focus({ preventScroll: true }));
    });

    return dialog;
}

function createConsole() {
    const consoleNode = element("aside", "preview-console");
    consoleNode.dataset.collapsed = "false";
    consoleNode.setAttribute("aria-label", "UI 热预览控制台");

    const brand = element("div", "preview-console__brand");
    brand.append(
        element("strong", "", "UI PREVIEW"),
        element("small", "", "源码热更新")
    );

    const themeLabel = element("label", "", "主题");
    const themeSelect = document.createElement("select");
    themeSelect.id = "preview-theme";
    themeSelect.setAttribute("aria-label", "预览主题");
    themeLabel.append(themeSelect);

    const motionLabel = element("label", "", "动效");
    const motionSelect = document.createElement("select");
    motionSelect.id = "preview-motion";
    motionSelect.setAttribute("aria-label", "预览动效档位");
    [
        ["gentle", "灵动"],
        ["minimal", "克制"],
        ["none", "关闭"]
    ].forEach(([value, label]) => {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = label;
        motionSelect.append(option);
    });
    motionLabel.append(motionSelect);

    const actions = element("div", "preview-console__actions");

    const aiMotionButton = element("button", "preview-console__ai-motion", "AI 调用");
    aiMotionButton.type = "button";
    aiMotionButton.dataset.playing = "false";
    aiMotionButton.title = "播放 AI 调用模块时的侧栏进度与成功标记动效，仅操作预览界面";

    const sidebarNoticeButton = element(
        "button",
        "preview-console__sidebar-notice",
        "侧栏通知"
    );
    sidebarNoticeButton.type = "button";
    sidebarNoticeButton.dataset.previewing = "false";
    sidebarNoticeButton.setAttribute("aria-pressed", "false");
    sidebarNoticeButton.title = "快速预览模块主动发起的侧栏通知，仅操作预览界面";

    const dialogButton = element("button", "preview-console__dialog", "弹窗");
    dialogButton.type = "button";
    dialogButton.title = "打开自定义 AI 调用确认弹窗演示，仅操作预览界面";
    dialogButton.setAttribute("aria-haspopup", "dialog");

    const scopesButton = element("button", "preview-console__scopes", "挂点");
    scopesButton.type = "button";
    scopesButton.title = "显示所有 data-motion-scope 挂点";

    const reloadButton = element("button", "preview-console__replay", "重播");
    reloadButton.type = "button";
    reloadButton.title = "刷新页面并重播进入动效";

    const toggleButton = element("button", "preview-console__toggle", "−");
    toggleButton.type = "button";
    toggleButton.title = "收起或展开预览控制台（Alt+P）";
    toggleButton.setAttribute("aria-label", "收起或展开预览控制台");

    const hint = element(
        "p",
        "preview-console__hint",
        "框架样式即时 HMR；主题与模块 CSS 修改后自动刷新。Alt+P 收起。"
    );

    actions.append(
        aiMotionButton,
        sidebarNoticeButton,
        dialogButton,
        scopesButton,
        reloadButton
    );

    consoleNode.append(
        brand,
        themeLabel,
        motionLabel,
        actions,
        toggleButton,
        hint
    );

    const settings = readSettings();
    motionSelect.value = MOTION_VALUES.has(settings.motion) ? settings.motion : "gentle";

    motionSelect.addEventListener("change", () => {
        updateSettings({ motion: motionSelect.value });
        location.reload();
    });

    themeSelect.addEventListener("change", () => {
        updateSettings({ theme: themeSelect.value });
        location.reload();
    });

    const defaultHint = hint.textContent;
    const demoDialog = createPreviewDemoDialog(dialogButton, hint, defaultHint);
    const toggleSidebarNoticePreview = createSidebarNoticePreview();
    aiMotionButton.addEventListener("click", () => {
        void playAiModuleCallSequence(aiMotionButton, hint, defaultHint);
    });
    sidebarNoticeButton.addEventListener("click", () => {
        void toggleSidebarNoticePreview(sidebarNoticeButton, hint, defaultHint);
    });
    dialogButton.addEventListener("click", () => {
        if (demoDialog.open) {
            demoDialog.focus();
            return;
        }
        demoDialog.returnValue = "";
        hint.textContent = "正在演示自定义 AI 调用确认弹窗；按 Esc、点击遮罩或关闭按钮均可退出。";
        demoDialog.showModal();
    });

    scopesButton.addEventListener("click", () => {
        const enabled = document.documentElement.dataset.orderlyPreviewScopes !== "true";
        document.documentElement.dataset.orderlyPreviewScopes = String(enabled);
        scopesButton.setAttribute("aria-pressed", String(enabled));
    });
    scopesButton.setAttribute("aria-pressed", "false");

    reloadButton.addEventListener("click", () => location.reload());

    toggleButton.addEventListener("click", () => {
        const collapsed = consoleNode.dataset.collapsed !== "true";
        consoleNode.dataset.collapsed = String(collapsed);
        toggleButton.textContent = collapsed ? "+" : "−";
    });

    return { consoleNode, themeSelect, demoDialog };
}

async function hydrateThemes(themeSelect) {
    try {
        const response = await fetch("/api/themes", {
            headers: { Accept: "application/json" },
            cache: "no-store"
        });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        const payload = await response.json();
        const themes = Array.isArray(payload?.items) ? payload.items : [];
        const settings = readSettings();
        const validThemeIds = new Set(themes.map((theme) => theme.id));
        const selected = validThemeIds.has(settings.theme)
            ? settings.theme
            : themes.find((theme) => theme.default === true)?.id || "";

        themeSelect.replaceChildren();
        if (themes.length === 0) {
            const option = document.createElement("option");
            option.value = "";
            option.textContent = "内置安全外观";
            themeSelect.append(option);
            themeSelect.disabled = true;
            return;
        }
        themes.forEach((theme) => {
            const option = document.createElement("option");
            option.value = theme.id;
            option.textContent = theme.label || theme.id;
            option.selected = theme.id === selected;
            themeSelect.append(option);
        });
    } catch {
        const option = document.createElement("option");
        option.value = "";
        option.textContent = "主题目录不可用";
        themeSelect.replaceChildren(option);
        themeSelect.disabled = true;
    }
}

function install() {
    if (document.querySelector(".preview-console")) {
        return;
    }
    const { consoleNode, themeSelect, demoDialog } = createConsole();
    document.body.append(consoleNode, demoDialog);
    hydrateThemes(themeSelect);

    document.addEventListener("keydown", (event) => {
        if (!event.altKey || event.key.toLowerCase() !== "p") {
            return;
        }
        event.preventDefault();
        const toggle = consoleNode.querySelector(".preview-console__toggle");
        toggle?.click();
    });
}

if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", install, { once: true });
} else {
    install();
}
import "./calendar-layout.js";
