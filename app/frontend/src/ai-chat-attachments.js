const MAX_FILES = 3;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_TEXT = 16000;
const DRAFT_TTL_MS = 10 * 60 * 1000;
const FILE_EXTENSION = /\.(txt|md|csv|json|pdf|docx)$/i;

export function attachmentFileError(file) {
    if (!FILE_EXTENSION.test(file.name)) return "仅支持 TXT、MD、CSV、JSON、PDF、DOCX。";
    if ([...file.name].length > 160) return "文件名不能超过 160 个字符。";
    if (file.size > MAX_BYTES) return "单个附件不能超过 5 MiB。";
    if (file.size === 0) return "空文件不能作为附件。";
    return "";
}

export function mountAiChatAttachments(dock, {
    launcher, composer, read, loadDestination, state, openComposer, changed, notice
}) {
    const picker = dock.querySelector("#ai-chat-attachment-input");
    const attachButton = dock.querySelector("#ai-chat-attach");
    const container = dock.querySelector("#ai-chat-attachments");
    const list = dock.querySelector("#ai-chat-attachment-list");
    const status = dock.querySelector("#ai-chat-attachment-status");
    const review = dock.querySelector("#ai-chat-attachment-review");
    const destination = dock.querySelector("#ai-chat-attachment-destination");
    const previews = dock.querySelector("#ai-chat-attachment-previews");
    const lifetime = new AbortController();
    const options = { signal: lifetime.signal };
    let files = [];
    let parsing = null;
    let reviewing = false;
    let expiry;
    let generation = 0;
    let settleReview;

    function render() {
        const { canAttach, chatMode, busy } = state();
        attachButton.hidden = !canAttach || !chatMode;
        attachButton.disabled = busy || !!parsing || reviewing;
        container.hidden = files.length === 0 && !parsing;
        list.replaceChildren(...files.map((file, index) => {
            const card = document.createElement("li");
            const label = document.createElement("span");
            label.textContent = file.truncated ? file.name + "（节选）" : file.name;
            label.title = label.textContent;
            const remove = document.createElement("button");
            remove.className = "text-button";
            remove.type = "button";
            remove.textContent = "×";
            remove.setAttribute("aria-label", "移除附件 " + file.name);
            remove.disabled = busy || !!parsing || reviewing;
            remove.addEventListener("click", () => {
                files = files.filter((_, key) => key !== index);
                if (!files.length) clearTimeout(expiry);
                changed();
                (list.querySelector("button") || attachButton).focus();
            });
            card.append(label, remove);
            return card;
        }));
        status.textContent = parsing ? "正在本机提取正文…"
            : files.length && !chatMode ? "附件仅供聊天识别。请切换到聊天，或移除附件后继续任务。"
                : files.length ? "尚未发送。发送前可检查正文与模型。" : "";
    }

    function dismissReview() {
        if (review.open) review.close("cancel");
        settleReview?.(false);
        previews.replaceChildren();
        destination.textContent = "";
    }

    function clear() {
        ++generation;
        files = [];
        parsing?.abort();
        parsing = null;
        clearTimeout(expiry);
        dismissReview();
    }

    async function add(selection) {
        if (!selection.length || state().busy || parsing || reviewing) return;
        if (!state().canAttach) {
            notice("请先在设置里启用 AI 聊天，再添加附件。");
            return;
        }
        if (selection.length > MAX_FILES - files.length) {
            notice("一次聊天最多添加 3 个文件。");
            return;
        }
        const controller = new AbortController();
        parsing = controller;
        if (!state().opened) openComposer();
        changed();
        try {
            for (const file of selection) {
                const error = attachmentFileError(file);
                if (error) {
                    notice(file.name + "： " + error);
                    continue;
                }
                try {
                    const result = await read(file, controller.signal);
                    if (controller.signal.aborted) return;
                    if (result?.name !== file.name || typeof result.text !== "string"
                            || typeof result.truncated !== "boolean") throw new Error("无法读取附件。");
                    const remaining = MAX_TEXT - files.reduce((sum, item) => sum + [...item.text].length, 0);
                    const chars = [...result.text];
                    if (remaining < 1) {
                        notice("已达到附件正文总上限（16,000 字符）。");
                        break;
                    }
                    const text = chars.slice(0, remaining).join("").trimEnd();
                    if (!text.trim()) {
                        notice(file.name + "：剩余字符额度内没有可用正文。");
                        continue;
                    }
                    files = [...files, { ...result, text, truncated: result.truncated || chars.length > remaining }];
                    clearTimeout(expiry);
                    expiry = setTimeout(() => {
                        clear();
                        changed();
                        notice("未发送的附件已过期，请重新添加。");
                    }, DRAFT_TTL_MS);
                } catch (error) {
                    if (!controller.signal.aborted) notice(file.name + "： " + (error.message || "解析失败。"));
                }
            }
        } finally {
            if (parsing === controller) {
                parsing = null;
                changed();
            }
        }
    }

    async function confirm() {
        if (parsing || reviewing || !files.length || !state().chatMode) return null;
        reviewing = true;
        const revision = generation;
        const sentFiles = files;
        changed();
        try {
            const settings = await loadDestination();
            if (revision !== generation || !state().chatMode || !state().opened || state().busy) return null;
            if (!settings?.configured || !settings.model || !settings.baseUrl
                    || !Number.isSafeInteger(settings.settingsVersion)) throw new Error("无法确认当前模型与接口，请检查 AI 设置。");
            destination.textContent = "目标：" + settings.model + " · " + settings.baseUrl;
            previews.replaceChildren(...sentFiles.map((file) => {
                const preview = document.createElement("details");
                preview.open = true;
                const summary = document.createElement("summary");
                summary.textContent = file.name + (file.truncated ? "（只发送节选）" : "");
                const text = document.createElement("pre");
                text.textContent = file.text;
                text.tabIndex = 0;
                preview.append(summary, text);
                return preview;
            }));
            review.returnValue = "cancel";
            const approved = await new Promise((resolve) => {
                settleReview = resolve;
                review.addEventListener("close", () => resolve(review.returnValue === "send"), { once: true });
                review.showModal();
            });
            return approved && revision === generation && state().chatMode && state().opened && !state().busy
                ? { settingsVersion: settings.settingsVersion, files: sentFiles } : null;
        } catch (error) {
            notice(error.message || "无法确认附件的发送目标。");
            return null;
        } finally {
            settleReview = undefined;
            dismissReview();
            reviewing = false;
            changed();
        }
    }

    review.addEventListener("keydown", (event) => event.stopPropagation(), options);
    attachButton.addEventListener("click", () => picker.click(), options);
    picker.addEventListener("change", () => {
        const selection = Array.from(picker.files);
        picker.value = "";
        void add(selection);
    }, options);
    for (const target of [launcher, composer]) {
        const isFileDrag = (event) => Array.from(event.dataTransfer?.types ?? []).includes("Files");
        target.addEventListener("dragover", (event) => {
            if (!isFileDrag(event)) return;
            event.preventDefault();
            event.stopPropagation();
            const active = state().canAttach && !state().busy && !parsing && !reviewing;
            event.dataTransfer.dropEffect = active ? "copy" : "none";
            target.toggleAttribute("data-file-drop", active);
        }, options);
        target.addEventListener("dragleave", (event) => {
            if (!event.relatedTarget || !target.contains(event.relatedTarget)) target.removeAttribute("data-file-drop");
        }, options);
        target.addEventListener("drop", (event) => {
            target.removeAttribute("data-file-drop");
            if (!isFileDrag(event)) return;
            event.preventDefault();
            event.stopPropagation();
            void add(Array.from(event.dataTransfer.files));
        }, options);
    }
    return {
        render, clear, confirm,
        hasFiles: () => files.length > 0,
        pending: () => !!parsing || reviewing,
        destroy() {
            clear();
            lifetime.abort();
        }
    };
}
