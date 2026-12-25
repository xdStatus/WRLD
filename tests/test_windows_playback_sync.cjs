"use strict";
const fs=require("node:fs"),assert=require("node:assert/strict"),vm=require("node:vm");
const html=fs.readFileSync("web/index.html","utf8"),js=html.split("<script>")[1].split("</script>")[0];
new vm.Script(js);
const start=js.indexOf("var cloudContinuity=null"),end=js.indexOf("function resetPlayback()",start);
assert.ok(start>=0&&end>start);
const a="r2_"+"a".repeat(24),b="r2_"+"b".repeat(24);
const state={cloudSource:"local",settings:{luckEnabled:true,luckMultiplier:8},playOrder:[],playIndex:-1,currentId:null,rolling:null,repeatMode:"off"};
const account={profile:null,playbackScope:""};
const nodes=new Map(),el=id=>{if(!nodes.has(id))nodes.set(id,{textContent:"",value:"",dataset:{},addEventListener(){},showModal(){}});return nodes.get(id)};
const commands=[],storage=new Map(),localStorage={getItem:key=>storage.get(key),setItem:(key,value)=>storage.set(key,value)};
let remote={revision:1,device:"other",data:{items:[a,b],index:0,positionMs:25500,repeat:"all",playing:true,updatedAt:Date.now(),rolling:{remaining:[],postponed:[],recent:[]}}};
let failClaim=false,failStats=false,heartbeat,heartbeatMs;
const nativeUI=()=>({cloud_playback_sync:async(scope,payload,month)=>{commands.push({scope,payload,month});
 if(payload?.action==="session"){if(failClaim){failClaim=false;throw Error("offline")}remote={revision:remote.revision+1,device:payload.device,data:payload.data};return {session:remote}}
 if(payload?.action==="luck")return {luck:{data:{enabled:true,multiplier:8}}};
 if(payload?.action==="stats"){if(failStats)throw Error("stats offline");return {ok:true}};
 return {session:remote,serverTime:Date.now(),luck:{data:{enabled:true,multiplier:8}},report:{lifetimeMs:4000}};
}});
class RollingPool{constructor(ids,recent){this.remaining=ids;this.recent=new Set(recent);this.postponed=[]}}
const audio={paused:true,currentTime:0};let reset=0;
const api=new Function("state","account","$","nativeUI","localStorage","audio","playIntent","RollingPool","trackById","resetPlayback","refillRolling","renderRepeat","syncTrackUI","renderVirtualRows","renderQueue","displayProgress","renderSettings","formatDesktopListening","desktopListeningSeconds","window","setInterval","setTimeout","clearTimeout","crypto","updateProgress",
 js.slice(start,end)+"\nreturn {activateCloudContinuity,pulseCloudContinuity,markCloudAction,cloudPlaybackSnapshot,cloudListen,state:()=>cloudContinuity,pending:()=>pendingCloudResume};"
)(state,account,el,nativeUI,localStorage,audio,false,RollingPool,id=>[a,b].includes(id)?{id,duration:180}:null,()=>reset++,()=>{},()=>{},()=>{},()=>{},()=>{},()=>{},()=>{},String,0,{addEventListener(){}},(fn,ms)=>{heartbeat=fn;heartbeatMs=ms;return 0},()=>0,()=>{},require("node:crypto").webcrypto,()=>{});
(async()=>{
 assert.equal(heartbeatMs,10000);api.activateCloudContinuity();assert.equal(api.state(),null);await api.pulseCloudContinuity(true,true);assert.equal(commands.length,0);
 state.cloudSource="cloud";api.activateCloudContinuity();assert.equal(api.state(),null); // no verified Google account
 account.profile={email:"test@example.test"};account.playbackScope="verified-scope";
 api.activateCloudContinuity();await api.pulseCloudContinuity(true,true);
 assert.equal(reset,1);assert.equal(state.currentId,a);assert.equal(api.pending(),25.5);assert.equal(state.repeatMode,"all");
 assert.equal(commands.some(c=>c.payload?.action==="session"),false,"remote restore must not claim ownership");
 assert.ok(api.state().followUntil>Date.now(),"remote playing grants a bounded live-follow lease");
 remote={...remote,revision:2,data:{...remote.data,positionMs:31000,updatedAt:Date.now()}};
 api.state().last=0;heartbeat();await new Promise(r=>setImmediate(r));
 assert.equal(api.pending(),31);assert.equal(reset,1,"position changes must not rebuild the queue");
 remote={...remote,revision:3,data:{...remote.data,positionMs:32000,playing:false,updatedAt:Date.now()}};
 await api.pulseCloudContinuity(true,true);assert.equal(api.pending(),32);assert.equal(api.state().followUntil,0);
 const idle=commands.length;api.state().last=0;heartbeat();await new Promise(r=>setImmediate(r));
 assert.equal(commands.length,idle,"an open idle app must not poll");
 api.cloudListen(a,2);api.cloudListen("local-track",2);assert.equal(Object.values(api.state().stats)[0][a],2000);
 assert.equal(Object.values(api.state().stats)[0]["local-track"],undefined);
 api.markCloudAction();failClaim=true;await api.pulseCloudContinuity(true);
 assert.equal(api.state().claim,true,"a lost claim must survive for retry");
 assert.equal(el("playbackSyncStatus").dataset.state,"error");
 await api.pulseCloudContinuity(true);assert.equal(api.state().claim,false);
 assert.ok(api.state().lastSaved>0);assert.equal(el("playbackSyncStatus").dataset.state,"synced");
 assert.equal(commands.find(c=>c.payload?.action==="session").payload.claim,true);
 assert.equal(api.cloudPlaybackSnapshot().positionMs,32000);
 state.cloudSource="local";api.activateCloudContinuity();assert.equal(api.state(),null);assert.equal(state.settings.luckMultiplier,8);
 console.log("Windows: Google-only cloud continuity, paused restore, active-only live follow, retryable claim, idle silence and local isolation passed.");
})().catch(e=>{console.error(e);process.exit(1)});
