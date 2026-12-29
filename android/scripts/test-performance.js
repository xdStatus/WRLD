"use strict";
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const html=fs.readFileSync(path.resolve(__dirname,"../app/src/main/assets/index.html"),"utf8");
const js=html.split("<script>")[1].split("</script>")[0];
const activity=fs.readFileSync(path.resolve(__dirname,"../app/src/main/java/com/wrld/player/MainActivity.kt"),"utf8");
function section(from,to){
 const a=js.indexOf(from),b=js.indexOf(to,a);
 assert.ok(a>=0&&b>a,from);
 return js.slice(a,b);
}
// Test actual bounded window and static-art cache using a lightweight DOM stand-in.
function node(tag="div"){
 const classes=new Set(),attrs=new Map();
 const n={tag,children:[],dataset:{},style:{},parentNode:null,isConnected:true,
  classList:{toggle(k,v){v?classes.add(k):classes.delete(k)},contains:k=>classes.has(k)},
  setAttribute(k,v){attrs.set(k,String(v))},getAttribute:k=>attrs.get(k),
  remove(){if(this.parentNode){const list=this.parentNode.children;list.splice(list.indexOf(this),1)}this.parentNode=null;this.isConnected=false},
  insertBefore(child,next){
   if(child.parentNode)child.remove();
   const i=next===null?this.children.length:this.children.indexOf(next);
   assert.ok(i>=0);this.children.splice(i,0,child);child.parentNode=this;child.isConnected=true;
  },
  replaceChildren(...items){this.children.forEach(c=>{c.parentNode=null});this.children=[];items.forEach(c=>this.insertBefore(c,null))},
  querySelector(sel){return sel===".track-art"?this.art:sel==="[data-like]"?this.like:null}
 };
 Object.defineProperty(n,"nextSibling",{get(){if(!n.parentNode)return null;const siblings=n.parentNode.children;return siblings[siblings.indexOf(n)+1]||null}});
 Object.defineProperty(n,"innerHTML",{get(){return this._html||""},set(v){this._html=v;this.children=[];if(v.startsWith('<div class="track-art">')){this.art=node();this.like=node("button")}}});
 return n;
}
const count=1000,songs=Array.from({length:count},(_,i)=>({id:"s"+i,title:"Track "+i,artist:"Juice WRLD",album:"",duration:100000}));
const app={visible:songs,player:{id:"s500",playing:false},liked:new Set()};
const document={hidden:false,createElement:node,querySelector:()=>null};
const window={innerHeight:860};
const api=new Function("app","document","window","reduceMotion","esc","fmt","heart",
 section("function constellationArtwork(","window.addEventListener(\"scroll\"")+
 '\nvar songDrag=null;return {range:virtualRange,artworkImage,cache:artCache,appendTracks,mounted:mountedTracks,bind:w=>{trackWindow=w},sync:syncTrackState,foreground:v=>{foreground=v},drag:v=>{songDrag=v}};')
(app,document,window,false,String,String,"");
const container=node();let top=0,peak=0;
container.getBoundingClientRect=()=>({top});
api.bind(container);
function verify(offset){
 top=-offset*68;api.appendTracks();
 let [start,end]=api.range(count,top,window.innerHeight);
 assert.deepEqual(container.children.map(n=>n.dataset.song),songs.slice(start,end).map(s=>s.id));
 const extent=(parseInt(container.style.paddingTop)||0)+(parseInt(container.style.paddingBottom)||0)+container.children.length*68;
 assert.equal(extent,count*68,"virtual rows preserve entire scrollbar length");
 peak=Math.max(peak,container.children.length);
 assert.ok(container.children.length<=30,"no accumulation of off-screen rows");
 assert.ok(api.cache.size<=96,"artwork LRU remains bounded");
}
verify(0);const reused=api.mounted.get(5);verify(1);assert.equal(api.mounted.get(5),reused);
for(let i=0;i<count;i+=7)verify(i);
verify(count-13);verify(490);
const current=api.mounted.get(500);
assert.ok(current);const original=current.art.children[0];assert.equal(original.tag,"img");
app.liked.add("s500");api.sync(current);assert.equal(current.art.children[0],original,"liking keeps artwork mounted");
assert.equal(current.like.getAttribute("aria-pressed"),"true");
app.player.playing=true;api.sync(current);assert.match(current.art.innerHTML,/<svg/);assert.ok(current.art.classList.contains("constellation-playing"));
app.player.playing=false;api.sync(current);assert.equal(current.art.children[0].tag,"img");
const before=container.children.map(n=>n.dataset.song);
api.drag({started:true});top=0;api.appendTracks();assert.deepEqual(container.children.map(n=>n.dataset.song),before);
api.drag(null);api.foreground(false);api.appendTracks();assert.deepEqual(container.children.map(n=>n.dataset.song),before);
api.foreground(true);verify(0);
const image=api.artworkImage("repeat");
assert.equal(image,api.artworkImage("repeat"));
assert.match(decodeURIComponent(image),/^data:image\/svg\+xml,<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
// Search uses the full data set, not just the mounted viewport.
const library={songs:songs.slice().reverse(),map:new Map(songs.map(s=>[s.id,s])),liked:new Set(["s999","s1"]),view:"all",query:"",sort:"title",sortReversed:false,history:["s99","s2"]};
const tagFilters=new Set(),songTags={s999:{tags:["Hype","Fast"]},s1:{tags:["Chill"]}};
const sortApi=new Function("app","playlist","tagFilters","songTags",section("const sortCollator=","const reduceMotion=")+"\nreturn {songsForView,sorted:()=>sortedSongs};")(library,()=>({ids:["s9","s1"]}),tagFilters,songTags);
assert.equal(sortApi.songsForView().length,count);
const sorted=sortApi.sorted();library.query="Track 999";
assert.deepEqual(sortApi.songsForView().map(s=>s.id),["s999"]);assert.equal(sortApi.sorted(),sorted);
library.query="";library.view="liked";assert.deepEqual(sortApi.songsForView().map(s=>s.id),["s1","s999"]);
library.view="history";assert.deepEqual(sortApi.songsForView().map(s=>s.id),["s99","s2"]);
library.view="playlist";assert.deepEqual(sortApi.songsForView().map(s=>s.id),["s9","s1"]);
library.view="all";tagFilters.add("hype");assert.deepEqual(sortApi.songsForView().map(s=>s.id),["s999"]);tagFilters.add("fast");assert.deepEqual(sortApi.songsForView().map(s=>s.id),["s999"]);tagFilters.add("chill");assert.equal(sortApi.songsForView().length,0);tagFilters.clear();
// Actual player rendering should avoid re-creating artwork or transport icons on progress ticks.
const labels=new Map();
const el=id=>{if(!labels.has(id)){const x=node();x.textContent="";x.value="";x.style.setProperty=()=>{};labels.set(id,x)}return labels.get(id)};
el("playButton").setAttribute("aria-label","Play");
const playerApp={player:{id:"s1",playing:true,position:0,duration:100000,repeat:"off"},map:library.map,liked:new Set()};
let chromeRenders=0;
const render=new Function("app","el","fmt","updateConstellationPlayback",section("var seekDragging=false,","function showSheet")+"\nreturn renderNow;")
(playerApp,el,n=>String(Math.floor(n/1000)),()=>chromeRenders++);
render();assert.equal(chromeRenders,1);
for(let i=1;i<=50;i++){playerApp.player.position=i*600;render()}
assert.equal(chromeRenders,1);assert.equal(el("elapsed").textContent,"30");
playerApp.player.playing=false;render();assert.equal(chromeRenders,2);
assert.equal(el("playButton").getAttribute("aria-label"),"Play");
// The pause control stays available during a network rebuffer, even though
// actual audio/constellation playback is paused while bytes arrive.
playerApp.player.playRequested=true;playerApp.player.buffering=true;render();
assert.equal(el("playButton").getAttribute("aria-label"),"Pause");
assert.match(el("currentArtist").textContent,/Buffering/);
playerApp.player.playRequested=false;playerApp.player.buffering=false;render();
assert.equal(el("playButton").getAttribute("aria-label"),"Play");
// Verify lifecycle/worker guards and the existing release workflow integration.
assert.match(activity,/override fun onPause\(\)[\s\S]*?handler.removeCallbacks\(tick\)[\s\S]*?web.onPause\(\)/);
assert.match(activity,/override fun onResume\(\)[\s\S]*?web.onResume\(\)[\s\S]*?refreshPlayerTick\(\)/);
assert.match(activity,/if \(!uiActive \|\| !webReady \|\| phonePlayer\(\)\?\.isPlaying != true\) return/);
assert.match(activity,/if \(payload == lastPlayerPayload\) return/);
assert.match(activity,/val scanned = LibraryRepository.scan\(applicationContext\)\s+val payload = libraryPayload\(scanned\)\s+runOnUiThread/);
assert.match(js,/visibleRows.forEach/);
assert.match(js,/clearTimeout\(skyTimer\);cancelAnimationFrame\(skyFrame\)/);
assert.match(js,/drag.targetDirty/);
console.log("Android performance checks: 1,000-song bounded scrolling (peak "+peak+" rows), LRU artwork, full-library search, progress-only updates, and paused UI lifecycle passed.");
