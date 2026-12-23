"use strict";
// Pure sorting checks for the Android WebView bundle; no emulator or dependencies needed.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const html = fs.readFileSync(path.resolve(__dirname, "../app/src/main/assets/index.html"), "utf8");
const markup = html.split("<script>")[0];
const js = html.split("<script>")[1].split("</script>")[0];
assert.equal((markup.match(/id="sortTrigger"/g) || []).length, 1, "One custom sort trigger");
assert.equal((markup.match(/id="sortPopover"/g) || []).length, 1, "One floating panel, outside the animated stage");
assert.match(markup, /id="sortTrigger"[^>]*aria-haspopup="dialog"[^>]*aria-expanded="false"/);
assert.match(markup, /id="sortPopover"[^>]*role="dialog"[^>]*aria-hidden="true" inert/);
assert.doesNotMatch(markup, /<select id="sort"|id="sortReverse"/);
assert.deepEqual([...markup.matchAll(/data-sort="([^"]+)"/g)].map(m=>m[1]),["title","duration","added","artist"]);
assert.deepEqual([...markup.matchAll(/data-sort-direction="([^"]+)"/g)].map(m=>m[1]),["forward","backward"]);
assert.match(markup,/\.sort-popover\.open\{[^}]*visibility:visible[^}]*pointer-events:auto/);
assert.match(markup,/prefers-reduced-motion:reduce\)\{\.sort-trigger,[^}]*transition:none/);
assert.match(js,/if\(e.key==="Escape"&&closeSortPopover\(true\)\)/);
assert.match(js,/window.addEventListener\("scroll",function\(\)\{if\(sortOpen\)closeSortPopover\(false\)/);
assert.match(js,/document.addEventListener\("pointerdown",function\(e\)\{\s*if\(sortOpen&&!el\("sortPopover"\).contains\(e.target\)/);
assert.doesNotMatch(markup, /alphabetRail|alphabet-letter|jumpToLetter/, "No desktop A-Z navigation");
assert.match(js, /wrld-android-sort-reversed/);
assert.match(js, /saveSortDirection\(\);render\(\)/);
assert.match(js, /function songsForView\(\)/);
assert.match(js, /Preserve chronological history and hand-curated playlist order/);

// Evaluate the actual comparator extracted from the shipped WebView source.
const start = js.indexOf("function compare(a,b){");
const end = js.indexOf("const reduceMotion=", start);
assert.ok(start >= 0 && end > start, "Android comparator must exist");
const state = {sort: "title", sortReversed: false};
const comparator = new Function("app", js.slice(js.indexOf("const sortCollator="), js.indexOf("var sortedLibrary=")) + js.slice(start, end) + "\nreturn compare;")(state);
const songs = [
 {title: "Track 10",artist:"Zebra",duration:0,modified:10},
 {title: "Track 2",artist:"Alpha",duration:180000,modified:30},
 {title: "Track 1",artist:"Alpha",duration:240000,modified:20}
];
const titles = () => [...songs].sort(comparator).map(x => x.title);
assert.deepEqual(titles(), ["Track 1", "Track 2", "Track 10"], "Natural title A-Z");
state.sortReversed = true;
assert.deepEqual(titles(), ["Track 10", "Track 2", "Track 1"], "Natural title Z-A");
state.sort = "duration";state.sortReversed = false;
assert.deepEqual(titles(), ["Track 2", "Track 1", "Track 10"], "Shortest first, unknown last");
state.sortReversed = true;
assert.deepEqual(titles(), ["Track 1", "Track 2", "Track 10"], "Longest first, unknown still last");
state.sort = "added";state.sortReversed = false;
assert.deepEqual(titles(), ["Track 2", "Track 1", "Track 10"], "Newest first");
state.sortReversed = true;
assert.deepEqual(titles(), ["Track 10", "Track 1", "Track 2"], "Oldest first");
state.sort = "artist";state.sortReversed = false;
assert.deepEqual(titles(), ["Track 1", "Track 2", "Track 10"], "Artist A-Z with title tie");
state.sortReversed = true;
assert.deepEqual(titles(), ["Track 10", "Track 1", "Track 2"], "Artist Z-A with title tie");
const mockApp={sort:"title",sortReversed:false,view:"all"};
function element(dataset={}){
 const attributes={},classes=new Set();
 return {dataset,attributes,style:{},textContent:"",inert:true,classes,
  classList:{toggle(n,v){v?classes.add(n):classes.delete(n)},add(n){classes.add(n)},remove(n){classes.delete(n)}},
  setAttribute(k,v){attributes[k]=v},contains(){return false},matches(){return false},focus(){},blur(){},
  getBoundingClientRect(){return {top:265,bottom:309,right:393,width:110}},
  scrollHeight:244};
}
const nodes=Object.fromEntries(["sortTrigger","sortLabel","sortPopover","sortForward","sortBackward","sortForwardLabel","sortBackwardLabel"].map(k=>[k,element()]));
const buttons=["title","duration","added","artist"].map(sort=>element({sort}));
nodes.sortPopover.querySelectorAll=()=>buttons;
const mockWindow={innerWidth:412,innerHeight:800};
const mockDocument={querySelector:()=>({getBoundingClientRect:()=>({top:650})}),activeElement:element()};
const saved={},nativeCalls=[];let renders=0;
const api=new Function("app","el","document","window","localStorage","render","call",
 js.slice(js.indexOf("const SORT_LABELS="),js.indexOf("const sortCollator="))+
 "\nreturn {sortPopoverPlacement,openSortPopover,closeSortPopover,chooseSort,chooseSortOrder};"
)(mockApp,k=>nodes[k],mockDocument,mockWindow,{setItem:(k,v)=>saved[k]=v},()=>renders++,(...args)=>nativeCalls.push(args));
const below=api.sortPopoverPlacement({top:200,bottom:244,right:393},412,700,250);
assert.deepEqual(below,{left:157,top:251,width:236,height:250,above:false});
const above=api.sortPopoverPlacement({top:480,bottom:524,right:307},320,612,250);
assert.equal(above.above,true);assert.equal(above.top,223);assert.equal(above.left,71);
const small=api.sortPopoverPlacement({top:130,bottom:174,right:130},220,250,250);
assert.equal(small.width,196);assert.equal(small.left,12);assert.equal(small.height,115);
api.openSortPopover();assert.equal(nodes.sortPopover.inert,false);assert.equal(nodes.sortTrigger.attributes["aria-expanded"],"true");
assert.equal(nodes.sortPopover.style.top,"316px");assert.equal(nodes.sortPopover.style.left,"157px");
api.chooseSort("duration");assert.equal(mockApp.sort,"duration");assert.equal(nodes.sortLabel.textContent,"Length");assert.equal(nodes.sortForwardLabel.textContent,"Shortest first");assert.equal(nodes.sortBackwardLabel.textContent,"Longest first");assert.equal(buttons[1].attributes["aria-pressed"],"true");
api.chooseSortOrder(true);assert.equal(mockApp.sortReversed,true);assert.equal(nodes.sortBackward.attributes["aria-pressed"],"true");assert.equal(saved["wrld-android-sort"],"duration");assert.equal(saved["wrld-android-sort-reversed"],"true");
api.chooseSortOrder(true);api.chooseSort("duration");api.chooseSort("invalid");assert.equal(renders,2,"Do not rerender for the same selection");
api.chooseSort("added");assert.equal(mockApp.sortReversed,false);assert.equal(nodes.sortForwardLabel.textContent,"Newest first");assert.equal(nodes.sortBackwardLabel.textContent,"Oldest first");
assert.equal(nodes.sortTrigger.attributes["aria-expanded"],"true","Keep options open to choose direction");
assert.equal(api.closeSortPopover(false),true);assert.equal(nodes.sortPopover.inert,true);assert.equal(nodes.sortTrigger.attributes["aria-expanded"],"false");
assert.deepEqual(nativeCalls,[["setSortMenuVisible",true],["setSortMenuVisible",false]]);
const activity=fs.readFileSync(path.resolve(__dirname,"../app/src/main/java/com/wrld/player/MainActivity.kt"),"utf8");
assert.match(activity,/registerOnBackInvokedCallback\(\s*android\.window\.OnBackInvokedDispatcher\.PRIORITY_OVERLAY/);
assert.match(activity,/override fun onBackPressed\(\)[\s\S]*?if \(sortMenuVisible\)[\s\S]*?dismissSortMenu/);
mockApp.view="history";api.openSortPopover();assert.equal(nodes.sortPopover.inert,true,"History keeps chronological order");
console.log("Android floating sort menu passed: placement, selection, direction, persistence, dismissal, accessible state, and comparator.");

