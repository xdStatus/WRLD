import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import worker from './worker-tv-connect.mjs';
const sql=new DatabaseSync(':memory:');
const db={prepare(q){let a=[];return {bind(...v){a=v;return this},async first(){return sql.prepare(q).get(...a)||null},async all(){return {results:sql.prepare(q).all(...a)}},async run(){return this._run()},_run(){return {meta:{changes:Number(sql.prepare(q).run(...a).changes)}}}}},async batch(s){sql.exec('BEGIN');try{const r=s.map(x=>x._run());sql.exec('COMMIT');return r;}catch(e){sql.exec('ROLLBACK');throw e;}}};
const env={SYNC_DB:db,WRLD_ACCESS_TOKEN:'test-secret',MUSIC_BUCKET:{}};
const base='https://wrld.test';
async function call(path,token,data,origin=base){
 const tv=path.startsWith('/tv/');
 const response=await worker.fetch(new Request(base+path,{method:data?'POST':'GET',headers:{...(tv?{Cookie:'__Secure-wrld_tv='+token,Origin:origin}:{Authorization:'Bearer '+token}),...(data?{'Content-Type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})}),env);
 return {status:response.status,data:await response.json()};
}
const phone='gacct_'+'a'.repeat(64),tv='gacct_'+'b'.repeat(64),other='gacct_'+'c'.repeat(64);
const hash=async s=>Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s))).toString('hex');
// initialize existing session schema using normal auth path
await call('/api/tv-connect',phone);
for(const [token,subject,profile] of [[phone,'same','1'.repeat(32)],[tv,'same','1'.repeat(32)],[other,'other','2'.repeat(32)]]){
 sql.prepare('INSERT OR IGNORE INTO wrld_google_accounts(subject_hash,profile_id,display_name,email,updated_at) VALUES(?,?,?,?,?)').run(subject,profile,'Test','test@example.invalid',Date.now());
 sql.prepare('INSERT INTO wrld_google_sessions(token_hash,subject_hash,expires_at) VALUES(?,?,?)').run(await hash(token),subject,Date.now()+600000);
}
const route='/api/tv-connect',receiver='/tv/api/connect';
const song='r2_'+'a'.repeat(24),state={ids:[],index:-1,playing:false,position:0,duration:0,repeat:'off'};
assert.equal((await call(route,'bad')).status,401);
assert.equal((await call(receiver,tv,{state},'https://wrong.test')).status,403);
assert.equal((await call(receiver,tv,{state})).status,200);
const devices=(await call(route,phone)).data.devices;
assert.equal(devices.length,1);assert.equal((await call(route,other)).data.devices.length,0);
const device=devices[0].id,id='1'.repeat(32),cmd={device,id,command:{op:'queue',ids:[song],index:0}};
assert.equal((await call(route,other,cmd)).status,404);
assert.equal((await call(route,phone,{...cmd,command:{op:'queue',ids:['https://example.invalid'],index:0}})).status,400);
assert.equal((await call(route,phone,cmd)).status,200);
assert.equal((await call(route,phone,{...cmd,id:'2'.repeat(32),command:{op:'pause'}})).status,409);
assert.deepEqual((await call(receiver,tv,{state})).data.command,{id,data:cmd.command});
assert.equal((await call(receiver,tv,{state:{...state,ids:[song],index:0,playing:true},ack:id})).data.command,null);
assert.equal((await call(route,phone)).data.devices[0].state.playing,true);
assert.equal((await call(route,phone,{...cmd,id:'2'.repeat(32),command:{op:'pause'}})).status,200);
sql.prepare('UPDATE wrld_connect_tv SET seen=0,expires=0').run();
assert.equal((await call(route,phone)).data.devices.length,0);
assert.equal((await call(route,phone,cmd)).status,404);
assert.equal((await call(receiver,tv,{state})).data.command,null);
console.log('WRLD Connect authorization, queue, acknowledgement, expiry and cross-account isolation passed.');

import fs from 'node:fs';
import vm from 'node:vm';
const player=fs.readFileSync(new URL('./tv/player.js',import.meta.url),'utf8');
const code=player.slice(player.indexOf('function remoteApply(c)'),player.indexOf('function remotePoll()'));
const otherSong='r2_'+'b'.repeat(24),b={byId:{[song]:{},[otherSong]:{}},queue:[],index:-1,current:null, repeat:'off',audio:{duration:120,currentTime:30,paused:true,play(){this.paused=false;return Promise.resolve();},pause(){this.paused=true;}},render(){},playCurrent(){b.current=b.byId[b.queue[b.index]];b.audio.paused=false;},step(n){b.index+=n;b.playCurrent();},shuffle(){},$(){return {click(){},textContent:''}},error(){}};
vm.createContext(b);vm.runInContext(code,b);
b.remoteApply({op:'queue',ids:[song,otherSong],index:0});
assert.equal(b.current,b.byId[song]);assert.equal(b.audio.paused,false);
b.remoteApply({op:'pause'});assert.equal(b.audio.paused,true);
b.remoteApply({op:'seek',position:15000});assert.equal(b.audio.currentTime,15);
b.remoteApply({op:'next'});assert.equal(b.current,b.byId[otherSong]);
b.remoteApply({op:'repeat',mode:'one'});assert.equal(b.repeat,'one');
b.remoteApply({op:'nextUp',id:song});assert.equal(b.queue[2],song);
assert.equal(b.repeat,'off');
b.remoteApply({op:'remove',id:song,index:2});assert.equal(b.queue.length,2);
console.log('TV receiver command application passed with a simulated audio player.');

const fill={style:{width:"0%",setProperty(key,val){this[key]=val}}},up={style:{}},down={style:{}};const seekCtx={$:id=>id==="seekFill"?fill:id==="seekTrailUp"?up:down};
vm.createContext(seekCtx);vm.runInContext(player.slice(player.indexOf("function updateSeekVisual("),player.indexOf("function playCurrent(")),seekCtx);
for(const [n,w,g] of [[0,"0%","0"],[375,"37.5%","0.5"],[750,"75%","1"],[1200,"100%","1"]]){seekCtx.updateSeekVisual(n);assert.equal(fill.style.width,w);assert.equal(fill.style["--line-growth"],g);}
console.log("TV comet playback position and linear tail growth passed.");
assert.equal(up.style.width,'160px');assert.equal(down.style.opacity,'1');seekCtx.updateSeekVisual(100);assert.ok(parseFloat(up.style.width)>42);assert.ok(parseFloat(up.style.opacity)>.75);seekCtx.updateSeekVisual(0);assert.equal(up.style.width,'0px');assert.equal(up.style.opacity,'0');console.log('Explicit TV comet trail elements passed.');

// A guest can project only their own profile after a one-time TV code.
const baseProfile={liked:[song],playlists:[{id:'owner-list',name:'Owner list',ids:[song]}],history:[song],listeningMs:0};
const guestProfile={liked:[otherSong],playlists:[{id:'guest-list',name:'Guest list',ids:[otherSong]}],history:[otherSong],listeningMs:0};
async function collection(method,token,body,scope="",tv=false){
 const path=tv?'/tv/api/sync':'/api/sync';
 const resp=await worker.fetch(new Request(base+path,{method,headers:{...(tv?{Cookie:'__Secure-wrld_tv='+token,Origin:base,'X-WRLD-Scope':scope}:{Authorization:'Bearer '+token}),...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})}),env);
 return {status:resp.status,data:await resp.json()};
}
assert.equal((await collection('PUT',phone,{revision:0,data:baseProfile})).status,200);
assert.equal((await collection('PUT',other,{revision:0,data:guestProfile})).status,200);
assert.deepEqual((await collection('GET',tv,null,'',true)).data.data,baseProfile);
const pairCode=(await call(receiver,tv,{action:'code'})).data.code;
assert.match(pairCode,/^[A-F0-9]{8}$/);
const paired=await call(route,other,{action:'pair',code:pairCode});
assert.equal(paired.status,200);
const mirror=paired.data.device;
assert.equal(mirror.id,device);assert.match(mirror.scope,/^[a-f0-9]{32}$/);
assert.equal((await call(route,phone)).data.devices.length,0);
assert.equal((await call(route,other)).data.devices.length,1);
assert.equal((await call(route,phone,{...cmd,scope:mirror.scope})).status,404);
assert.equal((await call(route,phone,{action:'pair',code:pairCode})).status,404);
assert.equal((await call(route,other,{...cmd,scope:mirror.scope})).status,200);
const scopedPoll=(await call(receiver,tv,{state,scope:""})).data;
assert.equal(scopedPoll.scope,mirror.scope);assert.equal(scopedPoll.otherProfile,true);assert.deepEqual(scopedPoll.command.data,cmd.command);
const guestView=await collection('GET',tv,null,'',true);
assert.equal(guestView.data.scope,mirror.scope);assert.deepEqual(guestView.data.data,guestProfile);
assert.equal((await collection('PUT',tv,{revision:0,data:baseProfile},'',true)).status,409);
const changedGuest={...guestProfile,liked:[]};
assert.equal((await collection('PUT',tv,{revision:guestView.data.revision,data:changedGuest},mirror.scope,true)).status,200);
assert.deepEqual((await collection('GET',other)).data.data,changedGuest);
assert.deepEqual((await collection('GET',phone)).data.data,baseProfile);
assert.equal((await call(route,phone,{action:'detach',device,scope:mirror.scope})).status,404);
assert.equal((await call(route,other,{action:'detach',device,scope:mirror.scope})).status,200);
assert.deepEqual((await collection('GET',tv,null,'',true)).data.data,baseProfile);
assert.equal((await collection('PUT',tv,{revision:1,data:changedGuest},mirror.scope,true)).status,409);
assert.equal((await call(route,other,{...cmd,scope:mirror.scope})).status,404);
// New code and session revocation by the TV itself.
const code2=(await call(receiver,tv,{action:'code'})).data.code;
const pair2=(await call(route,other,{action:'pair',code:code2})).data.device;
assert.equal((await call(receiver,tv,{action:'end'})).status,200);
assert.equal((await call(route,other,{...cmd,scope:pair2.scope})).status,404);
const attach=(await call(route,phone,{action:'attach',device})).data.device;
assert.match(attach.scope,/^[a-f0-9]{32}$/);
assert.deepEqual((await collection('GET',tv,null,'',true)).data.data,baseProfile);
sql.prepare('UPDATE wrld_connect_mirror SET expires=0').run();
assert.equal((await call(receiver,tv,{state,scope:attach.scope})).data.scope,'');
assert.deepEqual((await collection('GET',tv,null,'',true)).data.data,baseProfile);
console.log('Cross-account one-time pairing, isolated profile mirroring, stale scope rejection, TV/phone disconnect and expiration passed.');

// Test shuffle selection for every TV library page, including search and the
// full filtered list rather than just the first sixty rendered rows.
const tvSource=fs.readFileSync(new URL('./tv/player.js',import.meta.url),'utf8');
const sampleTracks=Array.from({length:100},(_,i)=>({id:'id'+i,title:'Song '+i}));
const tvTest={tracks:sampleTracks,byId:Object.fromEntries(sampleTracks.map(x=>[x.id,x])),collections:{liked:['id2','id4'],history:['id7','id1'],playlists:[{ids:['id1','id2']},{ids:['id2','id3']}]},mode:'all',playlist:null,queue:[],index:-1,search:'',playCurrent(){},error(){},$(){return {value:tvTest.search,textContent:''}}};
vm.createContext(tvTest);vm.runInContext(tvSource.slice(tvSource.indexOf('function filtered()'),tvSource.indexOf('function addButton('))+';'+tvSource.slice(tvSource.indexOf('function shuffle()'),tvSource.indexOf("$('newcode').onclick")),tvTest);
const checkShuffle=(mode,expected,playlist=null,search='')=>{tvTest.mode=mode;tvTest.playlist=playlist;tvTest.search=search;tvTest.shuffle();assert.deepEqual(new Set(tvTest.queue),new Set(expected));};
checkShuffle('all',sampleTracks.map(x=>x.id));checkShuffle('liked',['id2','id4']);checkShuffle('history',['id7','id1']);checkShuffle('playlists',['id1','id2','id3']);checkShuffle('playlists',['id1','id2'],{ids:['id1','id2']});checkShuffle('all',['id99'],null,'99');tvTest.queue=['id9','id8'];checkShuffle('queueMode',['id9','id8']);
console.log('TV page-aware shuffle, playlist union, search and queue passed.');
