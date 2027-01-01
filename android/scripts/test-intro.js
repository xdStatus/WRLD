"use strict";
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const html=fs.readFileSync(path.resolve(__dirname,"../app/src/main/assets/index.html"),"utf8");
const [head,scriptEnd]=html.split("<script>");
assert.ok(scriptEnd);
const js=scriptEnd.split("</script>")[0];
assert.equal((html.match(/<script>/g)||[]).length,1);
assert.doesNotMatch(html,/wrldIntro|introParticleCanvas|replayWrldIntro|MAGICULE_COUNT|data-replay-intro|intro-final-reveal/);
assert.match(head,/\.brand\{[^}]*order:0;margin-right:auto/);
assert.doesNotMatch(head,/\.brand-text strong\{[^}]*opacity:0/);
for(const ch of "WRLD")assert.ok(head.includes('class="header-letter">'+ch));
assert.match(js,/startSky\(\)/);
assert.match(js,/view:"all"/);
assert.match(js,/receivePlayer:function\(data\)/);
assert.match(js,/receiveCloudConfig:function\(data\)/);

const activity=fs.readFileSync(path.resolve(__dirname,"../app/src/main/java/com/wrld/player/MainActivity.kt"),"utf8");
assert.match(activity,/@JavascriptInterface fun playNext\(id: String\)/);
const next=activity.slice(activity.indexOf("fun playNext("),activity.indexOf("fun playQueue("));
assert.match(next,/it.id == id && isAllowedSong\(it\)/);
assert.match(next,/currentMediaItemIndex \+ 1/);
assert.match(next,/player.addMediaItem\(next, mediaItem\(song\)\)/);
assert.match(next,/player.moveMediaItem\(existing, next\)/);
assert.doesNotMatch(next,/setMediaItems\(|clearMediaItems\(|seekTo\(/);
assert.match(activity,/song.uri.scheme == "content"/);
assert.match(activity,/song.uri.scheme == "https"/);
assert.match(js,/data-play-next="1"/);
assert.match(js,/call\("playNext",id\)/);
assert.match(js,/var accepted=!!\(!cancel&&app.cloud.source===drag.source&&songDragTarget\(x,y\)\)/);
assert.match(js,/settleSongBubble\(drag,accepted\)/);
assert.match(js,/if\(accepted\)\{\s*playNext\(drag.id\)/);
assert.match(head,/\.song-drag-bubble\{[^}]*border-radius:2px/);
assert.match(head,/\.song-drag-bubble::before\{top:0;left:0;border-top-width:1\.5px;border-left-width:1\.5px\}/);
assert.match(head,/\.song-drag-bubble::after\{bottom:0;right:0;border-bottom-width:1\.5px;border-right-width:1\.5px\}/);
assert.match(head,/\.song-bubble-text\{[^}]*text-align:center/);
assert.doesNotMatch(html,/song-bubble-art\b(?!ist)/);
assert.match(js,/requestAnimationFrame\(function\(next\)\{animateSongBubble\(drag,next\)\}/);
assert.match(js,/cancelAnimationFrame\(drag.bubbleFrame\)/);
assert.match(js,/if\(reduceMotion\)\{placeSongBubble\(drag\);updateSongDragTarget\(drag\);updateQueueMagnet\(drag,1\);return\}/);
assert.match(js,/if\(reduceMotion\|\|!ghost.animate\|\|document.hidden\)\{ghost.remove\(\);return\}/);
assert.match(js,/node.closest\("\.dock"\)/);
assert.match(js,/data-add=/,"Playlist menu still exists");
assert.doesNotMatch(js,/Drop on a playlist|playlist-card\[data-open\]/);
assert.match(js,/wrld-android-luck/);
assert.match(js,/indicator.hidden=!luck.enabled/);
const from=js.indexOf("function shuffleChance("),to=js.indexOf("function luckLabel(",from);
assert.ok(from>=0&&to>from);
const luck={enabled:true,multiplier:10};
const chance=new Function("luck",js.slice(from,to)+"\nreturn shuffleChance;")(luck);
assert.equal(chance(),0.25);
luck.multiplier=3;assert.equal(chance(),0.075);
luck.multiplier=1;assert.equal(chance(),0.025);
luck.enabled=false;assert.equal(chance(),-1);
assert.match(js,/call\("startPageShuffle",JSON.stringify\(ids\),shuffleChance\(\)\)/);
assert.match(js,/call\("updateShuffleLuck",shuffleChance\(\)\)/);
assert.doesNotMatch(js,/function shuffledIds\(/);
const service=fs.readFileSync(path.resolve(__dirname,"../app/src/main/java/com/wrld/player/PlaybackService.kt"),"utf8");
const rolling=fs.readFileSync(path.resolve(__dirname,"../app/src/main/java/com/wrld/player/RollingShuffle.kt"),"utf8");
const pool=fs.readFileSync(path.resolve(__dirname,"../app/src/main/java/com/wrld/player/RollingShufflePool.kt"),"utf8");
assert.match(activity,/@JavascriptInterface fun startPageShuffle\(ids: String, chance: Double\)/);
assert.match(activity,/songs.filter \{ isAllowedSong\(it\) \}/);
assert.match(activity,/PlaybackService.rollingShuffle\?\.cancel\(\)/);
assert.match(activity,/\.put\("rolling", rolling\?\.active == true\)/);
assert.match(service,/rollingShuffle = RollingShuffle\(player\)/);
assert.match(service,/EVENT_MEDIA_ITEM_TRANSITION/);
assert.match(service,/rollingShuffle\?\.reconcile\(\)/);
assert.match(rolling,/UPCOMING_LIMIT = 10/);
assert.match(rolling,/bag.take\(UPCOMING_LIMIT \+ 1\)/);
assert.match(rolling,/player.addMediaItems\(next\)/);
assert.match(rolling,/bag.postpone\(tail\)/);
assert.match(pool,/random.nextDouble\(\) < chance.coerceIn\(0.0, 0.25\)/);
assert.match(pool,/remaining.removeAt\(index\)/);
assert.match(head,/\.queue-favorite\{color:#4ade80/);
assert.match(js,/row.dataset.queueSongId=String\(item.id\|\|""\)/);
assert.match(js,/app.liked.has\(row.dataset.queueSongId\)/);
assert.match(js,/class="queue-favorite" role="img" aria-label="Favorite"/);
assert.match(js,/marker.hidden=!liked/);
assert.match(js,/renderNow\(\);syncQueueFavorites\(\)/);
// Exercise the actual bubble gesture with a small DOM/touch stand-in.
const dragFrom=js.indexOf("// Hold a song in All Songs;");
const dragTo=js.indexOf("function findTouch(",dragFrom);
assert.ok(dragFrom>=0&&dragTo>dragFrom);
function simulateBubble(reduced){
 const nodes=[],calls=[],frames=new Map(),timers=new Map();
 let sequence=0;
 function node(){
  const classes=new Set(),attrs=new Map();
  const n={style:{},children:[],isConnected:true,className:"",
   classList:{add(...names){names.forEach(name=>classes.add(name))},remove(...names){names.forEach(name=>classes.delete(name))},toggle(name,value){value?classes.add(name):classes.delete(name)},contains:name=>classes.has(name)},
   append(...items){this.children.push(...items)},appendChild(item){this.children.push(item);return item},
   setAttribute(k,v){attrs.set(k,String(v))},getAttribute:k=>attrs.get(k),remove(){this.isConnected=false},
   getBoundingClientRect(){return {left:12,top:100,width:380,height:60}},
   animate(keyframes,options){this.animation={keyframes,options};return {}}
  };
  nodes.push(n);return n;
 }
 const row=node(),dock=node(),body=node(),grip=node(),list=node(),player=node();
 const magnet=node(),surface=node(),curve=node(),glow=node(),peakStop=node(),gradient=node();
 dock.getBoundingClientRect=()=>({left:0,top:650,width:412,height:210});
 row.closest=selector=>selector==="button"?null:row;
 row.dataset={song:"a"};
 dock.closest=selector=>selector===".dock"?dock:null;
 const document={body,hidden:false,createElement:node,querySelector:()=>dock,elementFromPoint:(x,y)=>y>=650?dock:null};
 const app={view:"all",map:new Map([["a",{id:"a",title:"A song",artist:"Artist"}]]),cloud:{source:"device"},liked:new Set(["a"])};
 const el=id=>({"list":list,"openQueueButton":player,"queueGrip":grip,"queueMagnet":magnet,"queueMagnetSurface":surface,"queueMagnetCurve":curve,"queueMagnetGlow":glow,"queueMagnetPeak":peakStop,"queueMagnetStroke":gradient}[id]);
 const raf=fn=>{frames.set(++sequence,fn);return sequence};
 const cancel=id=>frames.delete(id);
 const later=fn=>{timers.set(++sequence,fn);return sequence};
 const clear=id=>timers.delete(id);
 const api=new Function("app","document","window","navigator","el","reduceMotion","requestAnimationFrame","cancelAnimationFrame","setTimeout","clearTimeout","playNext","isQueueOpen",
  js.slice(dragFrom,dragTo)+"\nreturn {beginSongDrag,moveSongDrag,endSongDrag,getDrag:()=>songDrag,getMagnet:()=>magnetPose,magneticStrength,magneticShape,magneticPeak};")(
  app,document,{innerWidth:412,innerHeight:860},{vibrate(){}},el,reduced,raf,cancel,later,clear,id=>calls.push(id),()=>false);
 api.beginSongDrag(row,130,190,1,"touch");
 const hold=[...timers.values()][0];hold();
 const drag=api.getDrag();
 assert.equal(drag.ghost.className,"song-drag-ghost");
 assert.equal(drag.bubble.className,"song-drag-bubble");
 assert.equal(drag.bubble.children.length,2);
 assert.equal(drag.bubble.children[0].className,"song-bubble-text");
 assert.equal(drag.bubble.children[0].children[0].className,"song-bubble-title");
 assert.equal(drag.bubble.children[0].children[1].className,"song-bubble-artist");
 assert.equal(drag.bubble.children[1].className,"song-bubble-liked");
 assert.equal(drag.bubble.children[1].textContent,"♥");
 let time=0;
 const step=()=>{
  time+=16.7;
  const current=[...frames.entries()];
  current.forEach(([id])=>frames.delete(id));
  current.forEach(([,fn])=>fn(time));
 };
 const event={cancelable:true,preventDefault(){}};
 const bounds=dock.getBoundingClientRect();
 assert.equal(api.magneticStrength(150,500,bounds,false),0);
 assert.ok(api.magneticStrength(150,630,bounds,false)>api.magneticStrength(150,590,bounds,false));
 assert.equal(api.magneticStrength(150,700,bounds,true),1);
 assert.equal(api.magneticShape(1,false,412,140).lift,28);
 assert.equal(api.magneticShape(1,true,412,140).lift,0);
 assert.equal(api.magneticPeak(0,bounds),18);
 assert.equal(api.magneticPeak(412,bounds),394);
 for(const w of [320,412,820]){
  for(const p of [w*.25,w*.5,w*.75]){
   const shape=api.magneticShape(1,false,w,p);
   assert.ok(shape.edge.startsWith("M0 44C"),"left end anchored");
   assert.ok(shape.edge.endsWith(w+" 44"),"right end anchored");
   assert.ok(shape.edge.includes(" "+p+" 16C"),"peak follows the tile");
   assert.equal(shape.width,w);
   assert.equal(shape.lift,28);
  }
 }
 assert.equal(drag.bubbleX,130);
 assert.equal(drag.bubbleY,140,"pickup immediately positions the tile above the finger");
 if(!reduced){
  assert.deepEqual(drag.bubble.animation.keyframes,[{opacity:.55},{opacity:1}],"pickup uses fade only");
  assert.equal(drag.bubble.animation.options.duration,120);
 }
 api.moveSongDrag(180,610,event);
 if(!reduced)step();
 assert.equal(drag.bubbleX,180,"tile tracks the finger in one animation frame");
 assert.equal(drag.bubbleY,560);
 assert.equal(drag.bubble.style.transform,undefined,"no elastic stretch, rotation, or overshoot");
 if(!reduced)for(let i=0;i<24&&frames.size;i++)step();
 assert.equal(drag.target,null,"Approaching the edge is not yet a valid drop");
 assert.ok(magnet.classList.contains("is-active"));
 const approach=api.getMagnet().strength;
 assert.ok(approach>0&&approach<1);
 api.moveSongDrag(120,470,event);
 if(!reduced)for(let i=0;i<36&&frames.size;i++)step();
 assert.equal(api.getMagnet().strength,0,"Retreating removes the attraction before release");
 assert.equal(magnet.classList.contains("is-active"),false);
 api.moveSongDrag(260,700,event);
 if(!reduced)for(let i=0;i<36&&frames.size;i++)step();
 assert.equal(drag.target,dock);
 assert.equal(api.getMagnet().strength,1);
 assert.equal(api.getMagnet().peak,260,"Glow peak follows the tile horizontally");
 assert.equal(api.getMagnet().width,412);
 assert.equal(magnet.getAttribute("viewBox"),"0 0 412 48");
 assert.equal(gradient.getAttribute("x2"),"412");
 assert.equal(Number(peakStop.getAttribute("offset")),260/412);
 assert.match(curve.getAttribute("d"),reduced?/260 44C/:/260 16C/);
 assert.ok(curve.getAttribute("d").endsWith("412 44"),"curve spans the entire dock");
 assert.equal(curve.getAttribute("d"),glow.getAttribute("d"),"glow spans the same full-width curve");
 assert.equal(api.endSongDrag(180,700,false),true);
 assert.deepEqual(calls,["a"]);
 if(reduced)assert.equal(drag.ghost.isConnected,false);
 else assert.equal(drag.ghost.animation.options.duration,260);
 if(!reduced)for(let i=0;i<30&&frames.size;i++)step();
 assert.equal(api.getMagnet().strength,0);
 assert.equal(magnet.classList.contains("is-active"),false);
 // Dropping outside the player does not add another song.
 api.beginSongDrag(row,130,190,2,"touch");
 const second=[...timers.values()].at(-1);second();
 api.moveSongDrag(180,620,event);
 if(!reduced)for(let i=0;i<24&&frames.size;i++)step();
 assert.ok(api.getMagnet().strength>0);
 api.endSongDrag(100,250,false);
 if(!reduced)for(let i=0;i<30&&frames.size;i++)step();
 assert.equal(api.getMagnet().strength,0);
 assert.deepEqual(calls,["a"]);
 // Cancelling even over the valid target cannot enqueue or leave visuals behind.
 api.beginSongDrag(row,130,190,3,"touch");
 const third=[...timers.values()].at(-1);third();
 api.moveSongDrag(180,700,event);
 if(!reduced)for(let i=0;i<36&&frames.size;i++)step();
 assert.equal(api.getMagnet().strength,1);
 api.endSongDrag(180,700,true);
 if(!reduced)for(let i=0;i<30&&frames.size;i++)step();
 assert.equal(api.getMagnet().strength,0);
 assert.equal(frames.size,0);
 assert.deepEqual(calls,["a"]);
}
simulateBubble(false);
simulateBubble(true);
console.log("Android direct startup, rolling shuffle, favorite markers, bubble drag, full-width wave, direct pickup, magnetic approach, retreat, drop and cancellation passed.");

