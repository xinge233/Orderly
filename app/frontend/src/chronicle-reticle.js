// Cursor geometry and spring response adapted from Funkierry / the-masses-travels.
// See themes/living-chronicle/THIRD_PARTY_NOTICES.md.
const targetSelector = 'button:not(:disabled), a[href], [role="button"], input[type="range"], select';
const nativeSelector = 'input:not([type="range"]), textarea, [contenteditable], [role="textbox"]';

// Funkierry click ripple from the offline reference; only namespaced for Orderly.
function spawnReferenceRipple(i,t,e){const n="NACTIEVSOKRL"[Math.floor(Math.random()*12)],s=document.createElement("div");s.className="chronicle-click-ripple",s.style.left=`${t}px`,s.style.top=`${e}px`,s.innerHTML=`<i></i><i></i><b>${n}</b><span>${String(Math.round(t)).padStart(4,"0")} · ${String(Math.round(e)).padStart(4,"0")}</span>`,i.append(s),setTimeout(()=>s.remove(),1500)}

export function bindChronicleReticle(workspace, finePointer) {
    const rippleLayer = document.createElement("div");
    rippleLayer.className = "chronicle-click-ripples";
    rippleLayer.setAttribute("aria-hidden", "true");
    workspace.append(rippleLayer);
    workspace.addEventListener("click", (event) => {
        if (!event.detail || event.button !== 0
            || document.documentElement.dataset.motion !== "gentle"
            || event.target.closest("button,[data-action]")) return;
        spawnReferenceRipple(rippleLayer, event.clientX, event.clientY);
    });
    const el = document.createElement("div");
    el.className = "chronicle-reticle";
    el.setAttribute("aria-hidden", "true");
    el.innerHTML = '<i class="r-dot"></i><div class="r-box"><b></b><b></b><b></b><b></b></div><span class="r-label"></span>';
    workspace.append(el);
    const composerSlot = workspace.querySelector(".chronicle-composer-slot");
    const composerRowSelector = '.ai-dock[data-composer="open"] .ai-composer__form';
    let lockedComposer = null;
    // One proximity state drives both the reticle and the composer surface.
    function findNearbyComposer(px, py) {
        const row = composerSlot?.querySelector(composerRowSelector);
        if (!row) {
            composerSlot?.removeAttribute("data-composer-near");
            return null;
        }
        const bounds = row.getBoundingClientRect();
        const dx = Math.max(bounds.left - px, px - bounds.right, 0);
        const dy = Math.max(bounds.top - py, py - bounds.bottom, 0);
        const reach = composerSlot.hasAttribute("data-composer-near") ? 80 : 56;
        const near = bounds.width > 0 && bounds.height > 0 && Math.hypot(dx, dy) <= reach;
        composerSlot.toggleAttribute("data-composer-near", near);
        return near ? row : null;
    }
    const box = el.querySelector(".r-box");
    const label = el.querySelector(".r-label");
    let x, y, target, previous, pending = 0;
    const state = { el, box, label, bx: 0, by: 0, bw: 30, bh: 30 };
    const hide = () => {
        cancelAnimationFrame(pending);
        pending = 0;
        target = null;
        lockedComposer = null;
        workspace.classList.remove("has-chronicle-reticle");
        el.classList.remove("visible", "locked", "press");
    };
    function draw(now) {
        pending = 0;
        if (!workspace.isConnected || !finePointer.matches || document.documentElement.dataset.motion !== "gentle") {
            hide();
            return;
        }
        let e = x - 15, n = y - 15, s = 30, r = 30;
        if (target?.isConnected) {
            const o = target.getBoundingClientRect();
            if (target === lockedComposer || (o.width < innerWidth * .6 && o.height < innerHeight * .5)) {
                e = o.left - 6; n = o.top - 6; s = o.width + 12; r = o.height + 12;
            }
        }
        const t = Math.min(.05, Math.max(.001, (now - previous) / 1000));
        previous = now;
        // Original follow formula and corner-box dimensions, isolated from the star chart.
        follow.call(state, t, e, n, s, r);
        const labelX = Math.max(2, Math.min(state.bx, innerWidth - 112));
        const labelY = state.by + state.bh + 6;
        label.style.transform = xform(labelX, labelY + 14 > innerHeight ? state.by - 14 : labelY);
        if (Math.max(Math.abs(state.bx - e), Math.abs(state.by - n), Math.abs(state.bw - s), Math.abs(state.bh - r)) > .1) {
            pending = requestAnimationFrame(draw);
        }
    }
    const xform = (a, b) => 'translate(' + a + 'px,' + b + 'px)';
    function follow(t, e, n, s, r) {
        const a=1-Math.exp(-t*22);
        this.bx+=(e-this.bx)*a;
        this.by+=(n-this.by)*a;
        this.bw+=(s-this.bw)*a;
        this.bh+=(r-this.bh)*a;
        this.box.style.transform=xform(this.bx,this.by);
        this.box.style.width=this.bw+"px";
        this.box.style.height=this.bh+"px";
    }
    workspace.addEventListener("pointermove", (event) => {
        if (event.pointerType !== "mouse" || !finePointer.matches) {
            composerSlot?.removeAttribute("data-composer-near");
            hide();
            return;
        }
        lockedComposer = findNearbyComposer(event.clientX, event.clientY);
        if (document.documentElement.dataset.motion !== "gentle"
            || (!lockedComposer && event.target.closest(nativeSelector))) {
            hide();
            return;
        }
        x = event.clientX; y = event.clientY;
        el.style.setProperty("--x", x + "px");
        el.style.setProperty("--y", y + "px");
        if (!el.classList.contains("visible")) {
            Object.assign(state, { bx: x - 15, by: y - 15, bw: 30, bh: 30 });
            el.classList.add("visible");
            workspace.classList.add("has-chronicle-reticle");
        }
        target = lockedComposer || event.target.closest(targetSelector);
        el.classList.toggle("locked", Boolean(target));
        const name = target?.getAttribute("aria-label");
        label.textContent = name && name.length < 18 ? name
            : "X " + String(Math.round(x)).padStart(4, "0") + "  Y " + String(Math.round(y)).padStart(4, "0");
        refresh();
    }, { passive: true });
    workspace.addEventListener("pointerdown", () => {
        if (el.classList.contains("visible")) el.classList.add("press");
    });
    workspace.addEventListener("pointerup", () => el.classList.remove("press"));
    function refresh() {
        if (!pending && el.classList.contains("visible")) {
            previous = performance.now() - 1000 / 60;
            draw(performance.now());
        }
    }
    composerSlot?.addEventListener("input", refresh);
    function leave() {
        composerSlot?.removeAttribute("data-composer-near");
        hide();
    }
    workspace.addEventListener("pointerleave", leave);
    workspace.addEventListener("pointercancel", leave);
}
