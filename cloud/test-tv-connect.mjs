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
