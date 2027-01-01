"use strict";
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const html=fs.readFileSync(path.resolve(__dirname,"../app/src/main/assets/index.html"),"utf8");
const [head,tail]=html.split("<script>");
const js=tail.split("</script>")[0];
const from=js.indexOf("const NAV_REVEAL_DISTANCE="),to=js.indexOf("var quickNav=",from);
assert.ok(from>=0&&to>from);
const step=new Function(js.slice(from,to)+"\nreturn scrollNavState")();
let state={y:0,travel:0,visible:false};
const advance=y=>{state=step(state,y,19);return state.visible};
assert.equal(advance(25000),false,"Scrolling down hides navigation");
assert.equal(advance(24998),false,"Tiny scroll jitter does not open it");
assert.equal(advance(24994),true,"Upward movement reveals navigation deep in library");
assert.equal(advance(24993),true);
assert.equal(advance(24995),true,"Tiny opposite movement keeps it visible");
assert.equal(advance(25000),false,"Downward movement hides it");
assert.equal(advance(24997),false);
assert.equal(advance(24994),true,"Small consecutive upward movement reveals it");
assert.equal(advance(500),true,"Bar stays visible while scrolling up");
assert.equal(advance(50),true,"Settings stays accessible until original header is back");
assert.equal(advance(19),false,"Original header takes over at top");
assert.equal(advance(-5),false,"Overscroll never reveals a duplicate at top");
assert.equal(advance(60),false,"Small downward scroll from top does not reveal");
assert.equal(advance(53),true,"Even a short upward scroll reveals Settings");
assert.match(head,/\.scroll-navigation\{position:fixed;[^}]*transform:translate3d\(-50%,-110%,0\)/);
assert.match(head,/\.scroll-navigation\.is-visible\{transform:translate3d\(-50%,0,0\);visibility:visible;pointer-events:auto/);
assert.match(head,/id="scrollNavigation" class="scroll-navigation" aria-hidden="true" inert/);
assert.match(js,/quickNav.inert=!value/);
assert.match(js,/root.querySelectorAll\("\[id\]"\).forEach\(function\(node\)\{node.removeAttribute\("id"\)\}\)/);
assert.match(js,/quickGear.addEventListener\("click",function\(\)\{setView\("settings","",true\)\}\)/);
assert.match(js,/tab.addEventListener\("click",function\(\)\{setView\(tab.dataset.view,"",true\)\}\)/);
assert.match(js,/if\(fromQuickNav\)\{scrollNavigationToTop\(\);render\(\);refreshTabData\(name\);return\}/);
assert.match(js,/window.scrollTo\(\{top:0,left:0,behavior:"instant"\}\)/);
assert.match(js,/lastInteraction=performance.now\(\);\s*updateScrollNavigation\(\);\s*scheduleTracks\(\)/);
// Exercise the actual quick-bar initialization and interaction against a
// minimal DOM stand-in, in addition to the pure scrolling state checks.
function fakeNode(id=""){
 const classes=new Set(),attributes=new Map(),events=new Map();
 return {id,inert:true,textContent:"",dataset:{},children:[],
  classList:{
   contains:k=>classes.has(k),
   toggle(k,v){v?classes.add(k):classes.delete(k)},
   remove:k=>classes.delete(k)
  },
  setAttribute(k,v){attributes.set(k,String(v))},
  getAttribute:k=>attributes.get(k),
  removeAttribute(k){if(k==="id")this.id="";attributes.delete(k)},
  addEventListener(k,fn){events.set(k,fn)},
  click(){events.get("click")?.()},
  append(...nodes){this.children.push(...nodes)}
 };
}
const fakeWindow={scrollY:0,addEventListener(){},scrollTo(options){this.scrollY=options.top}};
const floating=fakeNode("scrollNavigation"),gear=fakeNode("settingsGear"),likes=fakeNode("likedCount"),indicator=fakeNode("tabIndicator");
const tabButtons=["all","liked","playlists","history"].map(view=>Object.assign(fakeNode(),{dataset:{view}}));
const tv=fakeNode("tvConnectBtn"); const headerCopy=Object.assign(fakeNode(),{querySelector:selector=>selector==="#tvConnectBtn"?tv:gear,querySelectorAll:()=>[gear,tv]});
const tabsCopy=Object.assign(fakeNode(),{querySelector:()=>likes,querySelectorAll:selector=>selector==="[id]"?[likes,indicator]:tabButtons});
const originalHeader={cloneNode:()=>headerCopy,getBoundingClientRect:()=>({top:19-fakeWindow.scrollY})};
const originalTabs={cloneNode:()=>tabsCopy};
const fakeDocument={querySelector:selector=>selector===".shell .header"?originalHeader:originalTabs};
const fakeApp={view:"all",liked:new Set(["x"])},actions=[];
let scheduled=0;
const integrationEnd=js.indexOf("function moveTabIndicator(",from);
const ui=new Function("window","document","el","app","setView","moveTabIndicator","scheduleTracks","openTvPicker",
 js.slice(from,integrationEnd)+"\nreturn {initScrollNavigation,updateScrollNavigation,syncScrollNavigation,scrollNavigationToTop};")
(fakeWindow,fakeDocument,()=>floating,fakeApp,(...args)=>actions.push(args),()=>{},()=>scheduled++,()=>actions.push(["tv"]));
ui.initScrollNavigation();
assert.equal(gear.id,"");assert.equal(likes.id,"");assert.equal(indicator.id,"");
assert.ok(floating.inert);assert.equal(likes.textContent," 1");
fakeWindow.scrollY=50000;ui.updateScrollNavigation();assert.ok(floating.inert);
fakeWindow.scrollY=49990;ui.updateScrollNavigation();assert.equal(floating.inert,false);
assert.equal(floating.getAttribute("aria-hidden"),"false");assert.ok(gear.classList.contains("is-on-screen"));
gear.click();tabButtons[1].click();tv.click();assert.deepEqual(actions,[["settings","",true],["liked","",true],["tv"]]);
fakeApp.view="liked";fakeApp.liked.add("y");ui.syncScrollNavigation();
assert.equal(likes.textContent," 2");assert.ok(tabButtons[1].classList.contains("active"));
assert.equal(tabButtons[0].classList.contains("active"),false);
ui.scrollNavigationToTop();assert.equal(fakeWindow.scrollY,0);assert.ok(floating.inert);assert.equal(scheduled,1);
// The entire dock must not receive a box, outline, pulse, or different
// background when dragging. Feedback belongs to the grip and full-width magnetic wave.
assert.doesNotMatch(head,/\.dock\.(?:queue-drop-ready|drag-target|queue-bubble-landed)\s*\{/);
assert.doesNotMatch(head,/\.dock\.queue-expanded:not\(\.drag-target\)/);
assert.match(head,/\.dock\.drag-target \.queue-grip-bar\{[^}]*box-shadow:0 0 5px/);
assert.match(head,/\.dock\.queue-bubble-landed \.queue-grip-bar\{animation:queueGripLand/);
assert.doesNotMatch(head,/@keyframes queueBubbleLand/);
assert.match(head,/\.queue-magnetic-edge\{position:absolute;[^}]*pointer-events:none/);
assert.match(head,/id="queueMagnet" class="queue-magnetic-edge"/);
assert.match(js,/MAGNET_REACH=128,MAGNET_LIFT=28/);
assert.match(head,/\.queue-magnetic-edge\{position:absolute;[^}]*width:100%;height:48px/);
assert.match(head,/id="queueMagnetStroke" gradientUnits="userSpaceOnUse"/);
assert.match(js,/bubble.animate\(\[\{opacity:\.55\},\{opacity:1\}\]/);
assert.doesNotMatch(js,/drag\.vx=|drag\.vy=|scale:1\.07|drag\.bubble\.style\.transform="rotate/);
assert.match(js,/settleSongBubble\(drag,accepted\);\s*settleQueueMagnet\(\)/);
assert.match(js,/dock.classList.remove\("queue-drop-ready","drag-target"\)/);
console.log("Android navigation checks passed: upward/downward reveal, near-top handoff, quick tab/settings actions, virtual list scheduling and subtle queue-grip feedback.");
