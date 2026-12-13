// Frame holds sampled from the C04 pass in the approved recording.
const poses = [150, 150, 167, 83, 67, 150, 233, 83, 167];
const cycle = poses.reduce((sum, hold) => sum + hold, 0);
const widths = [[49, 62], [68, 82], [93, 106]];
const maxAirborne = 3;
const firstWait = 1100;

const layerMarkup = (depth, count) =>
    '<div class="chronicle-feather-flight chronicle-feather-flight--' + depth +
    '" aria-hidden="true" hidden>' + '<i hidden></i>'.repeat(count) + '</div>';
export const chronicleFeatherFlight = layerMarkup("far", maxAirborne);
export const chronicleFeatherFlightForeground = layerMarkup("near", 1);

function makePath(depth, random) {
    const range = (a, b) => a + (b - a) * random();
    const mode = random();
    const start = depth === "near" ? range(0.16, 0.36) : range(0.17, 0.52);
    let drop, lead, follow;
    if (mode < 0.35) {
        // Shallow glides retain most of their entry height.
        drop = range(0.015, 0.065);
        lead = range(0.24, 0.42);
        follow = range(0.54, 0.76);
    } else if (mode < 0.68) {
        // Allow some birds to travel nearly level before banking upward.
        drop = range(0.10, 0.30);
        lead = range(0.00, 0.10);
        follow = range(0.08, 0.36);
    } else {
        drop = range(0.075, 0.29);
        lead = range(0.17, 0.40);
        follow = range(0.49, 0.78);
    }
    const rise = Math.min(drop, start - 0.055);
    // Keep horizontal progress close to linear while retaining randomized climbs and glides.
    const right = range(1.057, 1.080);
    const left = -range(0.057, 0.080);
    const step = (left - right) / 3;
    return {
        vertical: [start, start - rise * lead, start - rise * follow, start - rise],
        horizontal: [right, right + step + range(-0.022, 0.022), left - step + range(-0.022, 0.022), left]
    };
}

function looksLike(a, b) {
    return a.vertical.every((v, i) => Math.abs(v - b.vertical[i]) < 0.044);
}

export function featherFlightPlan(airborne, decorative, random = Math.random) {
    if (airborne.length >= maxAirborne || (decorative && airborne.length !== 0)) return null;
    const admit = [1, 0.64, 0.16][airborne.length];
    if (airborne.length > 0 && random() >= admit) return null;

    const depth = !decorative && !airborne.some(p => p.depth === "near") && random() < 0.25 ? "near" : "far";
    const roll = decorative ? 0 : random();
    const size = roll < (depth === "far" ? 0.65 : 0.28) ? 0 : roll < 0.92 ? 1 : 2;
    const [min, max] = widths[size];
    const width = min + random() * (max - min);
    const duration = 2550 + random() * 350;
    let path = makePath(depth, random);
    for (let tries = 0; tries < 5 && airborne.some(p => looksLike(p, path)); tries++) {
        path = makePath(depth, random);
    }
    return { depth, size, width, duration, ...path };
}

export function featherCadence(decorative, launched, previousBurst, random = Math.random) {
    if (decorative) return { delay: 1850 + 800 * random(), burst: false };
    if (launched && !previousBurst && random() < 0.025) {
        return { delay: 425 + 175 * random(), burst: true };
    }
    return { delay: 1350 + 700 * random(), burst: false };
}

function bezier([a, b, c, d], t) {
    const u = 1 - t;
    return u ** 3 * a + 3 * u ** 2 * t * b + 3 * u * t ** 2 * c + t ** 3 * d;
}

export function featherFlightFrame(plan, elapsed) {
    const t = Math.max(0, Math.min(1, elapsed / plan.duration));
    let wingAge = Math.max(0, elapsed) % cycle;
    let pose = 0;
    while (wingAge >= poses[pose]) wingAge -= poses[pose++];
    return { x: bezier(plan.horizontal, t), y: bezier(plan.vertical, t), pose };
}

export function bindChronicleFeatherFlight(workspace, dial, composer) {
    const stage = dial.parentElement;
    const host = workspace.parentElement;
    const flock = workspace.querySelector(".chronicle-flock");
    const pools = Object.fromEntries(["near", "far"].map(depth =>
        [depth, [...(stage?.querySelectorAll(".chronicle-feather-flight--" + depth + " > i") ?? [])]]));
    if (!host || pools.near.length !== 1 || pools.far.length !== maxAirborne) return;

    const root = document.documentElement;
    const wide = window.matchMedia("(min-width: 1100px)");
    const events = new AbortController();
    const options = { signal: events.signal };
    const eligible = () => workspace.isConnected && !document.hidden && wide.matches &&
        root.dataset.theme === "living-chronicle" && root.dataset.motion === "gentle";
    const blocked = () => !dial.hasAttribute("data-idle") ||
        Boolean(composer.querySelector(":focus:is(input, textarea, [contenteditable])"));
    const decorative = () => dial.classList.contains("home-scan") ||
        Boolean(flock?.hasAttribute("data-flock-playing")) || workspace.hasAttribute("data-fall-playing");

    const airborne = new Map();
    let timer = 0;
    let frame = 0;
    let previousBurst = false;
    let width = stage.clientWidth;
    let height = stage.clientHeight;

    function land(sprite) {
        airborne.delete(sprite);
        sprite.removeAttribute("data-feather-active");
        sprite.hidden = true;
        sprite.removeAttribute("style");
    }

    function stopAll() {
        if (timer) window.clearTimeout(timer);
        if (frame) window.cancelAnimationFrame(frame);
        timer = 0;
        frame = 0;
        previousBurst = false;
        for (const sprite of airborne.keys()) land(sprite);
    }

    function requestFrame() {
        if (airborne.size && !frame) frame = window.requestAnimationFrame(tick);
    }

    function tick(now) {
        frame = 0;
        if (!eligible() || blocked()) {
            stopAll();
            return;
        }
        for (const [sprite, { plan, start, pose }] of airborne) {
            if (now - start >= plan.duration) {
                land(sprite);
                continue;
            }
            const sample = featherFlightFrame(plan, now - start);
            sprite.style.transform = "translate3d(" + (sample.x * width) + "px," + (sample.y * height) +
                "px,0) translate(-50%,-71.484375%)";
            if (sample.pose !== pose) {
                sprite.style.backgroundPositionX = (sample.pose * 12.5) + "%";
                airborne.get(sprite).pose = sample.pose;
            }
            if (sprite.hidden) {
                sprite.hidden = false;
                sprite.setAttribute("data-feather-active", "");
            }
        }
        requestFrame();
    }

    function tryTakeoff() {
        timer = 0;
        if (!eligible() || blocked()) {
            stopAll();
            return;
        }
        const now = performance.now();
        // A suspended tab or slow frame may not have retired an expired sprite yet.
        for (const [sprite, bird] of airborne) if (now - bird.start >= bird.plan.duration) land(sprite);
        const busy = decorative();
        const active = [...airborne.values()].map(bird => bird.plan);
        const plan = featherFlightPlan(active, busy);
        if (plan) {
            const sprite = pools[plan.depth].find(node => !airborne.has(node));
            const scale = Math.max(0.83, Math.min(1.24, width / 1183));
            sprite.style.width = (plan.width * scale) + "px";
            airborne.set(sprite, { plan, start: now, pose: -1 });
            requestFrame();
        }
        // No backlog: a denied takeoff vanishes instead of firing when a slot frees up.
        const { delay, burst } = featherCadence(busy, Boolean(plan), previousBurst);
        previousBurst = burst;
        timer = window.setTimeout(tryTakeoff, delay);
    }

    function sync() {
        if (!eligible() || blocked()) stopAll();
        else if (!timer) timer = window.setTimeout(tryTakeoff, firstWait);
    }

    const measure = new ResizeObserver(() => {
        width = stage.clientWidth;
        height = stage.clientHeight;
    });
    measure.observe(stage);
    const observer = new MutationObserver(() => {
        sync();
        if (!workspace.isConnected) {
            observer.disconnect();
            measure.disconnect();
            events.abort();
        }
    });
    observer.observe(host, { childList: true });
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme", "data-motion"] });
    observer.observe(dial, { attributes: true, attributeFilter: ["data-idle"] });
    document.addEventListener("visibilitychange", sync, options);
    composer.addEventListener("focusin", sync, options);
    composer.addEventListener("focusout", () => queueMicrotask(sync), options);
    wide.addEventListener("change", sync, options);
    sync();
}
