// Four hand-drawn blueprint silhouettes and their staggered descent.
export const chronicleFallingBirds = `
<svg class="chronicle-falling-birds chronicle-falling-birds--left" aria-hidden="true" focusable="false" preserveAspectRatio="xMidYMin meet" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 260 596">
<!-- Redrawn from the four blueprint poses in the reference clip.  -->
<g fill="none" stroke="#7489ac" stroke-width=".65" opacity=".55"><circle cx="87" cy="123" r="74"/><path d="M87 30V244M20 124H151m-74 0h20m-10-10v20M126 239l34-31h68M157 342v209m-70-68h150M170 585h58m-29-8v16"/><circle cx="87" cy="197" r="17"/><circle cx="158" cy="209" r="2.4"/><circle cx="157" cy="483" r="5"/><circle cx="157" cy="483" r="15"/></g>
<g id="falling-bird-06" transform="translate(8 36)" data-number-at="70 135"><defs><path id="falling-shape-06" d="M3 104q12 7 24 8l13 6q9 4 15 2 17-7 29-1l15 6q9-22 18-31l-2 19 20-1-5 5 5 3-9 4 4 3-15 3q-6 7-12 17-6 14-13 18-10 5-19-11l-9-15q-6 6-12 19-6 11-16 7-8-2-15-13l-5-8-5-3 2-4-7-5 1-3-6-5 2-3-5-6 3-3-4-5Z"/><path id="falling-ribs-06" class="chronicle-fall-stamp__ribs" d="M10 116q19 9 31 11t20 1q14-5 27 2m15-4 12-18m-5 22 18-9m-21 13 17-7"/></defs></g>
<g id="falling-bird-13" transform="translate(104 260)" data-number-at="87 176"><defs><path id="falling-shape-13" d="M110 159q-6-10-19-13-9-3-15 0-9 5-23 4l-27-9 11 12-15-5 17 14-13-4 17 13q-18 8-28 20l-2 6-7 5 2 4-7 4 1 5-3 7 7 1 5-5 6 1 5-7 6-1 5-7 8-1 7-9 7-3 5-10q-1 19 3 27l-1 9 4 1-1 9 4 2 1 11 4 3 3 12 4 0 6 12q5-17 4-31l5-6-2-9 4-8-3-7 3-9-1-12 11-6-4-4 10-5-9-6Z"/><path id="falling-ribs-13" class="chronicle-fall-stamp__ribs" d="M25 178q13-15 29-14M26 189q12-11 25-17m11 15q4 27 15 48M38 154l17 6m-17 2 14 4"/></defs></g>
</svg>
<svg class="chronicle-falling-birds chronicle-falling-birds--right" aria-hidden="true" focusable="false" preserveAspectRatio="xMidYMin meet" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 260 565">
<!-- Redrawn from the four blueprint poses in the reference clip.  -->
<g fill="none" stroke="#7489ac" stroke-width=".65" opacity=".55"><circle cx="110" cy="159" r="84"/><path d="M110 38v241M43 243h126m-59-7v14M32 304h183M195 330v197m-64-52h112M158 530l-27 29H67"/><circle cx="110" cy="266" r="23"/><circle cx="195" cy="475" r="18"/><circle cx="195" cy="475" r="4"/><circle cx="131" cy="559" r="2.5"/></g>
<g id="falling-bird-14" transform="translate(32 6)" data-number-at="71 171"><defs><path id="falling-shape-14" d="M3 143l24 11 16 5q14 2 27-6l15-9q3-10 11-16l4-8 7-2 3-7 7-2 3-6 9-1 6-7 8-1 6-5q1 9-3 17l-4 4 1 5-6 6 0 5-5 6 0 6-7 6-2 7-12 8-1 9q-9 4-22 5l-34 13q-12 5-24 5l-11 4 4-6-9 2 4-6-10 1 5-4-9-3 7-3-9-4 20 1-12-6 14 2-15-10 17 4-30-20Z"/><path id="falling-ribs-14" class="chronicle-fall-stamp__ribs" d="M27 163q25 13 44-1l24-18m-6 15q21-10 40-32m-116 48 16 5m-12 0 13 4"/></defs></g>
<g id="falling-bird-10" transform="translate(113 294)" data-number-at="43 134"><defs><path id="falling-shape-10" d="M10 133q3-18 18-31 7-7 16-8l14-15 6 0 0 7-5 6 1 6-7 4-4 8 20-6 18 2 13-4 20-3-4 7 5 2-4 6 2 4-7 7-5 3-9 7-12 1q-8 9-25 9l-13-1q4 14-3 23l2 7-5 1 0 10-4 2-1 10-8 11 1-13-3-3 0-7-4-2 1-8-5-3 3-7-6-4 3-7-10-6q-9-3-7-9l-5-4 6-5-5-5 8-4Z"/><path id="falling-ribs-10" class="chronicle-fall-stamp__ribs" d="M17 130q11-15 24-17m5 11q12-12 28-10m-24 17q27 4 52-12M30 150l3 22"/></defs></g>
</svg>
`;


const pauseAfterFlock = 950;
const layerInterval = 128;
const maxCopies = 14;
const paleCopies = 3;
const eraseStart = maxCopies * layerInterval;
const fallDuration = eraseStart + (maxCopies - 1) * layerInterval;
const cues = [
    { id: "13", delay: 0,   step: 11, top: -68 },
    { id: "06", delay: 230, step: 9,  top: -64 },
    { id: "10", delay: 450, step: 10, top: -66 },
    { id: "14", delay: 680, step: 10, top: -65 }
];
const waveDuration = cues.at(-1).delay + fallDuration;

export function chronicleFallFrame(elapsed) {
    return cues.map(({ id, delay, step, top }) => {
        const age = elapsed - delay;
        const count = age < 0 ? 0 : Math.min(maxCopies, 1 + Math.floor(age / layerInterval));
        const erased = age < eraseStart ? 0 : Math.min(maxCopies, 1 + Math.floor((age - eraseStart) / layerInterval));
        const blueCount = Math.max(0, count - paleCopies);
        return { id, count: count - erased, erased, blueCount, step, top };
    });
}

const svgNamespace = "http://www.w3.org/2000/svg";
function buildStampCopies(el, cue) {
    const copies = [];
    const [numberX, numberY] = el.dataset.numberAt.split(" ");
    const fragment = document.createDocumentFragment();
    for (let i = 0; i < maxCopies; i += 1) {
        const copy = document.createElementNS(svgNamespace, "g");
        copy.setAttribute("class", "chronicle-fall-stamp");
        copy.setAttribute("transform", "translate(0 " + (cue.top + cue.step * i) + ")");
        const outline = document.createElementNS(svgNamespace, "use");
        outline.setAttribute("href", "#falling-shape-" + cue.id);
        outline.setAttribute("class", "chronicle-fall-stamp__outline");
        const ribs = document.createElementNS(svgNamespace, "use");
        ribs.setAttribute("href", "#falling-ribs-" + cue.id);
        const number = document.createElementNS(svgNamespace, "text");
        number.setAttribute("x", numberX);
        number.setAttribute("y", numberY);
        number.textContent = String(i + 1).padStart(2, "0");
        copy.append(outline, ribs, number);
        fragment.append(copy);
        copies.push(copy);
    }
    el.append(fragment);
    return { el, copies, count: 0, erased: 0 };
}

function setStampFrame(bird, count, erased = 0, blueCount = 0) {
    if (bird.count === count && bird.erased === erased) return;
    bird.count = count;
    bird.erased = erased;
    bird.el.toggleAttribute("data-fall-visible", count > 0);
    bird.copies.forEach((copy, i) => {
        copy.toggleAttribute("data-imprinted", i >= erased && i < erased + count);
        copy.toggleAttribute("data-cobalt", i < blueCount);
    });
}

// A side wave is earned by a completed foreground flock. Opening in the
// background, interrupting a fall, or leaving this page never queues a replay.
export function bindChronicleFallingBirds(workspace, dial, slot) {
    const flock = workspace.querySelector(".chronicle-flock");
    const host = workspace.parentElement;
    if (!flock || !host) return;
    const root = document.documentElement;
    const wide = window.matchMedia("(min-width: 1100px)");
    const poses = cues.map(cue => [cue, workspace.querySelector("#falling-bird-" + cue.id)]);
    if (poses.some(([, el]) => !el)) return;
    const birds = new Map(poses.map(([cue, el]) => [cue.id, buildStampCopies(el, cue)]));

    let pending = false;
    let flockWasPlaying = false;
    let timer = null;
    let frame = null;
    let startedAt = 0;
    const active = () => workspace.isConnected && !document.hidden && wide.matches &&
        root.dataset.theme === "living-chronicle" && root.dataset.motion === "gentle";
    const busy = () => !dial.hasAttribute("data-idle") || dial.classList.contains("home-scan") ||
        Boolean(slot.contains(document.activeElement) && document.activeElement?.matches("input, textarea, [contenteditable]"));
    const stopWaiting = () => {
        if (timer !== null) window.clearTimeout(timer);
        timer = null;
    };
    function stopWave() {
        if (frame !== null) window.cancelAnimationFrame(frame);
        frame = null;
        delete workspace.dataset.fallPlaying;
        for (const bird of birds.values()) setStampFrame(bird, 0);
    }
    function draw(now) {
        if (!active() || busy() || flock.hasAttribute("data-flock-playing") || now - startedAt >= waveDuration) {
            stopWave();
            return;
        }
        for (const { id, count, erased, blueCount } of chronicleFallFrame(now - startedAt)) {
            setStampFrame(birds.get(id), count, erased, blueCount);
        }
        frame = window.requestAnimationFrame(draw);
    }
    function sync() {
        if (!active()) {
            pending = false;
            flockWasPlaying = false;
            stopWaiting();
            stopWave();
            return;
        }
        if (flock.hasAttribute("data-flock-playing")) {
            flockWasPlaying = true;
            pending = false;
            stopWaiting();
            if (frame !== null) stopWave();
            return;
        }
        if (flockWasPlaying) {
            flockWasPlaying = false;
            pending = true;
        }
        if (busy()) {
            stopWaiting();
            if (frame !== null) stopWave();
            return;
        }
        if (!pending || timer !== null) return;
        timer = window.setTimeout(() => {
            timer = null;
            if (!active() || busy() || flock.hasAttribute("data-flock-playing")) return sync();
            pending = false;
            workspace.dataset.fallPlaying = "";
            startedAt = performance.now();
            frame = window.requestAnimationFrame(draw);
        }, pauseAfterFlock);
    }

    const events = new AbortController();
    const options = { signal: events.signal };
    const observer = new MutationObserver(() => {
        if (!workspace.isConnected) {
            sync();
            observer.disconnect();
            events.abort();
        } else {
            sync();
        }
    });
    observer.observe(host, { childList: true });
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme", "data-motion"] });
    observer.observe(flock, { attributes: true, attributeFilter: ["data-flock-playing"] });
    observer.observe(dial, { attributes: true, attributeFilter: ["class", "data-idle"] });
    document.addEventListener("visibilitychange", sync, options);
    slot.addEventListener("focusin", sync, options);
    slot.addEventListener("focusout", () => queueMicrotask(sync), options);
    wide.addEventListener("change", sync, options);
    sync();
}
