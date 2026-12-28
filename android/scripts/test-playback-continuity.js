"use strict";
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
const root=path.resolve(__dirname,"../app/src/main"),k=name=>fs.readFileSync(path.join(root,"java/com/wrld/player",name+".kt"),"utf8");
const html=fs.readFileSync(path.join(root,"assets/index.html"),"utf8"),js=html.split("<script>")[1].split("</script>")[0];
new Function(js); // whole WebView script parses
const service=k("PlaybackService"),resume=k("PlaybackResumeStore"),profile=k("PlaybackProfile"),memory=k("ListeningMemory"),activity=k("MainActivity"),cache=k("CloudPlaybackCache"),pool=k("RollingShufflePool");
assert.match(service,/resumeStore\?\.restore\(player, it\)/);
assert.match(service,/lastResumeMs >= 5000L/);
assert.match(resume,/player\.playWhenReady = false/);
assert.doesNotMatch(resume,/player\.play\(\)/);
assert.match(resume,/positionPrefs\.getLong\("generation", -1L\) == generation/);
assert.match(resume,/items\[storedIndex\]\.mediaId == id/);
assert.match(resume,/profile\.allows\(item\)/);
assert.match(resume,/state\.remaining\.map\(::encode\)/);
assert.match(resume,/state\.postponed\.map\(::encode\)/);
assert.match(profile,/READ_MEDIA_AUDIO/);
assert.match(profile,/uri\.scheme == "content" && uri\.authority == "media"/);
assert.match(profile,/CloudPlaybackPolicy\.accountScope\(identity\)/);
assert.match(memory,/wrld-memory-" \+ profile.key/);
assert.match(memory,/RECENT_LIMIT = 50/);
assert.match(memory,/rows\.sumOf \{ it\.optLong\("ms"\) \}/);
assert.match(service,/lastListenedItem\?\.let \{ item ->\s*memory\?\.add\(item, elapsed\)/);
assert.match(pool,/val fresh = category\.filter/);
assert.match(activity,/PlaybackService\.recentShuffleIds\(\)/);
assert.match(activity,/from > current && to > current/);
assert.match(activity,/player\.getMediaItemAt\(to\)\.mediaId == targetId/);
assert.match(cache,/CloudPlaybackPolicy\.hasSafeBuffer/);
assert.match(cache,/CloudPlaybackPolicy\.targetBytes\([\s\S]*?slot, metered, bufferedAhead\)/);
assert.match(html,/\.queue-reorder\{[^}]+touch-action:none/);
assert.match(html,/id="statsTrigger"/);
assert.match(js,/receiveListeningStats:renderListeningStats/);
assert.match(js,/if\(changed\|\|profileChanged\)[\s\S]*?hideSheet\(\)/);
// Exercise the actual reorder gesture using a small stand-in for the queue DOM.
const section=js.slice(js.indexOf("var queueReorder=null;"),js.indexOf('el("queueList").addEventListener("scroll"',js.indexOf("var queueReorder=null;")));
function target(){
 const c=new Set(),events={};
 return {c,classList:{add:x=>c.add(x),remove:(...xs)=>xs.forEach(x=>c.delete(x)),contains:x=>c.has(x)},addEventListener:(n,f)=>events[n]=f,emit:(n,e={})=>events[n]?.(e)};
}
const rows=[0,1,2,3].map(i=>{
 const x=target();x.dataset={queueIndex:String(10+i),queueSongId:"song"+i};
 x.getBoundingClientRect=()=>({top:i*60,bottom:i*60+60});
 if(i===0)x.c.add("is-current");
 const handle=target(),captures=new Set();
 handle.closest=sel=>sel===".queue-row"?x:handle;
 handle.hasPointerCapture=id=>captures.has(id);handle.setPointerCapture=id=>captures.add(id);handle.releasePointerCapture=id=>captures.delete(id);
 x.handle=handle;return x;
});
rows.forEach((row,i)=>{row.previousElementSibling=rows[i-1];row.nextElementSibling=rows[i+1]});
const list=target(),doc=target(),win=target();
list.scrollTop=0;list.getBoundingClientRect=()=>({top:0,bottom:240});
list.querySelectorAll=sel=>sel===".queue-row:not(.is-current)"?rows.slice(1):rows.filter(r=>r.c.has("drop-before")||r.c.has("drop-after"));
const timers=new Map(),frames=new Map(),calls=[];let num=0;
const add=(m,f)=>{m.set(++num,f);return num};
new Function("el","document","window","call","setTimeout","clearTimeout","requestAnimationFrame","cancelAnimationFrame",section)(()=>list,doc,win,(...args)=>calls.push(args),f=>add(timers,f),id=>timers.delete(id),f=>add(frames,f),id=>frames.delete(id));
const event=(row,y)=>({target:row.handle,pointerId:1,button:0,clientY:y,preventDefault(){}});
list.emit("pointerdown",event(rows[1],90));list.emit("pointerup",event(rows[1],90));
assert.equal(calls.length,0); // no reordering on tap
list.emit("pointerdown",event(rows[1],90));for(const f of [...timers.values()])f();
list.emit("pointermove",event(rows[1],210));
assert.ok(rows[1].c.has("is-reordering"));assert.ok(rows[3].c.has("drop-after"));
list.emit("pointerup",event(rows[1],210));
assert.deepEqual(calls,[["luckTick"],["moveQueued",11,"song1",13,"song3"]]);
assert.equal(rows[1].c.size,0);assert.equal(rows[3].c.size,0);
list.emit("pointerdown",event(rows[3],210));list.emit("pointermove",event(rows[3],80));
assert.ok(rows[1].c.has("drop-before"));
list.emit("pointercancel");assert.equal(calls.filter(x=>x[0]==="moveQueued").length,1);
list.emit("keydown",{key:"ArrowUp",target:rows[1].handle,preventDefault(){}});
assert.equal(calls.filter(x=>x[0]==="moveQueued").length,1); // cannot move ahead of current
list.emit("keydown",{key:"ArrowUp",target:rows[3].handle,preventDefault(){}});
assert.deepEqual(calls.at(-1),["moveQueued",13,"song3",12,"song2"]);
console.log("Playback continuity: scoped paused resume, memory, metered prefetch, private statistics, queue reorder, cancellation and keyboard guards passed.");

// Seeking is a player capability, not a metadata-duration assumption.
assert.match(service,/setConstantBitrateSeekingEnabled\(true\)/);
assert.match(service,/setMp3ExtractorFlags\(Mp3Extractor\.FLAG_ENABLE_INDEX_SEEKING\)/);
assert.match(service,/DefaultMediaSourceFactory\(cloudCache\.dataSourceFactory, extractors\)/);
assert.match(cache,/spec\.length == C\.LENGTH_UNSET\.toLong\(\) && revision != null && CloudPlaybackPolicy\.validRevision\(revision\)/);
assert.match(cache,/remainingPlaybackBytes\(size, spec\.position\)\?\.let \{ builder\.setLength\(it\) \}/);
const seek=activity.slice(activity.indexOf("fun seek(position: Long)"),activity.indexOf("@JavascriptInterface",activity.indexOf("fun seek(position: Long)")+1));
assert.match(seek,/!player\.isCurrentMediaItemSeekable \|\| !player\.isCommandAvailable\(Player\.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM\)/);
assert.match(seek,/return@runOnUiThread[\s\S]*player\.seekTo\(target\)/);
console.log("Progressive media seek configuration, cloud byte bounds and unsupported seek guard passed.");
