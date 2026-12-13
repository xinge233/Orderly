const sweepMs = 360;
const fadeMs = 90;
const maxPrepareMs = 260;

export const CHRONICLE_VIEW_DURATION = sweepMs + fadeMs;

const clamp = (value) => Math.min(1, Math.max(0, value));
const bezier = (t, a, b) => 3 * (1 - t) ** 2 * t * a + 3 * (1 - t) * t ** 2 * b + t ** 3;

function sweepPosition(elapsed) {
    const x = clamp(elapsed / sweepMs);
    if (x === 0 || x === 1) return x;
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < 14; i++) {
        const t = (lo + hi) / 2;
        if (bezier(t, 0.32, 0.19) < x) lo = t;
        else hi = t;
    }
    return bezier((lo + hi) / 2, 0.02, 1);
}

// Each stop is the position the edge had when that opacity began.
// Behind the edge every point gets the same local fade time, even on an easing curve.
export function chronicleViewMask(elapsed, width, height) {
    const angle = 90 + Math.atan(0.17 * width / Math.max(1, height)) * 180 / Math.PI;
    const stops = [];
    for (let step = 10; step >= 0; step--) {
        const alpha = step / 10;
        const offset = sweepPosition(elapsed - alpha * fadeMs) * 100;
        stops.push(`rgba(0, 0, 0, ${alpha}) ${offset.toFixed(4)}%`);
    }
    return `linear-gradient(${angle.toFixed(3)}deg, ${stops.join(", ")})`;
}

export function createChronicleViewTransition(doc = document, win = window) {
    const root = doc.documentElement;
    let active = null;

    function cancel() {
        const run = active;
        if (!run) return;
        active = null;
        win.clearTimeout(run.timeout);
        win.cancelAnimationFrame(run.frame);
        run.transition?.skipTransition();
        root.removeAttribute("data-chronicle-view-sweep");
        root.style.removeProperty("--chronicle-view-mask");
    }

    function eligible() {
        return root.dataset.theme === "living-chronicle"
            && root.dataset.motion === "gentle"
            && doc.visibilityState !== "hidden"
            && typeof doc.startViewTransition === "function"
            && win.CSS?.supports("mask-image", "linear-gradient(black, transparent)");
    }

    function run(main, update) {
        if (!eligible()) return update();
        const width = main.offsetWidth;
        const height = main.offsetHeight;
        if (!width || !height) return update();
        const current = {};
        active = current;
        root.dataset.chronicleViewSweep = "preparing";
        root.style.setProperty("--chronicle-view-mask", chronicleViewMask(0, width, height));
        try {
            current.transition = doc.startViewTransition(update);
        } catch {
            cancel();
            return update();
        }
        // A cold import or history request must not hide the existing loading feedback.
        current.timeout = win.setTimeout(() => {
            if (active === current) cancel();
        }, maxPrepareMs);
        current.transition.ready.then(() => {
            if (active !== current) return;
            win.clearTimeout(current.timeout);
            if (!eligible()) {
                cancel();
                return;
            }
            root.dataset.chronicleViewSweep = "active";
            main.dataset.chronicleViewPresented = "";
            const measuredWidth = main.offsetWidth || width;
            const measuredHeight = main.offsetHeight || height;
            const started = win.performance.now();
            function paint(now) {
                if (active !== current) return;
                if (!eligible()) {
                    cancel();
                    return;
                }
                const elapsed = now - started;
                root.style.setProperty("--chronicle-view-mask", chronicleViewMask(elapsed, measuredWidth, measuredHeight));
                if (elapsed < CHRONICLE_VIEW_DURATION) {
                    current.frame = win.requestAnimationFrame(paint);
                } else {
                    cancel();
                }
            }
            paint(started);
        }).catch(() => {
            if (active === current) cancel();
        });
        current.transition.finished.then(() => {
            if (active === current) cancel();
        }, () => {
            if (active === current) cancel();
        });
        return current.transition.updateCallbackDone;
    }

    doc.addEventListener("visibilitychange", () => {
        if (doc.visibilityState === "hidden") cancel();
    });
    return { cancel, run };
}
