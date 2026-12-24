"use strict";
// UI source parity must not depend on downloading or accessing real music.
const assert=require("node:assert/strict");
const fs=require("node:fs"),path=require("node:path");
const html=fs.readFileSync(path.resolve(__dirname,"../app/src/main/assets/index.html"),"utf8");
const markup=html.split("<script>")[0],js=html.split("<script>")[1].split("</script>")[0];
const activity=fs.readFileSync(path.resolve(__dirname,"../app/src/main/java/com/wrld/player/MainActivity.kt"),"utf8");
const section=(a,b)=>{const start=js.indexOf(a),end=js.indexOf(b,start);assert(start>=0&&end>start);return js.slice(start,end)};
const present=new Function(section("function libraryPresentation(","function refreshLibraryPresentation(")+"\nreturn libraryPresentation")();
const app={cloud:{source:"device",configured:true,status:"Connected · 3 songs"},songs:[{id:"test",title:"Sample song",artist:"Sample artist",duration:145000}],query:"",view:"all",permission:false,libraryLoading:false};
const local=present(app);
app.cloud.source="cloud";const cloud=present(app);
assert.equal(local.emptyTitle,cloud.emptyTitle);
assert.match(local.heading,/local audio files/);assert.match(cloud.heading,/WRLD Cloud/);
assert.match(cloud.queueFooter,/streams from WRLD Cloud/);assert.doesNotMatch(cloud.queueFooter,/stays on your device/);
assert.match(cloud.rescan,/WRLD Cloud/);
app.view="liked";assert.equal(present(app).emptyTitle,"No liked songs yet");app.cloud.source="device";assert.equal(present(app).emptyTitle,"No liked songs yet");
app.cloud.source="cloud";app.view="all";app.query="missing";assert.equal(present(app).emptyTitle,"No matching songs");
app.query="";app.songs=[];app.libraryLoading=true;app.cloud.status="Connecting to WRLD Cloud…";
assert.equal(present(app).emptyTitle,"Loading your library");
app.cloud.status="Connection failed: offline";app.libraryLoading=false;app.permission=true;
assert.equal(present(app).emptyTitle,"Cloud library unavailable");assert.doesNotMatch(present(app).emptyCopy,/music access|phone|permission/i);
app.cloud.configured=false;assert.equal(present(app).emptyTitle,"Connect WRLD Cloud");
app.cloud.source="device";assert.match(present(app).emptyCopy,/Allow music access/);
// The same actual track builder must render equivalent metadata identically.
const createTrack=new Function("document","esc","fmt","heart","syncTrackState",section("function makeTrack(s){","function appendTracks(")+"\nreturn makeTrack;")({createElement:()=>({dataset:{},innerHTML:""})},String,()=>"2:25","heart",()=>{});
const song={id:"demo",title:"Sample",artist:"Artist",duration:145000};
app.cloud.source="device";const localRow=createTrack(song);app.cloud.source="cloud";const cloudRow=createTrack(song);
assert.equal(localRow.innerHTML,cloudRow.innerHTML);assert.equal(localRow.className,cloudRow.className);
["sortTrigger","sortPopover","shuffleAllBtn","luckIndicator","queueMagnet","queueDrawer","queueGrip","settingsGear","scrollNavigation"].forEach(id=>{
 assert.equal((markup.match(new RegExp('id="'+id+'"',"g"))||[]).length,1,"One shared UI control: "+id);
});
assert.match(js,/receiveLibrary:function\(data,source,loading\)\{\s*if\(source&&source!==app.cloud.source\)return/);
assert.match(js,/permissionDenied:function\(\)\{if\(app.cloud.source!=="device"\)return/);
assert.match(activity,/sendCloudConfig\(\)\s*sendSongs\(emptyList\(\), loading = true\)/);
assert.match(activity,/JSONObject.quote\(musicSource\) \+ "," \+ loading/);
assert.match(activity,/if \(musicSource == "device"\) sendSongs\(scanned, payload\)/);
assert.match(activity,/if \(musicSource != "cloud" \|\| cloudAddress != requestedAddress \|\|\s*version != cloudRequestVersion\) return@runOnUiThread/);
console.log("Local/cloud UI parity: shared controls and rows, source-aware loading and empty states, protected source switching.");
