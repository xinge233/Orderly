// Decorative home inscriptions for the Living Chronicle theme.
export const inscriptionDuration = 3200;
const firstDelay = 8000;
const gap = () => 22000 + Math.random() * 14000;
const haloMargin = 14;
// The disc's parallax moves ±7px horizontally and ±5px vertically.
// Reserve the full opposite-to-opposite displacement during one inscription.
const discMotionMargin = Math.hypot(14, 10);
const phrases = [
    "羽兽何以飞翔", "草木何以着花", "铳械何以鸣响", "天使何以言语",
    "天使何以感受", "天使何以连结", "天使何以延续", "天使何以存在",
    "“自掩其罪，必得苦痛。”", "难道只有完美无缺的事物才配成为信仰吗？",
    "我们为什么要向一辆车告解", "又为什么要用铳弹替代词句？",
    "我们为什么会为别人的伤痛流泪", "又为什么会因甜品的香气而欢笑？"
];

export function inscriptionClearsDisc({ x, y, width, height, drop }, { cx, cy, radius }) {
    const dx = Math.max(x - haloMargin - cx, 0, cx - x - width - haloMargin);
    const dy = Math.max(y - haloMargin - cy, 0, cy - y - height - drop - haloMargin);
    return Math.hypot(dx, dy) > radius;
}

export function bindChronicleInscriptions(workspace, dial) {
    const stage = workspace.querySelector(".chronicle-stage");
    const chart = dial?.querySelector(".chronicle-dial__original");
    const solidDisc = chart?.querySelector(".chronicle-original-fill");
    const host = workspace.parentElement;
    if (!stage || !solidDisc || !host || typeof Element.prototype.animate !== "function") return;
    const layer = document.createElement("div");
    layer.className = "chronicle-inscriptions";
    layer.setAttribute("aria-hidden", "true");
    stage.append(layer);

    const config = document.documentElement;
    const events = new AbortController();
    let pending;
    let active;
    let enabled = false;
    let entered = false;
    let last = -1;
    const bag = [];

    function nextIndex() {
        if (last < 0) return 0;
        if (bag.length === 0) {
            bag.push(...phrases.map((_, i) => i));
            for (let i = bag.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1));
                [bag[i], bag[j]] = [bag[j], bag[i]];
            }
            if (bag[0] === last) [bag[0], bag[1]] = [bag[1], bag[0]];
        }
        return bag.shift();
    }

    function clear() {
        clearTimeout(pending);
        pending = undefined;
        if (active) {
            const previous = active;
            active = undefined;
            previous.optics.cancel();
            previous.movement.cancel();
            previous.node.remove();
        }
    }

    function schedule(delay) {
        clearTimeout(pending);
        if (enabled) pending = setTimeout(play, delay);
    }

    function play() {
        pending = undefined;
        if (!enabled || !workspace.isConnected || document.hidden || active) return;
        const bounds = layer.getBoundingClientRect();
        if (bounds.width < 680 || !dial.hasAttribute("data-idle")) {
            schedule(gap());
            return;
        }
        // The painted disc is a <use> of this circle definition; the definition has
        // no client rect. Project its SVG coordinates through the live chart instead.
        const matrix = chart.getScreenCTM();
        if (!matrix || !matrix.a || !matrix.d) {
            schedule(gap());
            return;
        }
        const point = new DOMPoint(solidDisc.cx.baseVal.value, solidDisc.cy.baseVal.value).matrixTransform(matrix);
        const center = {
            cx: point.x - bounds.left,
            cy: point.y - bounds.top,
            radius: solidDisc.r.baseVal.value * Math.max(Math.hypot(matrix.a, matrix.b),
                Math.hypot(matrix.c, matrix.d)) + discMotionMargin
        };
        const index = nextIndex();
        const text = phrases[index];
        const node = document.createElement("p");
        node.className = "chronicle-inscription";
        if (text.length > 10) node.dataset.length = text.length > 15 ? "long" : "medium";
        node.textContent = text;
        layer.append(node);

        const width = Math.floor(bounds.width * .142);
        node.style.width = width + "px";
        const height = node.getBoundingClientRect().height;
        const drop = Math.min(50, bounds.height * .075);
        const randomBetween = (a, b) => a + Math.random() * (b - a);
        let position;
        for (const side of Math.random() < .5 ? ["left", "right"] : ["right", "left"]) {
            const right = side === "right";
            const start = right ? center.cx : bounds.width * .058;
            const end = (right ? bounds.width * .94 : center.cx) - width;
            if (end < start || width < 96) continue;
            for (let i = 0; i < 8; i++) {
                const x = randomBetween(start, end);
                const y = bounds.height * randomBetween(right ? .22 : .36, .60);
                if (y + height + drop + haloMargin <= bounds.height &&
                        inscriptionClearsDisc({ x, y, width, height, drop }, center)) {
                    position = { x, y, side };
                    break;
                }
            }
            if (position) break;
        }
        if (!position) {
            node.remove();
            if (last >= 0) bag.unshift(index);
            schedule(gap());
            return;
        }
        node.style.left = position.x + "px";
        node.style.top = position.y + "px";
        node.dataset.side = position.side;
        node.dataset.drop = String(drop);
        last = index;

        const timing = { duration: inscriptionDuration, fill: "both" };
        const movement = node.animate([
            { transform: "translate3d(0,0,0)" },
            { transform: "translate3d(0," + drop + "px,0)" }
        ], { ...timing, easing: "linear" });
        const optics = node.animate([
            { opacity: 0, filter: "blur(2.4px)", offset: 0, easing: "cubic-bezier(.25,.3,.45,1)" },
            { opacity: .95, filter: "blur(0px)", offset: .18 },
            { opacity: .91, filter: "blur(0px)", offset: .69, easing: "cubic-bezier(.35,0,.8,.8)" },
            { opacity: .3, filter: "blur(2.8px)", offset: .91 },
            { opacity: 0, filter: "blur(4.5px)", offset: 1 }
        ], timing);
        const current = { node, optics, movement };
        active = current;
        void optics.finished.then(() => {
            if (active !== current) return;
            clear();
            schedule(gap());
        }, () => {});
    }

    function sync() {
        const next = workspace.isConnected && config.dataset.theme === "living-chronicle" &&
            config.dataset.motion === "gentle" && !document.hidden;
        if (enabled === next) return;
        enabled = next;
        clear();
        if (enabled) {
            schedule(entered ? gap() : firstDelay);
            entered = true;
        }
    }
    const resize = new ResizeObserver(() => {
        if (active) {
            clear();
            schedule(gap());
        }
    });
    const observer = new MutationObserver(() => {
        if (workspace.isConnected) sync();
        else {
            enabled = false;
            clear();
            observer.disconnect();
            resize.disconnect();
            events.abort();
        }
    });
    observer.observe(host, { childList: true });
    observer.observe(config, { attributes: true, attributeFilter: ["data-theme", "data-motion"] });
    resize.observe(stage);
    document.addEventListener("visibilitychange", sync, { signal: events.signal });
    sync();
}
