import { icon } from "./icons.js";

const MODES = [
    ["SEQUENCE", "列表顺序"],
    ["REVERSE", "列表倒序"],
    ["REPEAT_ONE", "单曲循环"],
    ["SHUFFLE", "随机播放"]
];
const MUSIC = "/api/music";
const DOUBLE_CLICK_MS = 300;
const HOLD_MS = 420;
const VOLUME_STEP = 5;
const VOLUME_SAVE_DELAY_MS = 180;
const OPENING_MARKER = "orderly.music.opening-startup";

function node(tag, className = "", text = "") {
    const element = document.createElement(tag);
    element.className = className;
    element.textContent = text;
    return element;
}

function button(text, handler, className = "secondary-button") {
    const control = node("button", className, text);
    control.type = "button";
    control.addEventListener("click", handler);
    return control;
}

function time(seconds) {
    const total = Number.isFinite(seconds) ? Math.floor(seconds) : 0;
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export function mountMusicPlayer({ api, openSettings, notice, allowOpening }) {
    const trigger = document.querySelector("#music-trigger");
    const listTrigger = document.querySelector("#music-list-trigger");
    const anchor = document.querySelector("#sidebar-music");
    const emblem = trigger.querySelector(".music-emblem");
    const titleBox = trigger.querySelector(".music-title");
    const title = titleBox.firstElementChild;
    const audio = document.createElement("audio");
    audio.preload = "metadata";

    const popover = node("section", "music-popover");
    popover.id = "music-popover";
    popover.hidden = true;
    popover.setAttribute("aria-labelledby", "music-popover-heading");
    popover.tabIndex = -1;
    const heading = node("h2", "music-popover-heading", "音乐");
    heading.id = "music-popover-heading";
    const list = node("ul", "music-track-list");
    const feedback = node("p", "music-list-status", "正在读取音乐文件夹…");
    feedback.setAttribute("role", "status");
    const surface = node("div", "music-popover-surface");
    surface.append(heading, feedback, list);
    popover.append(surface);

    const seek = node("div", "music-seek");
    seek.hidden = true;
    const currentTime = node("output");
    const duration = node("output");
    const slider = node("input");
    slider.type = "range";
    slider.step = "any";
    slider.setAttribute("aria-label", "播放进度");
    slider.addEventListener("input", () => seekTo(Number(slider.value)));
    seek.append(currentTime, slider, duration);
    anchor.append(popover);
    const volumeStatus = node("span", "sr-only");
    volumeStatus.setAttribute("role", "status");
    anchor.append(volumeStatus);
    document.body.append(audio, seek);
    trigger.setAttribute("aria-keyshortcuts", "ArrowDown ArrowLeft ArrowRight");
    trigger.setAttribute("aria-description", "滚轮或加减键调节音量");

    let snapshot = null;
    let currentId = null;
    let openingId = null;
    let shuffle = [];
    let busy = false;
    let queuedChanges = Promise.resolve();
    let loadRequest;
    let loading = false;
    let lastScannedAt = 0;
    let message = "";
    let playbackVersion = 0;
    let artworkKey = "";
    let volumeDraft;
    let volumeTimer;
    let volumeHintTimer;
    let volumeVersion = 0;
    let settingsBody;
    let closeTimer;
    let clickTimer;
    let holdTimer;
    let pointer;
    let suppressClick = false;
    let pinned = false;
    let heldSeek = false;

    const activeTracks = () => snapshot?.tracks.filter((track) => !track.hidden) ?? [];
    const currentTrack = () => activeTracks().find((track) => track.id === currentId);
    const mediaUrl = (id, kind) => `${MUSIC}/tracks/${encodeURIComponent(id)}/${kind}`;

    function report(text, error = false) {
        const changed = text !== message;
        message = text;
        renderFeedback();
        if (text && changed) {
            notice(text, { error });
        }
    }

    function renderFeedback() {
        const text = activeTracks().length ? "" : message || (snapshot ? "还没有歌曲" : "正在读取音乐文件夹…");
        feedback.textContent = text;
        feedback.hidden = !text;
    }

    function applySnapshot(data, { reloadArtwork = false } = {}) {
        const previous = activeTracks().map(({ id }) => id).join();
        const oldMode = snapshot?.preferences.mode;
        const rowsChanged = reloadArtwork || data.openingTrackId !== snapshot?.openingTrackId
            || JSON.stringify(data.tracks) !== JSON.stringify(snapshot?.tracks);
        snapshot = data;
        const tracks = activeTracks();
        if (previous !== tracks.map(({ id }) => id).join() || oldMode !== data.preferences.mode) {
            shuffle = [];
        }
        syncVolume();
        if (currentId && !currentTrack()) {
            clearSong();
        }
        if (!data.preferences.openingEnabled) {
            openingId = null;
        }
        if (reloadArtwork) {
            artworkKey = "";
        }
        syncPlayer();
        if (rowsChanged) {
            renderRows();
        }
        renderSettingsBody();
    }

    async function refresh({ startup = false, background = false } = {}) {
        if (loading || busy) {
            return;
        }
        loading = true;
        if (!background) {
            message = "";
            renderFeedback();
        }
        const request = api.request(MUSIC);
        loadRequest = request;
        try {
            const data = await request;
            lastScannedAt = Date.now();
            if (!background || JSON.stringify(data) !== JSON.stringify(snapshot)) {
                applySnapshot(data, { reloadArtwork: !background });
            }
            if (startup && allowOpening && markOpening(data.startupId) && data.preferences.openingEnabled) {
                const track = activeTracks().find(({ id }) => id === data.openingTrackId);
                if (track && !currentId) {
                    void play(track, { opening: true });
                }
            }
        } catch (error) {
            if (!background || !snapshot) {
                report(error.message || "读取音乐文件夹失败", true);
            }
        } finally {
            loadRequest = undefined;
            loading = false;
            syncControls();
        }
    }

    function markOpening(startupId) {
        try {
            if (localStorage.getItem(OPENING_MARKER) === startupId) {
                return false;
            }
            localStorage.setItem(OPENING_MARKER, startupId);
        } catch {
            // Playback still works in a browser with storage disabled.
        }
        return true;
    }

    function mutate(path, method, body) {
        const update = async () => {
            await loadRequest?.catch(() => undefined);
            if (!snapshot) {
                return;
            }
            busy = true;
            syncControls();
            try {
                message = "";
                applySnapshot(await api.request(`${MUSIC}${path}`, { method, body }));
                return true;
            } catch (error) {
                report(error.message || "保存音乐设置失败", true);
                renderSettingsBody();
            } finally {
                busy = false;
                syncControls();
            }
        };
        queuedChanges = queuedChanges.then(update);
        return queuedChanges;
    }

    function preferences(change) {
        return mutate("/preferences", "PUT", change);
    }

    function syncVolume() {
        audio.volume = (volumeDraft ?? snapshot.preferences.volume) / 100;
        audio.muted = volumeDraft === undefined && snapshot.preferences.muted;
    }

    function adjustVolume(step) {
        if (!snapshot) {
            return;
        }
        const current = volumeDraft ?? snapshot.preferences.volume;
        volumeDraft = Math.max(0, Math.min(100, current + step * VOLUME_STEP));
        syncVolume();
        // 音量即时显示在曲名原位，保留正在滚动的标题；只播报最终确认值。
        clearTimeout(volumeHintTimer);
        titleBox.dataset.volume = `音量 ${volumeDraft}%`;
        clearTimeout(volumeTimer);
        const version = ++volumeVersion;
        volumeTimer = setTimeout(async () => {
            const volume = volumeDraft;
            const saved = await preferences({ volume, muted: false });
            if (version === volumeVersion) {
                volumeDraft = undefined;
                syncVolume();
                if (saved) {
                    const confirmed = `音量 ${snapshot.preferences.volume}%`;
                    titleBox.dataset.volume = confirmed;
                    volumeStatus.textContent = confirmed;
                    volumeHintTimer = setTimeout(() => {
                        delete titleBox.dataset.volume;
                        volumeStatus.textContent = "";
                    }, 1600);
                } else {
                    delete titleBox.dataset.volume;
                    volumeStatus.textContent = "";
                }
            }
        }, VOLUME_SAVE_DELAY_MS);
    }

    function trackOperation(operation, trackId) {
        return mutate("/tracks", "POST", { operation, trackId });
    }

    async function openDirectory() {
        try {
            await api.request(`${MUSIC}/open-directory`, {
                method: "POST",
                headers: { "X-Orderly-Action": "open-music-directory" }
            });
        } catch (error) {
            report(error.message || "无法打开音乐文件夹", true);
        }
    }

    function clearSong() {
        playbackVersion++;
        audio.pause();
        currentId = null;
        openingId = null;
        audio.removeAttribute("src");
        audio.load();
    }

    async function play(track, { opening = false, restart = false } = {}) {
        if (!track) {
            if (!activeTracks().length) {
                openList({ pin: true });
            }
            return;
        }
        const version = ++playbackVersion;
        if (opening) {
            openingId = track.id;
        } else if (currentId !== track.id || restart) {
            openingId = null;
        }
        if (currentId !== track.id || audio.error) {
            currentId = track.id;
            audio.src = mediaUrl(track.id, "audio");
        } else if (restart) {
            seekTo(0);
        }
        message = "";
        syncPlayer();
        markRows();
        try {
            await audio.play();
        } catch (error) {
            if (version !== playbackVersion || error.name === "AbortError") {
                return;
            }
            report(error.name === "NotAllowedError"
                ? (opening ? "点击播放开场歌曲" : "浏览器阻止了播放，请点击播放器重试")
                : "这首歌曲暂时无法播放，请检查文件格式或刷新列表", error.name !== "NotAllowedError");
            syncPlayer();
        }
    }

    function toggle() {
        if (!audio.paused) {
            playbackVersion++;
            audio.pause();
        } else {
            void play(currentTrack() ?? firstTrack());
        }
    }

    function firstTrack() {
        const tracks = activeTracks();
        if (snapshot?.preferences.mode === "REVERSE") {
            return tracks.at(-1);
        }
        if (snapshot?.preferences.mode === "SHUFFLE") {
            return tracks[Math.floor(Math.random() * tracks.length)];
        }
        return tracks[0];
    }

    function next({ ended = false } = {}) {
        const tracks = activeTracks();
        if (!tracks.length) {
            return;
        }
        const mode = snapshot.preferences.mode;
        if (ended && openingId && openingId === currentId) {
            openingId = null;
            if (snapshot.preferences.stopAfterOpening) {
                seekTo(0);
                syncPlayer();
                return;
            }
        }
        if (ended && mode === "REPEAT_ONE") {
            void play(currentTrack(), { restart: true });
            return;
        }
        if (mode === "SHUFFLE" && tracks.length > 1) {
            if (shuffle.length === 0) {
                shuffle = tracks.filter(({ id }) => id !== currentId);
                for (let index = shuffle.length - 1; index > 0; index--) {
                    const other = Math.floor(Math.random() * (index + 1));
                    [shuffle[index], shuffle[other]] = [shuffle[other], shuffle[index]];
                }
            }
            let track = shuffle.pop();
            if (track?.id === currentId) {
                track = shuffle.pop();
            }
            void play(track ?? tracks.find(({ id }) => id !== currentId), { restart: true });
            return;
        }
        const index = tracks.findIndex(({ id }) => id === currentId);
        const step = mode === "REVERSE" ? -1 : 1;
        const target = index < 0 ? firstTrack() : tracks[(index + step + tracks.length) % tracks.length];
        void play(target, { restart: true });
    }

    function syncPlayer() {
        const track = currentTrack();
        const name = track?.title ?? "";
        if (title.textContent !== name) {
            title.textContent = name;
        }
        titleBox.title = name;
        const playing = Boolean(track && !audio.paused && !audio.ended);
        const action = playing ? "暂停" : "播放";
        trigger.setAttribute("aria-label", message === "点击播放开场歌曲"
            ? message : `${action}${track ? ` ${track.title}` : "音乐"}`);
        const key = playing ? track.id : "paused";
        if (artworkKey !== key) {
            artworkKey = key;
            emblem.classList.toggle("is-playing", playing);
            paintArtwork(emblem, playing ? track : null, 18);
        }
        updateMarquee();
        syncControls();
        syncProgress();
        renderFeedback();
    }

    function syncControls() {
        popover.querySelectorAll("[data-music-mutation]").forEach((control) => {
            control.disabled = busy || loading || control.dataset.unavailable === "true";
        });
    }

    function paintArtwork(target, track, size, lazy = false) {
        target.innerHTML = icon(track ? "music" : "play", size);
        if (!track) {
            return;
        }
        const cover = node("img");
        cover.alt = "";
        cover.draggable = false;
        if (lazy) {
            cover.loading = "lazy";
        }
        cover.addEventListener("load", () => {
            cover.classList.add("is-loaded");
            cover.previousElementSibling?.setAttribute("hidden", "");
        });
        cover.src = mediaUrl(track.id, "cover");
        target.append(cover);
    }

    function updateMarquee() {
        const overflow = title.scrollWidth - titleBox.clientWidth;
        titleBox.classList.toggle("is-overflowing", overflow > 1);
        titleBox.style.setProperty("--music-title-overflow", `${Math.min(0, -overflow)}px`);
    }

    function renderRows() {
        const tracks = activeTracks();
        list.replaceChildren(...tracks.map((track, index) => {
            const row = node("li", "music-track");
            row.dataset.trackId = track.id;
            const playButton = button("", () => void play(track, { restart: true }), "music-track-play");
            playButton.title = track.title;
            const artwork = node("span", "music-track-artwork");
            artwork.setAttribute("aria-hidden", "true");
            paintArtwork(artwork, track, 15, true);
            playButton.append(artwork, node("span", "music-track-title", track.title));
            const menu = node("details", "music-track-menu");
            const summary = node("summary", "", "⋯");
            summary.setAttribute("aria-label", `${track.title}的更多选项`);
            const actions = node("div", "music-track-actions");
            const action = (label, operation, unavailable = false) => {
                const entry = button(label, () => {
                    if (operation === "SET_OPENING" && !snapshot.preferences.openingEnabled) {
                        closeList();
                        notice("请先在「设置 → 音乐」开启开场歌曲");
                        openSettings();
                        return;
                    }
                    void trackOperation(operation, track.id);
                });
                entry.dataset.musicMutation = "";
                entry.dataset.unavailable = String(unavailable);
                return entry;
            };
            actions.append(
                action("从列表隐藏", "HIDE"),
                snapshot.openingTrackId === track.id
                    ? action("取消开场歌曲", "CLEAR_OPENING")
                    : action("设为开场歌曲", "SET_OPENING"),
                action("上移", "MOVE_UP", index === 0),
                action("下移", "MOVE_DOWN", index === tracks.length - 1)
            );
            menu.append(summary, actions);
            menu.addEventListener("toggle", () => {
                if (menu.open) {
                    list.querySelectorAll("details[open]").forEach((other) => {
                        if (other !== menu) {
                            other.open = false;
                        }
                    });
                }
            });
            row.append(playButton, menu);
            return row;
        }));
        markRows();
        syncControls();
    }

    function markRows() {
        list.querySelectorAll(".music-track").forEach((row) => {
            if (row.dataset.trackId === currentId) {
                row.firstElementChild.setAttribute("aria-current", "true");
            } else {
                row.firstElementChild.removeAttribute("aria-current");
            }
        });
    }

    function reposition() {
        const rect = anchor.getBoundingClientRect();
        const maxHeight = `${Math.max(0, rect.top - 8)}px`;
        if (!popover.hidden) {
            popover.style.maxHeight = maxHeight;
        }
        if (!seek.hidden) {
            seek.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - seek.offsetWidth - 8))}px`;
            seek.style.bottom = `${window.innerHeight - rect.top - 1}px`;
            seek.style.maxHeight = maxHeight;
        }
    }

    function openList({ pin = false, focus = false } = {}) {
        if (pointer || heldSeek || !seek.hidden || document.querySelector("#settings-dialog")?.open) {
            return;
        }
        clearTimeout(closeTimer);
        pinned ||= pin;
        if (popover.hidden) {
            popover.toggleAttribute("data-hover-open", !pin);
        }
        popover.hidden = false;
        listTrigger.setAttribute("aria-expanded", "true");
        reposition();
        if (Date.now() - lastScannedAt > 1500) {
            void refresh({ background: true });
        }
        if (focus) {
            (list.querySelector("button") ?? popover).focus();
        }
    }

    function closeList() {
        pinned = false;
        clearTimeout(closeTimer);
        popover.hidden = true;
        listTrigger.setAttribute("aria-expanded", "false");
        list.querySelectorAll("details[open]").forEach((item) => { item.open = false; });
    }

    function scheduleClose() {
        clearTimeout(closeTimer);
        closeTimer = setTimeout(() => {
            if (!pinned && !anchor.matches(":hover") && !popover.matches(":hover, :focus-within")) {
                closeList();
            }
        }, 140);
    }

    function canSeek() {
        return Boolean(currentId && Number.isFinite(audio.duration) && audio.duration > 0);
    }

    function seekTo(seconds) {
        if (canSeek()) {
            audio.currentTime = Math.max(0, Math.min(audio.duration, seconds));
            syncProgress();
        }
    }

    function syncProgress() {
        currentTime.textContent = time(audio.currentTime);
        duration.textContent = time(audio.duration);
        slider.max = canSeek() ? String(audio.duration) : "0";
        slider.value = String(audio.currentTime);
        slider.setAttribute("aria-valuetext", `${currentTime.textContent} / ${duration.textContent}`);
    }

    function openSeek() {
        if (!canSeek()) {
            return false;
        }
        closeList();
        seek.hidden = false;
        syncProgress();
        reposition();
        return true;
    }

    function beginHold(event) {
        if (!event.isPrimary || event.button !== 0) {
            return;
        }
        suppressClick = false;
        pointer = { id: event.pointerId, x: event.clientX, y: event.clientY };
        trigger.setPointerCapture(pointer.id);
        holdTimer = setTimeout(() => {
            clearTimeout(clickTimer);
            clickTimer = undefined;
            heldSeek = openSeek();
            suppressClick = true;
            if (!heldSeek && !currentId) {
                pointer = null;
                openList({ pin: true });
            }
        }, HOLD_MS);
    }

    function dragHold(event) {
        if (!pointer || pointer.id !== event.pointerId) {
            return;
        }
        if (heldSeek) {
            const bounds = slider.getBoundingClientRect();
            seekTo((event.clientX - bounds.left) / bounds.width * audio.duration);
        } else if (Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) > 10) {
            clearTimeout(holdTimer);
            suppressClick = true;
        }
    }

    function endHold() {
        clearTimeout(holdTimer);
        pointer = null;
        if (heldSeek) {
            heldSeek = false;
            seek.hidden = true;
        }
    }

    function click(event) {
        if (event.detail === 0) {
            toggle();
            return;
        }
        if (suppressClick) {
            suppressClick = false;
            return;
        }
        if (clickTimer !== undefined) {
            clearTimeout(clickTimer);
            clickTimer = undefined;
            next();
            return;
        }
        clickTimer = setTimeout(() => {
            clickTimer = undefined;
            toggle();
        }, DOUBLE_CLICK_MS);
    }

    function renderSettings(panel) {
        const header = node("header", "settings-panel__header");
        header.append(node("h3", "", "音乐"));
        settingsBody = node("div", "settings-fields music-settings");
        panel.append(header, settingsBody);
        renderSettingsBody();
    }

    function renderSettingsBody() {
        if (!settingsBody?.isConnected) {
            return;
        }
        const focusKey = settingsBody.contains(document.activeElement)
            ? document.activeElement.dataset.musicFocus : "";
        const source = node("div", "setting-field");
        const controls = node("div", "music-setting-actions");
        controls.append(button("打开音乐文件夹", () => void openDirectory()), button("刷新列表", () => void refresh()));
        source.append(node("p", "", "将 MP3、WAV 或 FLAC 放进 music 文件夹。封面可用同名 JPG 或 PNG。"), controls);
        settingsBody.replaceChildren(source);
        if (!snapshot) {
            settingsBody.append(node("p", "", message || "正在读取音乐设置…"));
            return;
        }
        const prefs = snapshot.preferences;
        const mode = node("select");
        mode.dataset.musicFocus = "mode";
        mode.append(...MODES.map(([value, label]) => {
            const option = node("option", "", label);
            option.value = value;
            return option;
        }));
        mode.value = prefs.mode;
        mode.addEventListener("change", () => void preferences({ mode: mode.value }));
        settingsBody.append(field("播放顺序", mode));
        settingsBody.append(checkField("音乐静音", "muted", prefs.muted));
        settingsBody.append(checkField("启用开场歌曲", "openingEnabled", prefs.openingEnabled));
        const stop = checkField("开场歌曲播完后停止", "stopAfterOpening", prefs.stopAfterOpening);
        stop.querySelector("input").disabled = !prefs.openingEnabled;
        settingsBody.append(stop);

        const opening = snapshot.tracks.find(({ id }) => id === snapshot.openingTrackId);
        if (snapshot.openingTrackId) {
            const status = node("div", "setting-field music-setting-actions");
            const label = !opening ? "开场歌曲文件不在音乐文件夹中" : opening.hidden
                ? `开场歌曲已隐藏：${opening.title}` : `开场歌曲：${opening.title}`;
            status.append(node("p", "", label), button("取消指定",
                () => void trackOperation("CLEAR_OPENING", snapshot.openingTrackId)));
            settingsBody.append(status);
        } else if (prefs.openingEnabled) {
            settingsBody.append(node("p", "", "在歌曲列表的更多选项中指定开场歌曲。"));
        }

        const trash = node("section", "setting-field music-trash");
        trash.append(node("h4", "", "音乐回收站"));
        const hidden = snapshot.tracks.filter((track) => track.hidden);
        if (hidden.length) {
            const rows = node("ul", "music-track-list");
            rows.append(...hidden.map((track) => {
                const row = node("li", "music-track");
                const restore = button("恢复", () => void trackOperation("RESTORE", track.id));
                restore.setAttribute("aria-label", `恢复 ${track.title}`);
                row.append(node("span", "", track.title), restore);
                return row;
            }));
            trash.append(rows);
        } else {
            trash.append(node("p", "", "没有已隐藏的歌曲。"));
        }
        settingsBody.append(trash);
        if (focusKey) {
            settingsBody.querySelector(`[data-music-focus="${focusKey}"]`)?.focus();
        }
    }

    function field(label, control) {
        const row = node("label", "setting-field music-setting-row");
        row.append(node("span", "", label), control);
        return row;
    }

    function checkField(label, key, checked) {
        const input = node("input");
        input.type = "checkbox";
        input.dataset.musicFocus = key;
        input.checked = checked;
        input.addEventListener("change", () => void preferences({ [key]: input.checked }));
        return field(label, input);
    }

    anchor.addEventListener("pointerenter", (event) => {
        if (event.pointerType === "mouse" || event.pointerType === "pen") {
            openList();
        }
    });
    anchor.addEventListener("pointerleave", scheduleClose);
    popover.addEventListener("pointerenter", () => clearTimeout(closeTimer));
    popover.addEventListener("pointerleave", scheduleClose);
    popover.addEventListener("focusout", scheduleClose);
    listTrigger.addEventListener("click", () => {
        if (pinned) {
            closeList();
        } else {
            openList({ pin: true, focus: true });
        }
    });
    trigger.addEventListener("pointerdown", beginHold);
    trigger.addEventListener("pointermove", dragHold);
    trigger.addEventListener("pointerup", endHold);
    trigger.addEventListener("pointercancel", () => {
        suppressClick = true;
        endHold();
    });
    trigger.addEventListener("lostpointercapture", endHold);
    trigger.addEventListener("contextmenu", (event) => event.preventDefault());
    trigger.addEventListener("dragstart", (event) => event.preventDefault());
    trigger.addEventListener("click", click);
    trigger.addEventListener("wheel", (event) => {
        if (snapshot && event.deltaY && !event.ctrlKey) {
            event.preventDefault();
            adjustVolume(-Math.sign(event.deltaY));
        }
    }, { passive: false });
    trigger.addEventListener("keydown", (event) => {
        if (event.key === "ArrowDown") {
            event.preventDefault();
            openList({ pin: true, focus: true });
        } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            event.preventDefault();
            seekTo(audio.currentTime + (event.key === "ArrowLeft" ? -5 : 5));
        } else if (event.key === "+" || event.key === "-") {
            event.preventDefault();
            adjustVolume(event.key === "+" ? 1 : -1);
        }
    });
    document.addEventListener("pointerdown", (event) => {
        if (!anchor.contains(event.target) && !popover.contains(event.target)) {
            closeList();
        }
        if (!anchor.contains(event.target) && !seek.contains(event.target)) {
            seek.hidden = true;
        }
    });
    document.addEventListener("keydown", (event) => {
        if (event.key === "Escape" && (!popover.hidden || !seek.hidden)) {
            const restore = popover.contains(document.activeElement) || seek.contains(document.activeElement);
            closeList();
            seek.hidden = true;
            if (restore) {
                trigger.focus();
            }
        }
    });
    window.addEventListener("resize", reposition);
    const anchorObserver = new ResizeObserver(() => {
        updateMarquee();
        reposition();
    });
    anchorObserver.observe(titleBox);
    for (const event of ["play", "pause", "playing", "loadedmetadata", "emptied"]) {
        audio.addEventListener(event, syncPlayer);
    }
    // Freeze just the orbit indicator; never change playback or the application's motion setting.
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const syncOrbitPreference = () => trigger.toggleAttribute("data-music-still", reducedMotion.matches);
    syncOrbitPreference();
    reducedMotion.addEventListener("change", syncOrbitPreference);

    // A play request can still be buffering. Only turn the rim after actual playback starts.
    audio.addEventListener("playing", () => {
        trigger.toggleAttribute("data-music-spinning", !audio.paused && !audio.ended && !audio.error);
    });
    for (const event of ["waiting", "seeking", "pause", "ended", "error", "emptied", "loadstart"]) {
        audio.addEventListener(event, () => trigger.removeAttribute("data-music-spinning"));
    }
    audio.addEventListener("timeupdate", syncProgress);
    audio.addEventListener("durationchange", syncProgress);
    audio.addEventListener("ended", () => next({ ended: true }));
    audio.addEventListener("error", () => {
        if (currentId) {
            report("这首歌曲暂时无法播放，请检查文件格式或刷新列表", true);
            syncPlayer();
        }
    });
    void refresh({ startup: true });
    return { renderSettings };
}
