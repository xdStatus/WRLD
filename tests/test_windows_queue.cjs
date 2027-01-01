const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const html=fs.readFileSync('web/index.html','utf8'),js=html.split('<script>')[1].split('</script>')[0];
new vm.Script(js);
const code=js.slice(js.indexOf('class RollingPool{'),js.indexOf('function heartSVG()'));
const ids=Array.from({length:900},(_,i)=>'song'+i),liked=new Set(ids.slice(0,13));
const state={rolling:null,playOrder:[],playIndex:-1,currentId:null,history:[],liked,tracks:ids.map(id=>({id})),settings:{luckEnabled:true,luckMultiplier:10},cloudSource:'local',view:'all',filtered:ids.map(id=>({id})),playlists:[]};
const noop=()=>{},dock={classList:{add:noop,remove:noop}};
const saved=new Map();let repeatRendered=0,claims=0;
const run=new Function('state','trackById','renderQueue','toast','$','setTimeout','playTrack','nativeUI','account','renderRepeat','localStorage','markCloudAction','tagFilters','matchesSongTags',code+';return {RollingPool,refillRolling,playNext,shuffleAll};');
const tagFilters=new Set();
const q=run(state,id=>ids.includes(id),noop,noop,()=>dock,noop,(id,preserve,index)=>{state.playIndex=index??0;state.currentId=id;q.refillRolling()},()=>null,{},()=>repeatRendered++,{setItem:(k,v)=>saved.set(k,v)},()=>claims++,tagFilters,id=>Number(id.slice(4))<5);
let seed=97431;const random=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed/4294967296};
let favorite=0;for(let i=0;i<10000;i++){const p=new q.RollingPool(ids);if(liked.has(p.take(liked,.25,random)))favorite++}
assert.ok(favorite>2350&&favorite<2650, String(favorite));
const pool=new q.RollingPool(ids);const drawn=new Set();for(let i=0;i<ids.length;i++){const id=pool.take(liked,.25,random);assert.ok(id&&!drawn.has(id));drawn.add(id)}assert.equal(pool.take(liked,.25,random),null);
q.shuffleAll();assert.equal(state.playOrder.length,11);
const manual=ids.find(id=>!state.playOrder.includes(id));
const previousTail=state.playOrder.at(-1);q.playNext(manual);
assert.equal(state.playOrder[1],manual);assert.equal(state.playOrder.length,11);assert.equal(state.rolling.postponed[0],previousTail);
state.playIndex++;q.refillRolling();assert.equal(state.playOrder.length,12);assert.equal(state.playOrder.at(-1),previousTail);
// Play Next must override Repeat One in both sources without crossing settings scopes.
state.repeatMode='one';q.playNext(state.playOrder.at(-1));
assert.equal(state.repeatMode,'off');assert.equal(saved.get('wrld-repeat-mode'),'off');assert.equal(repeatRendered,1);
state.repeatMode='all';q.playNext(state.playOrder.at(-1));assert.equal(state.repeatMode,'all');
state.cloudSource='cloud';state.repeatMode='one';saved.set('wrld-repeat-mode','one');
q.playNext(state.playOrder.at(-1));assert.equal(state.repeatMode,'off');assert.equal(saved.get('wrld-repeat-mode'),'one');
assert.equal(claims,1);assert.equal(repeatRendered,2);
tagFilters.add('hype');state.filtered=state.tracks.slice(0,5);q.shuffleAll();assert.equal(state.playOrder.length,5);assert.ok(state.playOrder.every(id=>Number(id.slice(4))<5));tagFilters.clear();
state.view='liked';state.filtered=state.tracks.slice(0,13);q.shuffleAll();assert.ok(state.playOrder.every(id=>liked.has(id)));assert.equal(state.rolling.remaining.length+state.playOrder.length,13);
state.view='history';state.filtered=[state.tracks[20],state.tracks[33]];q.shuffleAll();assert.deepEqual(new Set(state.playOrder),new Set(['song20','song33']));
state.view='playlist';state.filtered=[state.tracks[45],state.tracks[48]];q.shuffleAll();assert.deepEqual(new Set(state.playOrder),new Set(['song45','song48']));
state.view='all';state.filtered=state.tracks;q.shuffleAll(true,['song45','song48']);assert.deepEqual(new Set(state.playOrder),new Set(['song45','song48']));
state.view='playlists';state.playlists=[{ids:['song10','song20']},{ids:['song20','song30']}];state.filtered=state.tracks;q.shuffleAll();assert.deepEqual(new Set(state.playOrder),new Set(['song10','song20','song30']));
state.view='liked';state.filtered=[];const previousOrder=state.playOrder.slice();q.shuffleAll();assert.deepEqual(state.playOrder,previousOrder);
assert.match(html,/id="setupLogin"/);assert.match(html,/The entire Juice WRLD discography/);
assert.doesNotMatch(html,/id="cloudAccessKey"|id="settingsRescan"|probeCloudDurations/);
assert.match(html,/const ROW_HEIGHT=60/);assert.match(html,/var\(--wrld-column/);
console.log('Windows rolling probability, 900-track no-repeat pass, ten upcoming tracks, priority insertion, deferred tail and setup contract passed.');

// Exercise the new scrubber without a browser: fractional luck, bounds,
// click peek, drag, pointer capture, keyboard isolation and save/sync.
{
 const handlers={},classes=new Set(),attrs={},nodes={};
 const indicator={hidden:true,dataset:{},setAttribute(k,v){attrs[k]=v},
  classList:{add:k=>classes.add(k),remove:k=>classes.delete(k)},addEventListener(k,v){handlers[k]=v},
  setPointerCapture(){this.captured=true},hasPointerCapture(){return this.captured},releasePointerCapture(){this.captured=false}};
 const el=id=>id==='luckIndicator'?indicator:(nodes[id]??={});
 const st={settings:{luckEnabled:true,luckMultiplier:3},cloudSource:'local',view:'all',filtered:ids.map(id=>({id})),playlists:[]};
 let saves=0,syncs=0,stops=0,prevents=0;
 const start=js.indexOf('function clampLuck(value)'),end=js.indexOf('class RollingPool{',start);
 const api=new Function('state','$','saveAudioSettings','cloudLuckChanged','cloudContinuity','window','document','setTimeout','clearTimeout',js.slice(start,end)+';return {setLuckMultiplier,refreshLuck,clampLuck}')(st,el,()=>saves++,()=>syncs++,null,{addEventListener(){}},{addEventListener(){}},()=>1,()=>{});
 const e=(x,y=0)=>({pointerId:1,button:0,isPrimary:true,clientX:x,clientY:y,cancelable:true,preventDefault(){prevents++}});
 assert.equal(nodes.luckValue.textContent,'3×');handlers.pointerdown(e(100));handlers.pointermove(e(130));
 assert.equal(st.settings.luckMultiplier,4.5);assert.equal(nodes.luckLabel.textContent,'4.5× · 11.25%');assert.ok(classes.has('is-adjusting'));
 handlers.pointerup(e(130));assert.equal(classes.has('is-adjusting'),false);assert.equal(indicator.captured,false);
 handlers.pointerdown(e(100));handlers.pointerup(e(100));assert.ok(classes.has('is-peeking'));
 const key=k=>handlers.keydown({key:k,preventDefault(){prevents++},stopPropagation(){stops++}});
 key('ArrowLeft');assert.equal(st.settings.luckMultiplier,4);key('End');assert.equal(st.settings.luckMultiplier,10);assert.equal(attrs['aria-valuetext'],'10 times, 25 percent favorite chance');
 key('Home');assert.equal(st.settings.luckMultiplier,1);assert.equal(stops,3);assert.equal(saves,syncs);
 st.settings.luckEnabled=false;api.refreshLuck();assert.equal(indicator.hidden,true);assert.equal(nodes.luckMultiplier.disabled,true);
 assert.equal(api.setLuckMultiplier(8),false);
 console.log('Windows inline luck scrubber: drag, tooltip, bounds, fractional settings, persistence/sync hooks and keyboard passed.');
}

// The centering calculation must not create an artificial scrollable region.
{
 const first=js.indexOf('const ROW_HEIGHT=60;'),last=js.indexOf('let virtualFrame=',first);
 const offset=new Function(js.slice(first,last)+';return desktopSongOffset')();
 assert.equal(offset(0,900,720,true),0);
 assert.equal(offset(450,900,720,true),450*60-330);
 assert.equal(offset(899,900,720,true),900*60-720);
 assert.equal(offset(899,900,720,false),900*60-720);
 assert.equal(offset(0,1,720,true),0);
 assert.equal(offset(3,4,720,false),0);
 console.log('Windows song centering and alphabet jumps clamp to exact natural scroll boundaries.');
}

// Analyze synthetic signal fixtures only, never real music in CI.
{
 const start=js.indexOf('function classifySongAudio('),end=js.indexOf('async function analyzeSongTags(',start);
 const {classify,correct,requested}=new Function(js.slice(start,end)+';return {classify:classifySongAudio,correct:correctedSongTags,requested:requestedAutoTags};')();
 const fixture=(fn)=>({sampleRate:11025,getChannelData:()=>Float32Array.from({length:11025*12},(_,i)=>fn(i/11025))});
 assert.deepEqual(classify(fixture(()=>0)),['Quiet']);
 const loud=classify(fixture(t=>.5*Math.sin(2*Math.PI*90*t)));
 assert.ok(!loud.includes('High Energy'));assert.ok(loud.includes('Bass Heavy'));
 const quiet=classify(fixture(t=>.02*Math.sin(2*Math.PI*440*t)));
 assert.ok(quiet.includes('Quiet'));assert.ok(!quiet.includes('Chill'));
 const pulses=(bpm,alternate=false)=>fixture(t=>{const beat=60/bpm,index=Math.floor(t/beat),phase=t%beat;return (.08+(alternate&&index%2?.24:.45)*Math.exp(-phase*9))*Math.sin(2*Math.PI*110*t)});
 const fast=classify(pulses(140,true));assert.ok(fast.includes('Fast')&&!fast.includes('Slow'),JSON.stringify(fast));
 const slow=classify(pulses(70));assert.ok(slow.includes('Slow')&&!slow.includes('Fast'),JSON.stringify(slow));
 assert.deepEqual(correct('All Alone',['High Energy','Hype','Bass Heavy']),['Sad','Bass Heavy']);
 assert.deepEqual(correct('Come & Go',['Slow','Bass Heavy']),['Fast','Bass Heavy']);
 assert.deepEqual(correct('Unknown Song',['Slow']),['Slow']);
 assert.deepEqual(requested('All Alone',['Hype','Fast','Quiet']),['Sad','Fast']);
 assert.deepEqual(requested('Come & Go',['Slow','Hype','Mood Review']),['Fast','Hype']);
 assert.deepEqual(requested('Unknown Song',['Quiet','Happy','Fast','Calm','Calm']),['Fast','Calm']);
 assert.match(js,/mode:refresh\?'auto-refresh':'auto',items:batch/);assert.match(js,/mode:'manual',items:/);
 console.log('Acoustic tagging: quiet versus loud, half-time ambiguity, slow tempo, listener corrections and filtered shuffle passed.');
}
