"use strict";
const fs=require("node:fs"),path=require("node:path"),assert=require("node:assert/strict");
const html=fs.readFileSync(path.resolve(__dirname,"../app/src/main/assets/index.html"),"utf8"),js=html.split("<script>")[1].split("</script>")[0];
new Function(js);
assert.doesNotMatch(html,/<select[^>]+(?:statsMonth|stats-month)/);
assert.match(html,/\.stats-month-grid\{[^}]*repeat\(4,minmax\(0,1fr\)\)/);
assert.match(html,/\.stats-period-toggle\[aria-expanded="true"\]/);
const from=js.indexOf("var statsPeriod={"),to=js.indexOf("function openTrackMenu",from);
assert.ok(from>=0&&to>from);
const calls=[],events={},nodes={};
const el=id=>nodes[id]||(nodes[id]={
 innerHTML:"",classList:{contains:n=>n==="open"},addEventListener:(name,cb)=>events[id+":"+name]=cb,
 querySelector:()=>({focus(){},disabled:false}),contains:()=>true
});
const esc=value=>String(value??"").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll('"',"&quot;");
const api=new Function("el","call","esc","fmtListening","showSheet",js.slice(from,to)+
 "\nreturn {openListeningStats,renderListeningStats,handleStatsPeriodAction,requestStatsMonth,statsPeriodMarkup,statsPeriodOptions,state:()=>statsPeriod};"
)(el,(...args)=>calls.push(args),esc,n=>String(n),()=>{});
const months=["2026-12","2026-11","2026-10","2026-09","2026-08","2026-07","2026-06","2026-05","2026-04","2026-03","2026-02","2026-01","2025-12"].slice(0,12);
function report(month,available=months){return {month,months:available,listeningMs:7200000,trackCount:5,top:[{title:"Test song",artist:"Example",ms:90000}]}}
api.openListeningStats();assert.deepEqual(calls.shift(),["requestListeningStats",""]);
api.renderListeningStats(report("2026-12"));
let markup=api.statsPeriodMarkup();
assert.match(markup,/December 2026/);
assert.match(markup,/data-stats-period-action="next"[^>]*disabled/);
assert.match(markup,/id="statsPeriodPicker" hidden/);
assert.match(el("listeningStats").innerHTML,/Test song/);
api.handleStatsPeriodAction("toggle");
assert.equal(api.state().expanded,true);
assert.match(api.statsPeriodMarkup(),/aria-expanded="true"/);
assert.equal((api.statsPeriodMarkup().match(/data-stats-month=/g)||[]).length,12);
assert.match(api.statsPeriodMarkup(),/data-stats-month="2026-12"[^>]*aria-pressed="true"/);
api.handleStatsPeriodAction("previous");
assert.deepEqual(calls.pop(),["requestListeningStats","2026-11"]);
assert.equal(api.state().pending,"2026-11");
api.handleStatsPeriodAction("previous");
assert.equal(calls.length,0); // no overlapping native requests
api.renderListeningStats(report("2026-11"));
assert.equal(api.state().month,"2026-11");
assert.equal(api.state().pending,"");
api.handleStatsPeriodAction("next");
assert.deepEqual(calls.pop(),["requestListeningStats","2026-12"]);
api.renderListeningStats(report("2026-12"));
const crossing=["2026-02","2026-01","2025-12","2025-11","2025-10","2025-09","2025-08","2025-07","2025-06","2025-05","2025-04","2025-03"];
api.renderListeningStats(report("2026-02",crossing));
api.handleStatsPeriodAction("toggle");
assert.match(api.statsPeriodMarkup(),/data-stats-month="2026-03"[^>]*disabled/);
api.handleStatsPeriodAction("previous-year");
assert.equal(api.state().year,2025);
assert.match(api.statsPeriodMarkup(),/data-stats-month="2025-01"[^>]*disabled/);
assert.match(api.statsPeriodMarkup(),/data-stats-month="2025-12"[^>]*aria-pressed="false"/);
api.requestStatsMonth("2025-01");assert.equal(calls.length,0);
api.requestStatsMonth("2025-12");
assert.deepEqual(calls.pop(),["requestListeningStats","2025-12"]);
api.renderListeningStats(report("2025-12",crossing));
assert.equal(api.state().month,"2025-12");assert.equal(api.state().expanded,false);
api.handleStatsPeriodAction("toggle");
assert.equal(api.state().year,2025);
api.handleStatsPeriodAction("next-year");
assert.equal(api.state().year,2026);
events["sheetBody:keydown"]({key:"Escape",preventDefault(){},stopPropagation(){}});
assert.equal(api.state().expanded,false);
api.requestStatsMonth("2025-12");assert.equal(calls.length,0);
api.renderListeningStats({});
assert.match(el("listeningStats").innerHTML,/Connect your music source/);
console.log("WRLD statistics period selector: month navigation, calendar grid, year boundaries, disabled dates, requests and collapse passed.");
