import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const app = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");
const match = app.match(/async function requestHostShutdown\(\) \{([\s\S]*?)^\}/m);
assert.ok(match);
const run = new (Object.getPrototypeOf(async function(){}).constructor)(
  "state", "window", "pendingModuleBuilds", "syncExitTrigger", "document",
  "setSettingsStatus", "toast", "api", "errorMessage", match[1]);

function scenario({native=true, confirmed=true, executing=false, fail=false}={}) {
  const calls=[], state={executing};
  const page={confirm:()=>{calls.push("confirm");return confirmed;}};
  if(native) page.orderlyRequestDesktopExit=()=>calls.push("native");
  const api={shutdownHost:async()=>{calls.push("http"); if(fail) throw Error("busy"); return {};}};
  const enter=()=>run(state,page,()=>[],()=>{},
    {querySelector:()=>({setAttribute(){},removeAttribute(){}})},()=>{},()=>{},api,String);
  return {calls,state,enter};
}
test("desktop exit after confirmation delegates only to native and can retry if cancelled there", async()=>{
  const s=scenario(); await s.enter(); await s.enter();
  assert.deepEqual(s.calls,["confirm","native","confirm","native"]);
  assert.notEqual(s.state.shutdownRequested,true);
});
test("cancel or active action makes neither a native request nor an HTTP request", async()=>{
  for(const kwargs of [{confirmed:false},{executing:true}]) {
    const s=scenario(kwargs); await s.enter();
    assert.equal(s.calls.includes("native")||s.calls.includes("http"),false);
  }
});
test("browser still uses one confirmed HTTP shutdown and recovers if denied", async()=>{
  const s=scenario({native:false});await s.enter();await s.enter();
  assert.deepEqual(s.calls,["confirm","http"]);
  const b=scenario({native:false,fail:true});await b.enter();
  assert.equal(b.state.shutdownRequested,false);
});
