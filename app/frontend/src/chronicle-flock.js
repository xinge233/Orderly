// Decorative line art drawn for Orderly; no media from the reference is embedded.
const poses = [
    ["M4 34q5-5 14-4l16 1C22 23 14 12 12 3q15 7 24 17l10 11 13 2 8-4 7 2-7 4q-6 7-18 8l-14-3-9 7-12-1 8-7-13-1z","M20 13q10 10 18 15m-12-12 12 12m-16-5 13 8m-3 10-10 4"],
    ["M4 35q7-3 16-2l13 1C23 29 15 22 8 19q15-2 23 4l14 8 10 1 12-4 7 2-7 4q-5 6-16 8l-17-3-9 6-14-1 10-6-13-1z","M14 21q14 4 21 12m-11-9 12 9m-5 7-11 4m15-4-7 4"],
    ["M3 32q6-3 16-2l17 2-10-8q-3-5-1-10l12 10 11 7 10 1 8-4 8 2-8 4q-5 7-17 7l-9-2q-6 11-21 15l3-7-9 2 4-6-8 2 8-8-10-2z","M36 39q-7 7-14 10m11-8-12 6m13-22 9 7m-11-4 11 6"]
];

// x/y and scale stagger the three poses across the marked upper band.
const layout = [
    [181, 67, 1.00, -5], [86, 105, .84, 4], [302, 84, 1.18, -3],
    [141, 43, .70, 6], [366, 57, .85, -7], [235, 124, 1.12, 4],
    [57, 64, .73, -3], [280, 42, .68, 2], [435, 104, 1.03, -6],
    [155, 101, 1.07, 1], [366, 129, .80, 7], [477, 64, .82, -2]
];
const starts = [0, 150, 274, 372, 448, 512, 569, 620, 665, 709, 754, 803];
const duration = 1370;
const firstDelay = 300;

export function chronicleFlockTiming() {
    return starts.map((delay) => ({ delay, duration }));
}

export function chronicleFlockGap(random = Math.random) {
    return 25000 + Math.round(random() * 15000);
}

const art = layout.map(([x, y, scale, tilt], i) => {
    const [outline, detail] = poses[i % poses.length];
    return '<g class="chronicle-flock-bird"><g transform="translate(' + x + ' ' + y + ') rotate(' + tilt +
        ') scale(' + scale + ')"><path class="chronicle-flock-outline" d="' + outline + '"/><path d="' +
        detail + '"/><text x="47" y="37">' + String(11 + i).padStart(2, "0") + '</text></g></g>';
}).join("");

export function bindChronicleFlock(workspace, dial, slot) {
    const stage = workspace.querySelector(".chronicle-stage");
    const host = workspace.parentElement;
    if (!stage || !host) return;
    stage.insertAdjacentHTML("afterbegin", '<svg class="chronicle-flock" viewBox="0 0 720 190" ' +
        'preserveAspectRatio="xMinYMid meet" aria-hidden="true" focusable="false">' + art + '</svg>');
    const layer = stage.firstElementChild;
    const birds = [...layer.querySelectorAll(".chronicle-flock-bird")];
    const config = document.documentElement;
    const events = new AbortController();
    const options = { signal: events.signal };
    let timer;
    let animations = [];
    let enabled = false;
    let started = false;
    let disposed = false;
    const active = () => workspace.isConnected && config.dataset.theme === "living-chronicle" &&
        config.dataset.motion === "gentle" && !document.hidden;
    function clear() {
        window.clearTimeout(timer);
        timer = undefined;
        for (const animation of animations) animation.cancel();
        animations = [];
        delete layer.dataset.flockPlaying;
    }
    function schedule(delay) {
        window.clearTimeout(timer);
        timer = window.setTimeout(play, delay);
    }
    function play() {
        timer = undefined;
        if (!active()) return;
        const focused = document.activeElement;
        const editing = slot.contains(focused) && focused.matches("input, textarea, [contenteditable]");
        if (!dial.hasAttribute("data-idle") || editing) {
            schedule(1500);
            return;
        }
        started = true;
        layer.dataset.flockPlaying = "";
        const timing = chronicleFlockTiming();
        animations = birds.map((bird, i) => {
            const rise = 6 + (i % 4) * 2;
            const glide = 78 + (i % 5) * 9;
            return bird.animate([
                { transform: "translate(-21px, " + rise + "px)", opacity: 0, offset: 0 },
                { transform: "translate(2px, 0px)", opacity: .80, offset: .15 },
                { transform: "translate(" + Math.round(glide * .72) + "px, -" + Math.round(rise * .44) + "px)", opacity: .80, offset: .88 },
                { transform: "translate(" + glide + "px, -" + rise + "px)", opacity: 0, offset: 1 }
            ], { ...timing[i], fill: "both", easing: "linear" });
        });
        const wave = animations;
        void Promise.allSettled(wave.map((animation) => animation.finished)).then(() => {
            if (disposed || animations !== wave) return;
            clear();
            if (active()) schedule(chronicleFlockGap());
        });
    }
    function sync() {
        const next = active();
        if (enabled === next) return;
        enabled = next;
        if (!enabled) {
            // A hidden tab must never catch up missed waves on return.
            if (document.hidden) started = true;
            clear();
        } else {
            schedule(started ? chronicleFlockGap() : firstDelay);
        }
    }
    function dispose() {
        disposed = true;
        clear();
        observer.disconnect();
        events.abort();
    }
    const observer = new MutationObserver(() => {
        if (!workspace.isConnected) dispose();
        else sync();
    });
    observer.observe(host, { childList: true });
    observer.observe(config, { attributes: true, attributeFilter: ["data-motion", "data-theme"] });
    document.addEventListener("visibilitychange", sync, options);
    started = document.hidden;
    sync();
}
