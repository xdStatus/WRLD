"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const html = fs.readFileSync(path.resolve(__dirname,"../app/src/main/assets/index.html"),"utf8");
const js = html.split("<script>")[1].split("</script>")[0];
const src = fs.readFileSync(path.resolve(__dirname,"../app/src/main/java/com/wrld/player/MainActivity.kt"),"utf8");
assert.match(html,/id="luckIndicator"[^>]+role="slider"[^>]+aria-valuemin="1"[^>]+aria-valuemax="10"/);
assert.match(html,/\.luck-indicator\{[^}]+touch-action:pan-y/);
assert.doesNotMatch(html,/shuffle-hint/);
assert.match(src,/@JavascriptInterface fun luckTick\(\)/);
assert.match(src,/performHapticFeedback\(android\.view\.HapticFeedbackConstants\.CLOCK_TICK\)/);
const extract=(a,b)=>js.slice(js.indexOf(a),js.indexOf(b,js.indexOf(a)));
const init=extract("function initLuckScrubber(","initLuckScrubber(el(");
const clamp=extract("function clampLuck(","try{\n var savedLuck");
function target(){
 const listeners={},classes=new Set(),captures=new Set();
 return {classes, captures, classList:{add:x=>classes.add(x),remove:x=>classes.delete(x)},
  addEventListener:(n,fn)=>listeners[n]=fn,emit:(n,e={})=>listeners[n]?.(e),
  setPointerCapture:id=>captures.add(id),hasPointerCapture:id=>captures.has(id),releasePointerCapture:id=>captures.delete(id)};
}
const indicator=target(),window=target(),document=target();
const luck={enabled:true,multiplier:3},saved=[],ticks=[],timers=new Map();
let serial=0;
const api=new Function("indicator","window","document","luck","saveLuck","call","setTimeout","clearTimeout",clamp+"\n"+init+"\ninitLuckScrubber(indicator);");
api(indicator,window,document,luck,()=>saved.push(luck.multiplier),method=>ticks.push(method),fn=>{timers.set(++serial,fn);return serial},id=>timers.delete(id));
const event=(x=100,y=80,id=1)=>({pointerId:id,button:0,isPrimary:true,clientX:x,clientY:y,cancelable:true,preventDefault(){}});
const fireTimers=()=>{const fns=[...timers.values()];timers.clear();fns.forEach(fn=>fn())};
// A tap peeks at the chance without changing the actual multiplier.
indicator.emit("pointerdown",event());indicator.emit("pointerup",event());
assert.equal(luck.multiplier,3);assert.ok(indicator.classes.has("is-peeking"));fireTimers();
assert.equal(ticks.length,0);assert.equal(indicator.classes.size,0);
// Hold, scrub right and left, save every distinct value and haptic tick.
indicator.emit("pointerdown",event());fireTimers();assert.ok(indicator.classes.has("is-adjusting"));
indicator.emit("pointermove",event(109));assert.equal(luck.multiplier,3);
indicator.emit("pointermove",event(110));assert.equal(luck.multiplier,3.5);
indicator.emit("pointermove",event(130));assert.equal(luck.multiplier,4.5);
indicator.emit("pointermove",event(120));assert.equal(luck.multiplier,4);
indicator.emit("pointermove",event(500));assert.equal(luck.multiplier,10);
indicator.emit("pointermove",event(490));assert.equal(luck.multiplier,9.5);
indicator.emit("pointermove",event(-100));assert.equal(luck.multiplier,1);
indicator.emit("pointermove",event(-90));assert.equal(luck.multiplier,1.5);
indicator.emit("pointerup",event());assert.equal(indicator.classes.size,0);assert.equal(indicator.captures.size,0);
assert.deepEqual(saved,[3.5,4.5,4,10,9.5,1,1.5]);assert.equal(ticks.length,saved.length);
assert.ok(ticks.every(x=>x==="luckTick"));
// Vertical scroll and pointer cancellation must not adjust the value.
indicator.emit("pointerdown",event());indicator.emit("pointermove",event(102,110));indicator.emit("pointermove",event(180,110));
assert.equal(luck.multiplier,1.5);assert.equal(indicator.captures.size,0);
indicator.emit("pointerdown",event());indicator.emit("pointercancel",event());fireTimers();assert.equal(indicator.classes.size,0);
indicator.emit("keydown",{key:"End",preventDefault(){}});assert.equal(luck.multiplier,10);
indicator.emit("keydown",{key:"ArrowLeft",preventDefault(){}});assert.equal(luck.multiplier,9.5);
indicator.emit("keydown",{key:"Home",preventDefault(){}});assert.equal(luck.multiplier,1);
window.emit("blur");assert.equal(indicator.classes.size,0);
luck.enabled=false;indicator.emit("pointerdown",event());indicator.emit("pointermove",event(160));assert.equal(luck.multiplier,1);
console.log("Luck scrubber: hold, tap preview, half-step drag, limits, reverse, haptics, persistence, native vertical scrolling, cancellation and keyboard passed.");
