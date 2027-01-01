const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const html=fs.readFileSync('android/app/src/main/assets/index.html','utf8');const js=html.split('<script>')[1].split('</script>')[0];
new vm.Script(js);
const sample=Array.from({length:6},(_,i)=>({id:'song'+i}));
const calls=[],notices=[],app={view:'all',visible:sample,playlists:[{ids:['song1','song3']},{ids:['song3','song5']}]};
const code=js.slice(js.indexOf('function pageShuffleIds()'),js.indexOf('function playNext(id)',js.indexOf('function pageShuffleIds()')));
const ctx={app,songsForView:()=>sample,shuffleChance:()=>.25,call:(...args)=>calls.push(args),notice:x=>notices.push(x)};
vm.createContext(ctx);vm.runInContext(code,ctx);
function shuffle(view,rows,wanted){app.view=view;app.visible=rows;ctx.shuffleAll();const [op,ids,chance]=calls.pop();assert.equal(op,'startPageShuffle');assert.equal(chance,.25);assert.deepEqual(JSON.parse(ids),wanted);}
shuffle('all',sample,sample.map(s=>s.id));shuffle('liked',[sample[0],sample[2]],['song0','song2']);shuffle('history',[sample[3],sample[4]],['song3','song4']);shuffle('playlist',[sample[1]],['song1']);shuffle('playlists',[],['song1','song3','song5']);app.view='liked';app.visible=[];ctx.shuffleAll();assert.equal(calls.length,0);assert.equal(notices.length,1);
// Settings use the real renderer, including profile ordering and update controls.
const settingsCode=js.slice(js.indexOf('function renderSettings()'),js.indexOf('var queueItems=[]'));
const escCode=js.slice(js.indexOf('function esc('),js.indexOf('// Both sources use the same library'));
const nodes=new Map();
const settingsCtx={app:{settings:{fadeIn:true,fadeOut:false,gapless:true,fadeDurationMs:2000},listeningMs:3660000,version:'2.0.46',updates:{state:'available',latest:'2.0.47',message:'New update available'},cloud:{source:'cloud',configured:true,localEnabled:true,status:'Connected · 978 songs',profile:{name:'Sample Listener',email:'test@example.test'}}},luck:{enabled:true,multiplier:10},luckLabel:()=> '10× · 25%',resetTrackWindow(){},el(id){if(!nodes.has(id))nodes.set(id,{});return nodes.get(id)}};
vm.createContext(settingsCtx);vm.runInContext(escCode+settingsCode,settingsCtx);settingsCtx.renderSettings();
const markup=nodes.get('list').innerHTML;
assert.deepEqual([...markup.matchAll(/class="settings-heading">([^<]+)</g)].map(m=>m[1]),['Profile','Luck modifier','Fade duration','Statistics','Music source']);
assert.equal(nodes.get('totalListeningTime').textContent,'1h 1m');
assert.match(html,/id="sectionTitle"[^>]*>All songs<\/span>.*id="settingsListening" hidden/);
assert.match(js,/el\("settingsListening"\).hidden=!isSettings/);
assert.match(js,/receiveListeningTime:function\(ms\)[\s\S]*?label.textContent=fmtListening\(app.listeningMs\)/);
assert.ok(markup.indexOf('settings-heading">Statistics')<markup.indexOf('id="checkAndroidUpdates"'));
assert.ok(markup.indexOf('id="checkAndroidUpdates"')<markup.indexOf('settings-heading">Music source'));
assert.match(markup,/data-download-update="1"/); assert.doesNotMatch(markup,/Total listening time|Gradually|per new track|permanent signing certificate|private Cloudflare R2 library/);
assert.doesNotMatch(html,/data-media-diagnostics|Media controls diagnostics/);
const native=fs.readFileSync('android/app/src/main/java/com/wrld/player/MainActivity.kt','utf8');assert.match(native,/fun startPageShuffle\(ids: String, chance: Double\)/);assert.match(native,/it.id in requested && isAllowedSong\(it\)/);assert.match(native,/tvCommand\("queue"/);
assert.match(html,/data-tv-disconnect="1">Disconnect from TV/);assert.match(html,/function openTvPicker\(/);assert.match(html,/data-tv-confirm="1">Connect &amp; share/);assert.match(native,/fun disconnectTv\(\)/);assert.match(native,/action", "detach"/);assert.match(native,/detachTv\(false\)/);
console.log('Android page-aware shuffle, custom TV device sheet, explicit disconnect and settings order passed.');
