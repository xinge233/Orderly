// Hand-drawn vectors inspired by the numbered flock in the PV at 00:13–00:14.
// Each silhouette faces left. Coordinates share a body axis, not a wing box,
// so high wings and deep downstrokes can overlap without looking like rows.
const poses = {
    raised: ["M0 1Q7-8 17-7L25-4Q27-12 18-23L12-37 9-43Q14-45 17-40 21-43 23-37Q27-37 29-30 34-31 36-22Q41-21 42-14L48-3Q58-18 68-31 74-42 83-45Q83-39 79-34 82-34 78-27 80-26 75-20Q76-16 70-13 70-8 63-4L76-4 98-10 94-4 101-2 96 1 101 5 92 7 77 4Q69 8 64 7 54 13 39 12Q26 10 21 4L10 3Z", "M28-21Q34-19 37-13M52-5Q59-12 64-20"],
    diagonal: ["M0 2Q7-3 16-6L23-8 8-16 3-20Q12-21 20-17L32-12Q39-12 48-5L57-3Q67-6 76-11L98-24Q102-25 100-21L90-13Q83-7 78-6L98-11 95-5 101-3 96 1 100 6 93 7 77 4Q72 7 64 7 59 13 45 13 36 13 28 8L23 3 9 5Z", "M26-7Q37-9 47-3M61-2L76-7"],
    glide: ["M0 5L11-3 19-6Q23-11 32-12L45-10 61-7Q75-6 88-10L98-13 94-7 101-5 97-1 102 3 94 6 78 3Q71 5 64 5L58 9 52 6 47 10Q44 8 38 12 34 10 29 14 26 12 20 15 17 13 11 15 6 13 2 14L6 10 1 11 5 8Z", "M11 4Q29-3 40-1M60-4L77-5"],
    arched: ["M0 2Q7-6 16-6L22-5Q20-14 25-19 32-25 41-20L49-10 54-8Q58-26 65-26 73-27 78-16L84-7 98-10 95-4 102-2 96 1 100 5 92 7 79 4Q72 7 65 6L61 11Q58 9 54 14 50 12 45 14Q33 15 26 10L22 4 9 4Z", "M27-9Q35-9 43-5M59-9Q64-14 67-14"],
    down: ["M0 1Q8-6 17-6L24-4 31-7 47-5 73-5 98-10 94-5 101-2 95 1 100 5 92 8 79 4Q73 6 69 6L82 20Q87 30 92 40L76 27 70 22Q66 23 60 16L50 10Q44 20 39 22 38 27 31 27 28 33 23 32 19 37 15 35 10 39 7 37 3 38 1 34L9 25 16 17 24 7 17 5 7 5Z", "M18 26Q31 14 40 9M60 8Q66 11 71 16"],
    deep: ["M0 1Q7-6 16-6L26-4 31-6 50-3 75-3 98-8 94-3 101-1 95 2 98 6 91 7 77 4Q73 7 68 6L69 13 66 18 68 26 64 34 64 47Q60 49 59 42L55 23 51 12Q44 18 42 23 43 27 37 28 34 34 29 34 26 39 22 38 18 44 13 42 10 47 6 44 2 48 0 44L7 34 14 26 20 17 27 7 17 5 8 4Z", "M18 31Q29 17 43 9M57 13L61 30"]
};
const tail = "M77 0L95-7M79 1L97-4M81 1L97-1M81 2L96 2M82 3L95 5";

// Layer back to front. Overlap and size vary between close and distant birds.
// The last field indexes the reveal schedule independently of paint order.
const layout = [
    ["14", "raised",    19, 42, .61,  -4, 12],
    ["57", "arched",    13, 67, .52,   8, 13],
    ["54", "arched",   77, 34, .58,  -1, 14],
    ["21", "diagonal", 120, 52, .70,   5, 15],
    ["36", "glide",    181, 31, .62,   2, 16],
    ["42", "down",     217, 65, .78,  -4, 17],
    ["29", "raised",   238, 46, .64,   4, 18],
    ["53", "arched",   325, 59, .71,  -5, 19],
    ["16", "glide",    397, 44, .60,   5, 20],
    ["22", "deep",      51, 73, .73, -6, 21],
    ["44", "down",     130, 85, .82,  3, 22],
    ["52", "diagonal", 363, 81, .75,  2, 23],
    ["11", "glide",    304, 36, .69,   1, 3],
    ["33", "raised",   132, 45, .74,   6, 0],
    ["38", "glide",    218, 46, .82,  -3, 1],
    ["27", "arched",   354, 46, .86,   4, 7],
    ["51", "down",     89, 65, .90,   4, 5],
    ["37", "diagonal", 121, 39, .93,  -4, 2],
    ["23", "arched",   263, 67, .91,   3, 8],
    ["39", "glide",    280, 70, .96,   5, 6],
    ["32", "raised",   39, 57, .94,  -8, 4],
    ["49", "deep",     156, 84, 1.05, -4, 9],
    ["45", "down",     239, 84, 1.02,  2, 10],
    ["50", "deep",     328, 82, .96,   7, 11]
];
// PV 00:13–00:14: sparse construction arcs, diagonals and hollow endpoints
// behind the numbered silhouettes. These are redrawn inside the flock band.
const guides = [
    { first: 0, last: 7, path: "M9 89L124 12M20 107Q43 57 103 22M78 12V90M74 27h8m-8 10h8", nodes: [[9, 89], [78, 90]] },
    { first: 4, last: 15, path: "M89 97Q207 7 292 23Q315 35 273 79M171 123L263 13M225 9V116m-4-15h8m-8-10h8", nodes: [[171, 123], [225, 9], [225, 116]] },
    { first: 10, last: 23, path: "M288 98Q355 13 426 28Q444 34 459 54M337 124L442 39m-42-21v105m-4-18h8m-8 9h8", nodes: [[337, 124], [400, 18], [400, 123]] }
];

const starts = [0, 137, 266, 387, 501, 608, 709, 804, 895, 982, 1066, 1147, 1225, 1301, 1375, 1447, 1517, 1585, 1651, 1715, 1777, 1837, 1895, 1951];
const duration = 2800;
const firstDelay = 1800;

export function chronicleFlockTiming() {
    return starts.map((delay) => ({ delay, duration }));
}

export function chronicleFlockGap(random = Math.random) {
    return 25000 + Math.round(random() * 15000);
}

const art = layout.map(([number, pose, x, y, scale, tilt, order]) => {
    const [outline, detail] = poses[pose];
    return '<g class="chronicle-flock-bird" data-reveal-order="' + order + '"><g transform="translate(' +
        x + ' ' + y + ') rotate(' + tilt + ') scale(' + scale + ')"><path class="chronicle-flock-outline" d="' +
        outline + '"/><path class="chronicle-flock-ribs" d="' + detail +
        '"/><path class="chronicle-flock-tail" d="' + tail +
        '"/><text x="46" y="4">' + number + '</text></g></g>';
}).join("");

const guideArt = guides.map(({ path, nodes }) => '<g class="chronicle-flock-guide"><path d="' +
    path + '"/>' + nodes.map(([x, y]) => '<circle cx="' + x + '" cy="' + y + '" r="2"/>').join("") +
    '</g>').join("");

// No fill before delay or after duration: CSS hides the drawing outside its exact window.
function showFor(element, timing) {
    return element.animate([{ visibility: "visible" }, { visibility: "visible" }], { ...timing, fill: "none" });
}

export function bindChronicleFlock(workspace, dial, slot) {
    const stage = workspace.querySelector(".chronicle-stage");
    const host = workspace.parentElement;
    if (!stage || !host) return;
    stage.insertAdjacentHTML("afterbegin", '<svg class="chronicle-flock" viewBox="0 0 720 190" ' +
        'preserveAspectRatio="xMinYMid meet" aria-hidden="true" focusable="false">' + guideArt + art + '</svg>');
    const layer = stage.firstElementChild;
    const birds = [...layer.querySelectorAll(".chronicle-flock-bird")];
    const constructionLines = [...layer.querySelectorAll(".chronicle-flock-guide")];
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
        const editing = focused !== null && slot.contains(focused) && focused.matches("input, textarea, [contenteditable]");
        if (!dial.hasAttribute("data-idle") || editing) {
            schedule(1500);
            return;
        }
        started = true;
        layer.dataset.flockPlaying = "";
        const timing = chronicleFlockTiming();
        animations = [
            ...birds.map((bird) => showFor(bird, timing[Number(bird.dataset.revealOrder)])),
            ...constructionLines.map((guide, i) => {
                const { first, last } = guides[i];
                const delay = timing[first].delay;
                return showFor(guide, { delay, duration: timing[last].delay + timing[last].duration - delay });
            })
        ];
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
