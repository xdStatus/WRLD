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
assert.match(js,/songDragTarget\(x,y\)\)playNext\(drag.id\)/);
assert.match(js,/node.closest\("\.dock"\)/);
assert.match(js,/data-add=/,"Playlist menu still exists");
assert.doesNotMatch(js,/Drop on a playlist|playlist-card\[data-open\]/);
assert.match(js,/wrld-android-luck/);
assert.match(js,/luck.enabled\?luck.multiplier:1/);
assert.match(js,/indicator.hidden=!luck.enabled/);
const from=js.indexOf("function shuffledIds("),to=js.indexOf("function shuffleAll(",from);
assert.ok(from>=0&&to>from);
const shuffle=new Function(js.slice(from,to)+"\nreturn shuffledIds;")();
const songs=Array.from({length:100},(_,i)=>({id:String(i)}));
const likes=new Set(songs.slice(0,10).map(s=>s.id));
let seed=42;
const random=()=>((seed=(Math.imul(seed,1664525)+1013904223)>>>0)/4294967296);
function firstRate(multiplier){
 let firstLiked=0;
 for(let i=0;i<5000;i++){
  const result=shuffle(songs,likes,multiplier,random);
  assert.equal(result.length,songs.length);
  assert.equal(new Set(result).size,songs.length);
  if(likes.has(result[0]))firstLiked++;
 }
 return firstLiked/5000;
}
const plain=firstRate(1),weighted=firstRate(3),high=firstRate(10);
assert.ok(plain>.07&&plain<.13, String(plain));
assert.ok(weighted>.21&&weighted<.29, String(weighted));
assert.ok(high>.48&&high<.57, String(high));
for(const liked of [new Set(),new Set(songs.map(s=>s.id))]){
 const result=shuffle(songs,liked,10,random);
 assert.equal(new Set(result).size,songs.length);
}
assert.deepEqual(shuffle([],likes,10,random),[]);
assert.equal(shuffle([{id:"a"},{id:"a"}],new Set(),1,random).length,1);
console.log("Android direct startup, queue integration and weighted shuffle passed:", {plain,weighted,high});
