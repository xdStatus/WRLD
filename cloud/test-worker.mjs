// Run: node cloud/test-worker.mjs (Node 24+). No actual audio is fetched.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import worker from './worker.js';
const sqlite=new DatabaseSync(':memory:');
sqlite.exec("CREATE TABLE sync_state (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, payload TEXT NOT NULL)");
const db={prepare(sql){let args=[];const statement=()=>sqlite.prepare(sql);return {
  bind(...v){args=v;return this},
  async first(){return statement().get(...args)||null},
  async all(){return {results:statement().all(...args)}},
  async run(){return this._run()},
  _run(){return {meta:{changes:Number(statement().run(...args).changes)}}}
}},async batch(stmts){sqlite.exec('BEGIN');try{const rows=stmts.map(s=>s._run());sqlite.exec('COMMIT');return rows}catch(e){sqlite.exec('ROLLBACK');throw e}}};
const track={key:'demo.mp3',size:12345,version:'v1',uploaded:new Date('2026-01-01T00:00:00Z')};
const env={WRLD_ACCESS_TOKEN:'test-secret',MUSIC_BUCKET:{async list(){return {objects:[track],truncated:false}},async head(key){return key===track.key?track:null}},SYNC_DB:db};
const req=(method,path,body,token='test-secret')=>new Request('https://wrld.test'+path,{method,headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
const call=async(method,path,body,token)=>{const response=await worker.fetch(req(method,path,body,token),env);return {status:response.status,body:await response.json()}};
const empty={liked:[],playlists:[],history:[],listeningMs:0};
assert.equal((await call('GET','/api/sync',null,'wrong')).status,401);
assert.equal((await call('GET','/api/tracks',null,'wrong')).status,401);
assert.deepEqual((await call('GET','/api/sync')).body,{revision:0,data:empty});
const data={liked:['r2_a'],playlists:[{id:'p1',name:'Favorites',ids:['r2_a']}],history:['r2_a'],listeningMs:500};
assert.equal((await call('PUT','/api/sync',{revision:0,data})).status,200);
assert.deepEqual((await call('GET','/api/sync')).body,{revision:1,data});
assert.equal((await call('PUT','/api/sync',{revision:0,data})).status,409);
assert.equal((await call('PUT','/api/sync',{revision:1,data:{...data,history:['bad'],listeningMs:-1}})).status,400);
const catalog=(await call('GET','/api/tracks')).body;
assert.equal(catalog.durationStore,true);assert.equal(catalog.inviteSupport,true);
assert.equal(catalog.tracks[0].durationMs,undefined);
const duration={key:track.key,revision:catalog.tracks[0].revision,size:track.size,durationMs:123000,quality:1};
const upload=(item,token)=>call('POST','/api/durations',{items:[item]},token);
assert.equal((await upload(duration)).body.stored[0].durationMs,123000);
assert.equal((await upload({...duration,durationMs:0})).status,400);
const invite=(await call('POST','/api/invites')).body;
assert.match(invite.code,/^[a-f0-9]{64}$/);
const guest='guest_'+'a'.repeat(64),other='guest_'+'b'.repeat(64);
const redeem=(code,credential)=>call('POST','/api/invite/redeem',{code,credential},'wrong');
assert.equal((await redeem('0'.repeat(64),guest)).status,410);
assert.equal((await redeem(invite.code,guest)).status,200);
assert.equal((await redeem(invite.code,guest)).status,200);
assert.equal((await redeem(invite.code,other)).status,410);
assert.equal((await call('POST','/api/invites',null,guest)).status,403);
assert.equal((await call('POST','/api/invites/revoke',{profile:invite.profile},guest)).status,403);
assert.deepEqual((await call('GET','/api/sync',null,guest)).body,{revision:0,data:empty});
const guestData={...empty,liked:['r2_b'],history:['r2_b']};
assert.equal((await call('PUT','/api/sync',{revision:0,data:guestData},guest)).status,200);
assert.deepEqual((await call('GET','/api/sync',null,guest)).body.data,guestData);
assert.deepEqual((await call('GET','/api/sync')).body.data,data);
const shared=(await call('GET','/api/tracks',null,guest)).body;
assert.equal(shared.accessRole,'guest');assert.equal(shared.inviteSupport,false);
assert.equal(shared.tracks[0].durationMs,123000);
assert.equal((await upload({...duration,durationMs:124000,quality:2},guest)).body.stored[0].durationMs,124000);
assert.equal((await upload({...duration,durationMs:99000})).body.stored[0].durationMs,124000);
track.version='v2';
const updated=(await call('GET','/api/tracks')).body.tracks[0];
assert.equal(updated.durationMs,undefined);
assert.deepEqual((await upload(duration)).body.rejected,[track.key]);
assert.equal((await upload({...duration,revision:updated.revision,durationMs:150000})).body.stored[0].durationMs,150000);
assert.equal((await call('POST','/api/invites/revoke',{profile:invite.profile})).status,200);
assert.equal((await call('GET','/api/sync',null,guest)).status,401);
assert.equal((await call('GET','/api/tracks',null,guest)).status,401);
assert.equal((await redeem(invite.code,guest)).status,410);
const expired=(await call('POST','/api/invites')).body;
sqlite.prepare("UPDATE wrld_invites SET expires_at=0 WHERE profile_id=?").run(expired.profile);
assert.equal((await redeem(expired.code,other)).status,410);
const landing=await worker.fetch(req('GET','/join/'+expired.code,null,'wrong'),env);
assert.equal(landing.status,200);assert.match(await landing.text(),/wrld:\/\/join\//);
assert.equal((await call('GET','/.well-known/assetlinks.json',null,'wrong')).status,200);
assert.equal((await call('GET','/join/invalid',null,'wrong')).status,404);
console.log('WRLD Cloud: shared lengths, stale revisions, private guest sync, one-time redemption, revocation, and public app-link routes passed.');
