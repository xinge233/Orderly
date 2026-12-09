// Geometry, tracking and renderer ported from Funkierry / the-masses-travels (node-field).
// See themes/living-chronicle/THIRD_PARTY_NOTICES.md.
function ne(i){let t=i>>>0||1;return()=>(t^=t<<13,t^=t>>>17,t^=t<<5,(t>>>0)%1e5/1e5)}
class NodeField{constructor(t){this.canvas=t,this.ctx=t.getContext("2d"),this.ctx&&this.resize()}
    canvas;ctx;nodes=[];hub={x:.5,y:.5};target={x:.5,y:.5};anchor={x:.6,y:.45,r:.2};w=0;h=0;active=!1;auto=!1;clock=0;ink="54,62,66";blue="58,91,194";alpha=1;
    resize(){const t=Math.min(devicePixelRatio,1.5);this.w=this.canvas.clientWidth,this.h=this.canvas.clientHeight,this.canvas.width=this.w*t,this.canvas.height=this.h*t,this.ctx.setTransform(t,0,0,t,0,0)}
    set(t,e,n,s){const r=ne(t),[a,o,l,c]=e;this.anchor=s,this.nodes=[...Array(n)].map((h,u)=>({x:a+r()*(l-a),y:o+r()*(c-o),r:4+r()*(u%5===0?22:10),n:u===2?1:u===7?2:void 0,seed:r()*10})),this.hub={x:s.x,y:s.y},this.target={...this.hub}}
    point(t,e){this.w&&(this.target={x:t/this.w,y:e/this.h})}
    frame(t){const e=this.ctx;if(e.clearRect(0,0,this.w,this.h),!this.active||!this.nodes.length)return;this.clock+=t,this.auto&&(this.target={x:this.anchor.x+Math.cos(this.clock*.7)*this.anchor.r*.6,y:this.anchor.y+Math.sin(this.clock*1.1)*this.anchor.r*.35});const n=1-Math.exp(-t*6);this.hub.x+=(this.target.x-this.hub.x)*n,this.hub.y+=(this.target.y-this.hub.y)*n;const s=this.hub.x*this.w,r=this.hub.y*this.h,a=Math.min(this.w,this.h)*.42,o=this.nodes.map(p=>{const g=Math.max(0,1-Math.hypot(p.x*this.w-s,p.y*this.h-r)/a)*.03;return{x:(p.x+Math.sin(this.clock*.4+p.seed)*.004+(this.hub.x-p.x)*g)*this.w,y:(p.y+Math.cos(this.clock*.33+p.seed)*.004+(this.hub.y-p.y)*g)*this.h}}),l=this.nodes.map((p,g)=>({n:p,i:g,d:Math.hypot(o[g].x-s,o[g].y-r)})).sort((p,g)=>p.d-g.d);e.save(),e.lineWidth=1;const c=this.anchor.x*this.w,h=this.anchor.y*this.h,u=this.anchor.r*Math.min(this.w,this.h);e.save(),e.translate(c,h),e.rotate(this.clock*.05),e.fillStyle=`rgba(${this.ink},${.38*this.alpha})`;for(let p=0;p<96;p++){const g=p/96*Math.PI*2;e.fillRect(Math.cos(g)*u-1,Math.sin(g)*u-1,1.5,1.5)}e.restore();
        e.strokeStyle=`rgba(${this.ink},${.26*this.alpha})`,e.beginPath(),o.forEach((p,g)=>{g%4===0?e.moveTo(p.x,p.y):e.lineTo(p.x,p.y)}),e.stroke();
        l.forEach(({n:p,i:g,d:_},m)=>{const{x:d,y:x}=o[g],y=m<6&&_<a,v=(y?.55:.16)*this.alpha,E=p.r*(1+(y?Math.sin(this.clock*2+p.seed)*.08:0));e.strokeStyle=`rgba(${this.ink},${v})`,e.beginPath(),e.arc(d,x,E,0,Math.PI*2),e.stroke(),y&&(e.strokeStyle=`rgba(${m===0?this.blue:this.ink},${(1-_/a)*.6*this.alpha})`,e.beginPath(),e.moveTo(s,r),e.lineTo(d-(d-s)/Math.max(_,1e-6)*E,x-(x-r)/Math.max(_,1e-6)*E),e.stroke())});
        e.strokeStyle=`rgba(${this.blue},${.7*this.alpha})`,e.beginPath(),e.moveTo(s-9,r),e.lineTo(s+9,r),e.moveTo(s,r-9),e.lineTo(s,r+9),e.stroke(),e.strokeStyle=`rgba(${this.ink},${.35*this.alpha})`,e.beginPath(),e.arc(s,r,18+Math.sin(this.clock*2)*2,0,Math.PI*2),e.stroke(),e.restore()}}

export function bindChronicleNodeField(stage, finePointer) {
    const canvas = document.createElement("canvas");
    canvas.className = "chronicle-node-field";
    canvas.setAttribute("aria-hidden", "true");
    stage.prepend(canvas);
    const field = new NodeField(canvas);
    if (!field.ctx) return;
    // Original home configuration; lower contrast for the lighter Orderly background.
    field.set(7, [.46, .14, .96, .86], 18, { x: .66, y: .44, r: .21 });
    field.alpha = .72;
    let frame = 0, previous = 0, pointer;
    const enabled = () => finePointer.matches && document.documentElement.dataset.motion === "gentle";
    function stop() {
        cancelAnimationFrame(frame);
        frame = 0;
        previous = 0;
        pointer = null;
        field.active = false;
        canvas.classList.remove("visible");
    }
    function draw(now) {
        frame = 0;
        if (!stage.isConnected || !enabled() || !pointer) {
            stop();
            return;
        }
        const bounds = canvas.getBoundingClientRect();
        const ratio = Math.min(devicePixelRatio, 1.5);
        if (field.w !== canvas.clientWidth || field.h !== canvas.clientHeight
            || canvas.width !== Math.floor(canvas.clientWidth * ratio)) field.resize();
        field.point(pointer.x - bounds.left, pointer.y - bounds.top);
        field.frame(previous ? Math.min((now - previous) / 1000, .05) : 1 / 60);
        previous = now;
        frame = requestAnimationFrame(draw);
    }
    stage.addEventListener("pointermove", (event) => {
        if (event.pointerType !== "mouse" || !enabled()) return;
        pointer = { x: event.clientX, y: event.clientY };
        field.active = true;
        canvas.classList.add("visible");
        if (!frame) frame = requestAnimationFrame(draw);
    }, { passive: true });
    stage.addEventListener("pointerleave", stop);
    stage.addEventListener("pointercancel", stop);
}
