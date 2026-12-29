/* Runs the real desktop HTML with a fake native bridge and synthetic metadata.
   No live Google login, protected music, or remote audio request. */
const {chromium}=require('playwright'), fs=require('node:fs'),assert=require('node:assert/strict');
const html=fs.readFileSync('web/index.html','utf8');
const cloud=Array.from({length:900},(_,i)=>({id:'r2_'+i.toString(16).padStart(24,'0'),title:'Song '+String(i).padStart(4,'0'),artist:'Test artist',format:'MP3',duration:150,bytes:1000,relative:'test'+i,modified:i}));
const local=[{id:'a'.repeat(20),title:'Offline test track',artist:'Local',duration:123,format:'MP3',relative:'local'}];
(async()=>{
 const browser=await chromium.launch({headless:true,args:['--no-sandbox']});
 const page=await browser.newPage({viewport:{width:400,height:1040}});
 const errors=[];page.on('pageerror',e=>errors.push(String(e)));
 await page.addInitScript(()=>{
  const account={complete:false,localEnabled:false,configured:false,profile:null,scale:1};
  let paused=true,signInAttempts=0;
  const tags={['r2_'+ '0'.repeat(24)]:{tags:['Chill','Slow'],manual:false}};
  window.audioAnalysisCalls=0;
  window.AudioContext=window.webkitAudioContext=function(){
    window.audioAnalysisCalls++;throw new Error('Audio analyser must not start');
  };
  Object.defineProperty(HTMLMediaElement.prototype,'paused',{configurable:true,get(){return paused}});
  HTMLMediaElement.prototype.play=function(){paused=false;this.dispatchEvent(new Event('play'));return Promise.resolve()};
  HTMLMediaElement.prototype.pause=function(){paused=true;this.dispatchEvent(new Event('pause'))};
  HTMLMediaElement.prototype.load=function(){};
  window.pywebview={api:{
    setup_info:async()=>({...account}),sign_in_google:async()=>{if(++signInAttempts===1)throw new Error('Sample sign-in failure');Object.assign(account,{configured:true,playbackScope:'google:test',profile:{name:'Sample Listener',email:'sample@example.test'}});return account},
    finish_setup:async enable=>{Object.assign(account,{complete:true,localEnabled:enable});return {...account}},
    sign_out_google:async()=>{Object.assign(account,{configured:false,profile:null});return {...account}},
    set_local_enabled:async enable=>{account.localEnabled=enable;return {...account}},
    display_layout:async()=>({css_column:400}),set_display_scale:async scale=>({css_column:400*scale}),
    set_always_on_top:async enabled=>({success:true,enabled}),
    window_action:async()=>true,prefetch_cloud:async()=>true,check_for_updates:async()=>({available:false,message:'Current'}),
    song_tags:async(scope,payload)=>{if(payload)for(const item of payload.items)tags[item.id]={tags:item.tags,manual:payload.mode==='manual'};return {tags:{...tags},synced:true}},
    lyrics_pilot_status:async()=>({count:window.pilotCalls||0,running:!!window.pilotActive,stage:'Transcribing original audio',done:2,total:5,unit:'chunks'}),lyrics_pilot_get:async()=>null,lyrics_pilot_run:async(scope,id,start,full)=>{window.diagArgs=[start,full];window.pilotActive=true;await new Promise(r=>setTimeout(r,2500));window.pilotActive=false;window.pilotCalls=1;return {requested_start:start,full_reset:full,clip_start:35000,clip_end:59000,pcm_rate:16000,pcm_rms:0.1,variants:{medium:{lines:[{start:35000,end:36000,text:'Synthetic medium preview',confidence:0.8,uncertain:false}],uncertain:0,rejected:0,segments:1,nonwords:0},baseline:{lines:[{start:35000,end:36000,text:'Synthetic original preview',confidence:0.4,uncertain:true}],uncertain:1,rejected:0,segments:1,nonwords:0}}}},lyrics_pilot_cancel:async()=>true,
    lyrics_get:async()=>({lines:[],manual:false}),lyrics_clear_generated:async()=>{window.resetCalls=(window.resetCalls||0)+1;return {cleared:true}},
    version_info:async()=>({version:'test',repository:'test/test'})
  }};
 });
 let calls=[];
 await page.route('http://wrld.test/**',async route=>{
  const p=new URL(route.request().url()).pathname;calls.push(p);
  if(p==='/')return route.fulfill({contentType:'text/html',body:html});
  if(p==='/api/cloud/tracks')return route.fulfill({json:{tracks:cloud,count:cloud.length,folder:'WRLD Cloud',folder_exists:true}});
  if(p==='/api/tracks'||p==='/api/rescan')return route.fulfill({json:{tracks:local,count:local.length,folder:'Device',folder_exists:true}});
  if(p==='/api/cloud/collections'||p==='/api/cloud/collection-action')return route.fulfill({json:{liked:cloud.slice(0,100).map(x=>x.id),playlists:[],history:[]}});
  if(p==='/api/collections'||p==='/api/collection-action')return route.fulfill({json:{liked:[],playlists:[],history:[]}});
  return route.fulfill({status:404,body:''});
 });
 await page.goto('http://wrld.test/?native=1');
 await page.locator('#setupLogin').waitFor({state:'visible'});
 assert.equal(await page.locator('#wrldIntro, #wrldIntroTemplate, #replayIntro').count(),0);
 assert.equal(calls.filter(x=>x.startsWith('/api/')).length,0);
 const center=await page.locator('#setupLogin').evaluate(el=>{const a=el.querySelector('h1').getBoundingClientRect(),b=el.querySelector('.setup-center p').getBoundingClientRect();return Math.abs(a.x+a.width/2-b.x-b.width/2)});
 assert.ok(center<1);
 await page.locator('#setupSignIn').click();
 await page.waitForFunction(()=>document.getElementById('setupStatus').textContent.includes('Sample sign-in failure'));
 assert.equal(await page.locator('#setupSignIn').isEnabled(),true);
 await page.locator('#setupSignIn').click();await page.locator('#setupSources').waitFor({state:'visible'});
 await page.locator('#setupLocal').check();await page.locator('#setupContinue').click();
 await page.waitForFunction(()=>document.getElementById('countText').textContent.includes('900'));
 assert.ok(await page.locator('#songList .song').count()<45);
 const taggedRow=page.locator('#songList .song').filter({hasText:'Song 0000'});
 assert.equal(await taggedRow.locator('.song-tags').count(),0);
 assert.equal(await page.locator('#tagsBtn').isVisible(),false);
 await taggedRow.locator('[data-more]').click();
 assert.equal(await page.locator('#trackMenu .song-tag-chip').count(),0);
 assert.equal(await page.locator('#trackMenu [data-option="tags"]').count(),0);
 await page.keyboard.press('Escape');
 await page.locator('#lyricsBtn').click();
 await page.locator('#lyricsDialog').waitFor({state:'visible'});
 assert.equal(await page.locator('#lyricsGenerate').isVisible(),false);
 assert.equal(await page.locator('#lyricsScan').isVisible(),false);
 assert.equal(await page.locator('#lyricsClear').isVisible(),true);
 page.once('dialog',dialog=>dialog.accept());
 await page.locator('#lyricsClear').click();
 await page.waitForFunction(()=>document.getElementById('lyricsStatus').textContent.includes('Cleared generated lyrics'));
 assert.equal(await page.evaluate(()=>window.resetCalls),1);
 await page.locator('#lyricsClose').click();
 await taggedRow.locator('[data-more]').click();await page.locator('#trackMenu [data-option="lyrics"]').click();
 await page.locator('#lyricsPilot').waitFor({state:'visible'});
 await page.locator('#lyricsPilot').click();
 await page.waitForFunction(()=>document.getElementById('lyricsPilotProgress').value===40);
 assert.equal(await page.locator('#lyricsPilotProgress').isVisible(),true);
 await page.waitForFunction(()=>document.getElementById('lyricsStatus').textContent.includes('Unsaved V3 diagnosis'));
 assert.equal(await page.locator('#lyricsPilotProgress').isVisible(),false);
 assert.equal(await page.locator('#lyricsEditBtn').isVisible(),false);
 assert.match(await page.locator('#lyricsLines').textContent(),/Synthetic original preview/);
 assert.deepEqual(await page.evaluate(()=>window.diagArgs),[35,false]);
 await page.locator('#lyricsDiagMode').selectOption('medium');
 assert.match(await page.locator('#lyricsLines').textContent(),/Synthetic medium preview/);
 assert.match(await page.locator('#lyricsDiagSummary').textContent(),/V3 current: 1\/1 text/);
 assert.equal(await page.locator('#lyricsCompare').count(),0);
 assert.equal(await page.evaluate(()=>window.pilotCalls),1);
 await page.locator('#lyricsClose').click();
 await page.waitForFunction(()=>state.filtered.length===900);
 // The scrollbar must represent exactly 900 rows, with no extra top/bottom page.
 const boundaries=await page.evaluate(ids=>{
   const wrap=document.getElementById('listWrap'),list=document.getElementById('songList');
   const metrics=()=>{
     const r=wrap.getBoundingClientRect(),rows=list.querySelectorAll('.song');
     return {scrollTop:wrap.scrollTop,max:wrap.scrollHeight-wrap.clientHeight,extent:list.offsetHeight,
       viewport:wrap.clientHeight,firstGap:rows[0].getBoundingClientRect().top-r.top,
       lastGap:r.bottom-rows[rows.length-1].getBoundingClientRect().bottom};
   };
   state.currentId=ids[0];positionDesktopTabScroll('all');const top=metrics();
   state.currentId=ids[1];positionDesktopTabScroll('all');
   const active=list.querySelector('[data-id="'+ids[1]+'"]'),middle=active.getBoundingClientRect(),frame=wrap.getBoundingClientRect();
   const centerError=Math.abs((middle.top+middle.bottom-frame.top-frame.bottom)/2);
   state.currentId=ids[2];positionDesktopTabScroll('all');const bottom=metrics();
   // Extra manual scroll input at either end cannot move farther.
   wrap.scrollTop=1e9;renderVirtualRows(true);const beyondBottom=metrics();
   wrap.scrollTop=-1e9;renderVirtualRows(true);const beyondTop=metrics();
   state.currentId=null;positionDesktopTabScroll('all');
   return {top,bottom,beyondBottom,beyondTop,centerError};
 },[cloud[0].id,cloud[450].id,cloud[899].id]);
 assert.equal(boundaries.top.extent,900*60);
 assert.equal(boundaries.top.scrollTop,0);
 assert.ok(Math.abs(boundaries.top.firstGap)<=1,JSON.stringify(boundaries));
 assert.ok(boundaries.centerError<=1,JSON.stringify(boundaries));
 assert.equal(boundaries.bottom.scrollTop,boundaries.bottom.max);
 assert.ok(Math.abs(boundaries.bottom.lastGap)<=1,JSON.stringify(boundaries));
 assert.equal(boundaries.beyondBottom.scrollTop,boundaries.bottom.max);
 assert.equal(boundaries.beyondTop.scrollTop,0);
 assert.equal(calls.filter(x=>x==='/api/tracks'||x==='/api/rescan').length,0);
 await page.locator('#settingsGear').click();
 assert.equal(await page.getByText('Launch animation',{exact:true}).count(),0);
 assert.equal(await page.getByText('Preview Magicule Singularity',{exact:false}).count(),0);
 await page.locator('#luckEnabled').check();
 await page.locator('#luckMultiplier').evaluate(el=>{el.value='10';el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}))});
 assert.equal(await page.locator('#luckLabel').textContent(),'10× · 25%');
 assert.equal(await page.locator('#wrldIntro, #wrldIntroTemplate, #replayIntro').count(),0);
 await page.locator('#settingsGear').click();
 const luck=page.getByRole('slider',{name:'Favorite multiplier'});
 assert.equal(await luck.getAttribute('aria-valuenow'),'10');
 await luck.press('ArrowLeft');assert.equal(await luck.getAttribute('aria-valuenow'),'9.5');
 assert.equal(await page.locator('#luckValue').textContent(),'9.5×');
 assert.match(await luck.getAttribute('aria-valuetext'),/23.75 percent/);
 const badge=await luck.boundingBox();
 await page.mouse.move(badge.x+badge.width/2,badge.y+badge.height/2);await page.mouse.down();
 await page.mouse.move(badge.x+badge.width/2-40,badge.y+badge.height/2,{steps:4});
 assert.equal(await luck.getAttribute('aria-valuenow'),'7.5');
 assert.equal(await luck.evaluate(el=>el.classList.contains('is-adjusting')),true);
 await page.mouse.up();assert.equal(await luck.evaluate(el=>el.classList.contains('is-adjusting')),false);
 await luck.click();assert.equal(await luck.evaluate(el=>el.classList.contains('is-peeking')),true);
 await page.locator('#settingsGear').click();
 assert.equal(await page.locator('#luckMultiplier').inputValue(),'7.5');
 assert.equal(await page.locator('#luckLabel').textContent(),'7.5× · 18.75%');
 await page.locator('#settingsGear').click();
 await luck.press('End');assert.equal(await luck.getAttribute('aria-valuenow'),'10');
 await page.locator('#alwaysOnTopBtn').click();await page.waitForFunction(()=>document.getElementById('alwaysOnTopBtn').getAttribute('aria-pressed')==='true');
 await page.locator('#alwaysOnTopBtn').click();await page.waitForFunction(()=>document.getElementById('alwaysOnTopBtn').getAttribute('aria-pressed')==='false');
 assert.equal(await page.locator('#alwaysOnTopBtn .pin-head').count(),1);
 await page.locator('#minimizeBtn').click();
 await page.locator('#shuffleAllBtn').click();
 await page.locator('#openQueueButton').click();
 await page.waitForFunction(()=>document.getElementById('queueMeta').textContent.includes('10 upcoming'));
 assert.equal(await page.locator('#queueList .queue-row').count(),11);
 await page.locator('#queueClose').click();
 await page.locator('#repeatBtn').click();await page.locator('#repeatBtn').click();
 assert.equal(await page.locator('#repeatBtn').getAttribute('data-mode'),'one');
 await page.locator('#songList [data-more]').first().click();await page.locator('[data-option="next"]').click();
 assert.equal(await page.locator('#repeatBtn').getAttribute('data-mode'),'off');
 await page.locator('#openQueueButton').click();
 assert.equal(await page.locator('#queueList .queue-row').count(),11);
 await page.locator('#queueClose').click();
 const tile=await page.locator('#songList .song').first().boundingBox();
 const target=await page.locator('#playerDock').boundingBox();
 await page.mouse.move(tile.x+55,tile.y+15);await page.mouse.down();
 await page.mouse.move(target.x+target.width/2,target.y+20,{steps:12});
 assert.equal(await page.locator('.song-drag-ghost').count(),1);
 assert.equal(await page.locator('#playerDock.drag-target').count(),1);
 await page.mouse.up();assert.equal(await page.locator('.song-drag-ghost').count(),0);
 await page.locator('#sortTrigger').click();await page.locator('#sortPopover [data-sort="duration"]').click();
 await page.locator('#settingsGear').click();await page.locator('#sourceLocal').click();
 await page.waitForFunction(()=>document.getElementById('countText').textContent.includes('1 SONG')||document.getElementById('cloudConnectionStatus').textContent.includes('Local'));
 await page.locator('#settingsGear').click();await page.locator('#songList .song').filter({hasText:'Offline test track'}).waitFor();
 assert.equal(await page.locator('#songList .song-tags').count(),0);
 assert.equal(await page.locator('#playerTitle').textContent(),'Choose a track');
 assert.equal(await page.locator('#listWrap').evaluate(el=>el.scrollHeight-el.clientHeight),0,'A one-song library does not scroll');
 // Local luck remains separate and remembers half-step adjustments.
 await page.locator('#settingsGear').click();
 await page.locator('#luckEnabled').check();
 await page.locator('#luckMultiplier').evaluate(el=>{el.value='4.5';el.dispatchEvent(new Event('input',{bubbles:true}))});
 await page.locator('#settingsGear').click();
 assert.equal(await luck.getAttribute('aria-valuenow'),'4.5');
 await luck.press('ArrowRight');await luck.press('ArrowRight');await luck.press('ArrowRight');
 assert.equal(await luck.getAttribute('aria-valuenow'),'6');
 await luck.press('ArrowLeft');
 assert.equal(await page.evaluate(()=>JSON.parse(localStorage.getItem('wrld-desktop-settings-v1')).luckMultiplier),5.5);
 const before=calls.filter(x=>x.startsWith('/cloud/media/')).length;
 await page.locator('#songList .song').first().click();
 assert.equal(calls.filter(x=>x.startsWith('/cloud/media/')).length,before);
 // Playback uses the media element directly; neither cloud nor local starts an analyser.
 assert.equal(await page.evaluate(()=>window.audioAnalysisCalls),0);
 assert.equal(await page.locator('#visualizer, #visualizerExpandTab, #reactivePanel').count(),0);
 assert.equal(await page.locator('canvas').count(),1);
 await page.locator('#openQueueButton').click();
 await page.locator('#queueDrawer').waitFor({state:'visible'});
 // A visible drawer can still be translating upward during its enter animation.
 await page.locator('#queueDrawer').evaluate(async el=>{
   await Promise.all(el.getAnimations().map(a=>a.finished.catch(()=>{})));
 });
 const queue=await page.locator('#queueDrawer').boundingBox(),dock=await page.locator('#playerDock').boundingBox();
 assert.ok(queue.x>=0&&queue.x+queue.width<=400.5&&queue.y+queue.height<=dock.y+2,JSON.stringify({queue,dock}));
 await page.locator('#queueClose').click();
 // A smaller display stays a single, in-bounds column without expansion.
 await page.setViewportSize({width:320,height:690});
 const layout=await page.locator('.app').boundingBox();
 assert.ok(layout.x>=0&&layout.x+layout.width<=321,JSON.stringify(layout));
 assert.equal(await page.locator('#starfield').evaluate(el=>el.clientWidth),320);
 await page.setViewportSize({width:400,height:1040});
 await page.screenshot({path:'wrld-desktop-smoke.png'});
 assert.deepEqual(errors,[]);
 console.log('Desktop WebView smoke: first run, optional sources, virtual rows, luck settings, rolling queue, Play Next, sort, offline switch, compact layout without an audio analyser, luck scrubber and header controls passed.');
 await browser.close();
})().catch(e=>{console.error(e);process.exit(1)});
