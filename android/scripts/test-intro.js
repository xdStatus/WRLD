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
assert.match(js,/if\(reduceMotion\)\{placeSongBubble\(drag\);return\}/);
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
assert.match(js,/call\("startShuffle",shuffleChance\(\)\)/);
assert.match(js,/call\("updateShuffleLuck",shuffleChance\(\)\)/);
assert.doesNotMatch(js,/function shuffledIds\(/);
const service=fs.readFileSync(path.resolve(__dirname,"../app/src/main/java/com/wrld/player/PlaybackService.kt"),"utf8");
const rolling=fs.readFileSync(path.resolve(__dirname,"../app/src/main/java/com/wrld/player/RollingShuffle.kt"),"utf8");
const pool=fs.readFileSync(path.resolve(__dirname,"../app/src/main/java/com/wrld/player/RollingShufflePool.kt"),"utf8");
assert.match(activity,/@JavascriptInterface fun startShuffle\(chance: Double\)/);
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
  const classes=new Set();
  const n={style:{},children:[],isConnected:true,className:"",
   classList:{add(...names){names.forEach(name=>classes.add(name))},remove(...names){names.forEach(name=>classes.delete(name))},toggle(name,value){value?classes.add(name):classes.delete(name)}},
   append(...items){this.children.push(...items)},appendChild(item){this.children.push(item);return item},
   setAttribute(){},remove(){this.isConnected=false},
   getBoundingClientRect(){return {left:12,top:100,width:380,height:60}},
   animate(keyframes,options){this.animation={keyframes,options};return {}}
  };
  nodes.push(n);return n;
 }
 const row=node(),dock=node(),body=node(),grip=node(),list=node(),player=node();
 row.closest=selector=>selector==="button"?null:row;
 row.dataset={song:"a"};
 dock.closest=selector=>selector===".dock"?dock:null;
 const document={body,hidden:false,createElement:node,querySelector:()=>dock,elementFromPoint:(x,y)=>y>=650?dock:null};
 const app={view:"all",map:new Map([["a",{id:"a",title:"A song",artist:"Artist"}]]),cloud:{source:"device"},liked:new Set(["a"])};
 const el=id=>({"list":list,"openQueueButton":player,"queueGrip":grip}[id]);
 const raf=fn=>{frames.set(++sequence,fn);return sequence};
 const cancel=id=>frames.delete(id);
 const later=fn=>{timers.set(++sequence,fn);return sequence};
 const clear=id=>timers.delete(id);
 const api=new Function("app","document","window","navigator","el","reduceMotion","requestAnimationFrame","cancelAnimationFrame","setTimeout","clearTimeout","playNext","isQueueOpen",
  js.slice(dragFrom,dragTo)+"\nreturn {beginSongDrag,moveSongDrag,endSongDrag,getDrag:()=>songDrag};")(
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
 api.moveSongDrag(180,700,{cancelable:true,preventDefault(){}});
 if(!reduced){const work=[...frames.entries()][0];frames.delete(work[0]);work[1](16.7)}
 assert.equal(drag.target,dock);
 assert.equal(api.endSongDrag(180,700,false),true);
 assert.deepEqual(calls,["a"]);
 if(reduced)assert.equal(drag.ghost.isConnected,false);
 else assert.equal(drag.ghost.animation.options.duration,260);
 // Dropping outside the player does not add another song.
 api.beginSongDrag(row,130,190,2,"touch");
 const second=[...timers.values()].at(-1);second();
 api.endSongDrag(100,250,false);
 assert.deepEqual(calls,["a"]);
}
simulateBubble(false);
simulateBubble(true);
console.log("Android direct startup, rolling shuffle, favorite markers and bubble drag passed.");

