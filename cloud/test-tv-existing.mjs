// Run: node cloud/test-worker.mjs (Node 24+). No actual audio is fetched.
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import worker from './worker-tv-connect.mjs';
const sqlite=new DatabaseSync(':memory:');
sqlite.exec("CREATE TABLE sync_state (id INTEGER PRIMARY KEY, revision INTEGER NOT NULL, payload TEXT NOT NULL)");
const db={prepare(sql){let args=[];const statement=()=>sqlite.prepare(sql);return {
  bind(...v){args=v;return this},
  async first(){return statement().get(...args)||null},
  async all(){return {results:statement().all(...args)}},
  async run(){return this._run()},
  _run(){return /^SELECT\b/i.test(sql)?{results:statement().all(...args)}:{meta:{changes:Number(statement().run(...args).changes)}}}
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


// One-tap access must never expose a catalog or owner state before owner approval.
const device='guest_'+'c'.repeat(64),stranger='guest_'+'d'.repeat(64),late='guest_'+'e'.repeat(64);
const requestDevice=(credential,label='Test Android')=>call('POST','/api/connect',{label},credential);
const pollDevice=credential=>call('GET','/api/connect',null,credential);
const decisions=(id,approve,token)=>call('POST','/api/connect/decision',{profile:id,approve},token);
const listRequests=()=>call('GET','/api/connect/requests');
assert.equal((await pollDevice(device)).body.status,'not_requested');
assert.equal((await requestDevice('wrong')).status,400);
const pending=(await requestDevice(device)).body;
assert.equal(pending.status,'pending');
assert.match(pending.deviceCode,/^[A-F0-9]{8}$/);
assert.equal((await requestDevice(device)).body.deviceCode,pending.deviceCode);
assert.equal((await pollDevice(device)).body.deviceCode,pending.deviceCode);
assert.equal((await pollDevice(stranger)).body.status,'not_requested');
assert.equal((await call('GET','/api/tracks',null,device)).status,401);
assert.equal((await call('GET','/api/sync',null,device)).status,401);
assert.equal((await call('GET','/api/connect/requests',null,device)).status,401);
const request=(await listRequests()).body.pending.find(x=>x.deviceCode===pending.deviceCode);
assert.equal(request.label,'Test Android');
assert.equal(request.token_hash,undefined);assert.equal(request.origin_hash,undefined);
assert.equal((await decisions(request.id,true,device)).status,401);
assert.equal((await decisions(request.id,true)).body.status,'approved');
assert.equal((await decisions(request.id,true)).body.status,'approved');
assert.deepEqual((await pollDevice(device)).body,{status:'approved',role:'guest',profile:request.id});
assert.equal((await call('GET','/api/tracks',null,device)).status,200);
assert.equal((await call('GET','/api/tracks',null,device)).body.connectionRequests,false);
assert.equal((await call('GET','/api/connect/requests',null,device)).status,403);
assert.equal((await decisions(request.id,true,device)).status,403);
assert.deepEqual((await call('GET','/api/sync',null,device)).body,{revision:0,data:empty});
assert.equal((await call('PUT','/api/sync',{revision:0,data:guestData},device)).status,200);
assert.deepEqual((await call('GET','/api/sync')).body.data,data);
assert.equal((await listRequests()).body.guests.find(g=>g.id===request.id).label,'Test Android');
assert.equal((await listRequests()).body.pending.some(g=>g.id===request.id),false);
const denied=(await requestDevice(stranger)).body;
const deniedRequest=(await listRequests()).body.pending.find(x=>x.deviceCode===denied.deviceCode);
assert.equal((await decisions(deniedRequest.id,false)).body.status,'declined');
assert.equal((await pollDevice(stranger)).body.status,'declined');
assert.equal((await requestDevice(stranger)).body.status,'declined');
assert.equal((await decisions(deniedRequest.id,true)).status,409);
assert.equal((await call('GET','/api/tracks',null,stranger)).status,401);
const expiring=(await requestDevice(late)).body;
const expiredRequest=(await listRequests()).body.pending.find(x=>x.deviceCode===expiring.deviceCode);
sqlite.prepare("UPDATE wrld_access_requests SET expires_at=? WHERE profile_id=?").run(Date.now()-1,expiredRequest.id);
assert.equal((await pollDevice(late)).body.status,'expired');
assert.equal((await decisions(expiredRequest.id,true)).status,409);
assert.equal((await call('GET','/api/tracks',null,late)).status,401);
assert.equal((await call('POST','/api/invites/revoke',{profile:request.id})).status,200);
assert.equal((await pollDevice(device)).body.status,'revoked');
assert.equal((await requestDevice(device)).body.status,'revoked');
assert.equal((await decisions(request.id,true)).status,409);
assert.equal((await call('GET','/api/tracks',null,device)).status,401);
assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM wrld_guest_sync WHERE profile_id=?").get(request.id).n,1);
for(const letter of ['f','1','2']) assert.equal((await requestDevice('guest_'+letter.repeat(64))).status,200);
assert.equal((await requestDevice('guest_'+'3'.repeat(64))).status,429);
assert.equal((await call('GET','/api/tracks')).body.connectionRequests,true);
console.log('One-tap device requests: pending isolation, approval, private sync, decline, expiry, revocation, replay and request limits passed.');

// Backend ingest integration: generated container headers and zero-filled payloads only.
const files=new Map();
function addFixture(key,bytes,version="v1"){
 const item={key,size:bytes.length,version,uploaded:new Date("2026-02-01T00:00:00Z"),bytes};
 files.set(key,item);return item;
}
function testWav(){
 // PCM-format bytes are a zero-filled synthetic fixture, never played or returned to the user.
 const b=new Uint8Array(44+16000*2),dv=new DataView(b.buffer);
 for(const [at,s] of [[0,"RIFF"],[8,"WAVE"],[12,"fmt "],[36,"data"]])b.set(new TextEncoder().encode(s),at);
 for(const [at,v] of [[4,b.length-8],[16,16],[24,8000],[28,16000],[40,32000]])dv.setUint32(at,v,true);
 for(const [at,v] of [[20,1],[22,1],[32,2],[34,16]])dv.setUint16(at,v,true);
 return b;
}
function testMp3(){
 const frames=1000,b=new Uint8Array(frames*417);
 for(let n=0;n<frames;n++)b.set([255,251,144,0],n*417);
 return b;
}
const wav=addFixture("upload.wav",testWav());
const mp3=addFixture("headerless.mp3",testMp3());
let reads=0;
env.MUSIC_BUCKET={
 async list({limit=1000,startAfter=""}={}){const all=[track,...files.values()].filter(x=>x.key>startAfter).sort((a,b)=>a.key.localeCompare(b.key));return {objects:all.slice(0,limit),truncated:all.length>limit}},
 async head(key){return key===track.key?track:files.get(key)||null},
 async get(key,{range}){reads++;const item=files.get(key);if(!item)throw Error("unexpected fixture media read");
   const bytes=item.bytes.slice(range.offset,range.offset+range.length);
   return {...item,body:true,async arrayBuffer(){return bytes.buffer}};
 }
};
async function event(key){let ack=false,retry=false;await worker.queue({messages:[{body:{action:"PutObject",object:{key}},ack(){ack=true},retry(){retry=true}}]},env);assert.equal(ack,true);assert.equal(retry,false)}
async function cron(){let promise;await worker.scheduled({},env,{waitUntil(p){promise=p}});await promise}
await event(wav.key);
let tracks=(await call("GET","/api/tracks")).body.tracks;
assert.equal(tracks.find(t=>t.id===wav.key).durationMs,2000);
assert.equal(tracks.find(t=>t.id===wav.key).format,"wav");
const before=reads;await event(wav.key);assert.equal(reads,before,"Do not read audio a second time for a known object");
await cron(); // Discovers the pre-existing headerless MP3 without a new upload event.
assert.equal(sqlite.prepare("SELECT status FROM wrld_media_index WHERE track_key=?").get(mp3.key).status,"scanning");
await cron();await cron();await cron();
tracks=(await call("GET","/api/tracks")).body.tracks;
assert.equal(tracks.find(t=>t.id===mp3.key).durationMs,Math.round(1000*1152*1000/44100));
assert.equal(sqlite.prepare("SELECT status FROM wrld_media_index WHERE track_key=?").get(mp3.key).status,"ready");
const newer=addFixture(wav.key,testWav(),"v2");
assert.equal((await call("GET","/api/tracks")).body.tracks.find(t=>t.id===wav.key).durationMs,undefined);
await event(newer.key);
assert.equal((await call("GET","/api/tracks")).body.tracks.find(t=>t.id===wav.key).durationMs,2000);
assert.deepEqual((await call("GET","/api/sync")).body.data,data);
assert.equal((await call("GET","/api/tracks",null,"wrong")).status,401);
console.log("Backend upload events, old-library backfill, exact resumable frame counting, revision invalidation and no repeat media reads passed.");

// Synthetic Google ID tokens only: verify actual RSA signatures, one-time nonces,
// audience/issuer, owner migration, cross-device persistence and guest isolation.
assert.equal((await call('POST','/api/auth/google/challenge',null,'')).status,503);
env.GOOGLE_WEB_CLIENT_ID='123-demo.apps.googleusercontent.com';
env.GOOGLE_ANDROID_CLIENT_ID='123-android.apps.googleusercontent.com';
const kp=await crypto.subtle.generateKey({name:'RSASSA-PKCS1-v1_5',modulusLength:2048,publicExponent:new Uint8Array([1,0,1]),hash:'SHA-256'},true,['sign','verify']);
const jwk={...await crypto.subtle.exportKey('jwk',kp.publicKey),kid:'test-key',alg:'RS256',use:'sig'};
const oldFetch=globalThis.fetch;
let keyFetches=0;
globalThis.fetch=async (url,options)=>{keyFetches++;assert.equal(url,'https://www.googleapis.com/oauth2/v3/certs');assert.equal(options.redirect,'manual');return Response.json({keys:[jwk]},{headers:{'Cache-Control':'max-age=600'}})};
const enc=v=>Buffer.from(JSON.stringify(v)).toString('base64url');
const jwt=async(nonce,sub,overrides={})=>{
 const time=Math.floor(Date.now()/1000);
 const plain=enc({alg:'RS256',kid:jwk.kid})+'.'+enc({iss:'https://accounts.google.com',aud:env.GOOGLE_WEB_CLIENT_ID,azp:env.GOOGLE_ANDROID_CLIENT_ID,sub,nonce,iat:time,exp:time+3600,email:sub+'@example.test',email_verified:true,name:'Test '+sub,...overrides});
 return plain+'.'+Buffer.from(await crypto.subtle.sign('RSASSA-PKCS1-v1_5',kp.privateKey,new TextEncoder().encode(plain))).toString('base64url');
};
// No Authorization header for fresh accounts.
const google=async(path,body,token)=>{
 const r=await worker.fetch(new Request('https://wrld.test/api/auth/google/'+path,{method:'POST',headers:{...(token?{Authorization:'Bearer '+token}:{}),'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})}),env);
 return {status:r.status,body:await r.json()};
};
const challenge=async()=>{const c=await google('challenge');assert.equal(c.status,200);return c.body.nonce};
const signin=async(sub,token,overrides={})=>{const nonce=await challenge();return google('signin',{nonce,idToken:await jwt(nonce,sub,overrides)},token)};
const a=await signin('alice'),b=await signin('bob');
assert.equal(keyFetches,1,'Google signing keys should be fetched once and reused');
assert.equal(a.status,200);assert.equal(b.status,200);assert.equal(a.body.role,'guest');assert.match(a.body.token,/^gacct_[a-f0-9]{64}$/);
assert.equal((await call('PUT','/api/sync',{revision:0,data:guestData},a.body.token)).status,200);
assert.deepEqual((await call('GET','/api/sync',null,b.body.token)).body.data,empty);
const second=await signin('alice');
assert.notEqual(second.body.token,a.body.token);
assert.deepEqual((await call('GET','/api/sync',null,second.body.token)).body.data,guestData);
assert.equal((await call('GET','/api/connect/requests',null,a.body.token)).status,403);
const ownerGoogle=await signin('owner','test-secret');assert.equal(ownerGoogle.body.role,'owner');
assert.deepEqual((await call('GET','/api/sync',null,ownerGoogle.body.token)).body.data,data);
assert.equal((await signin('alice','test-secret')).status,409);
assert.equal((await signin('different-owner','test-secret')).status,409);
assert.equal((await signin('evil',null,{aud:'other-client'})).status,401);
assert.equal((await signin('evil',null,{email_verified:false})).status,401);
assert.equal((await signin('evil',null,{email_verified:'false'})).status,401);
assert.equal((await signin('string-email',null,{email_verified:'true'})).status,200);
assert.equal((await signin('evil',null,{azp:'other-client'})).status,401);
assert.equal((await signin('evil',null,{nonce:'wrong'})).status,401);
assert.equal((await signin('evil',null,{iss:'https://evil.test'})).status,401);
const nonce=await challenge(),idToken=await jwt(nonce,'replay');
assert.equal((await google('signin',{nonce,idToken:idToken.slice(0,-10)+'AAAAAAAAAA'})).status,401);
assert.equal((await google('signin',{nonce,idToken})).status,200);
assert.equal((await google('signin',{nonce,idToken})).status,410);
// Playback state is private to the authenticated profile, separate from old collections.
const pdev1="1".repeat(32),pdev2="2".repeat(32),pid1="r2_"+"a".repeat(24),pid2="r2_"+"b".repeat(24);
const playback=(payload,token=a.body.token)=>call("POST","/api/playback-sync",payload,token);
const snap={items:[pid1,pid2],index:0,positionMs:12345,repeat:"off",rolling:{remaining:[],postponed:[],recent:[]}};
const claim=(device,revision,data=snap)=>({action:"session",device,revision,claim:true,data});
assert.equal((await call("GET","/api/playback-sync",null,"wrong")).status,401);
assert.equal((await call("GET","/api/playback-sync",null,"test-secret")).status,403);
const active = (await playback(claim(pdev1,0,{...snap,playing:true,updatedAt:1}))).body.session;
assert.equal(active.revision,1);assert.equal(active.data.playing,true);assert.ok(active.data.updatedAt>1);
const follow=(await call("GET","/api/playback-sync",null,second.body.token)).body;
assert.equal(follow.session.data.playing,true);assert.ok(follow.serverTime>=active.data.updatedAt);
assert.equal((await call("GET","/api/playback-sync",null,b.body.token)).body.session.data,null);
const paused=(await playback(claim(pdev2,1,{...snap,index:1,playing:false}),second.body.token)).body.session;
assert.equal(paused.device,pdev2);assert.equal(paused.data.playing,false);
assert.equal((await playback({...claim(pdev1,2),claim:false})).status,409);
assert.equal((await playback(claim(pdev1,1))).status,409);
assert.equal((await playback(claim(pdev1,2,{...snap,items:["local-file"]}))).status,400);
assert.equal((await playback({action:"luck",device:pdev1,data:{enabled:true,multiplier:8.5}})).body.luck.data.multiplier,8.5);
assert.equal((await call("GET","/api/playback-sync",null,b.body.token)).body.luck.data,null);
assert.equal((await playback({action:"luck",device:pdev2,initialize:true,data:{enabled:false,multiplier:1}},second.body.token)).body.luck.data.multiplier,8.5);
assert.equal((await playback({action:"stats",device:pdev1,month:"2026-12",tracks:{[pid1]:6000}})).status,200);
assert.equal((await playback({action:"stats",device:pdev1,month:"2026-12",tracks:{[pid1]:6000}})).status,200);
assert.equal((await playback({action:"stats",device:pdev1,month:"2026-12",tracks:{[pid1]:3000}})).status,200);
assert.equal((await playback({action:"stats",device:pdev2,month:"2026-12",tracks:{[pid1]:4000,[pid2]:3000}})).status,200);
const monthly=(await call("GET","/api/playback-sync?month=2026-12",null,second.body.token)).body.report;
assert.equal(monthly.listeningMs,13000);assert.equal(monthly.trackCount,2);assert.equal(monthly.top[0].ms,10000);
assert.equal((await call("GET","/api/playback-sync?month=2026-12",null,b.body.token)).body.report.listeningMs,0);
assert.deepEqual((await call("GET","/api/sync")).body.data,data);
// Tags never share collection payloads or cross Google accounts.
const tagId="r2_"+"c".repeat(24),tagId2="r2_"+"d".repeat(24);
const writeTags=(mode,items,token=a.body.token)=>call("POST","/api/tags",{mode,items},token);
assert.equal((await call("GET","/api/tags",null,"test-secret")).status,403);
assert.equal((await call("GET","/api/tags",null,"wrong")).status,401);
assert.equal((await writeTags("auto",[{id:tagId,tags:["Hype","hype","Fast"]}])).status,200);
assert.deepEqual((await call("GET","/api/tags",null,second.body.token)).body.tags[tagId],{tags:["hype","Fast"],manual:false});
assert.deepEqual((await call("GET","/api/tags",null,b.body.token)).body.tags,{});
assert.equal((await writeTags("auto-refresh",[{id:tagId,tags:["Sad"]}])).status,200);
assert.deepEqual((await call("GET","/api/tags",null,a.body.token)).body.tags[tagId],{tags:["Sad"],manual:false});
assert.equal((await writeTags("manual",[{id:tagId,tags:["Chill"]}],second.body.token)).status,200);
assert.equal((await writeTags("auto",[{id:tagId,tags:["Fast"]},{id:tagId2,tags:["Dynamic"]}])).status,200);
assert.deepEqual((await call("GET","/api/tags",null,a.body.token)).body.tags[tagId],{tags:["Chill"],manual:true});
assert.equal((await writeTags("auto-refresh",[{id:tagId,tags:["Hype"]},{id:tagId2,tags:["Fast"]}])).status,200);
assert.deepEqual((await call("GET","/api/tags",null,a.body.token)).body.tags[tagId],{tags:["Chill"],manual:true});
assert.deepEqual((await call("GET","/api/tags",null,a.body.token)).body.tags[tagId2],{tags:["Fast"],manual:false});
assert.equal((await writeTags("manual",[{id:tagId,tags:[]}])).status,200);
assert.equal((await writeTags("auto-refresh",[{id:tagId,tags:["Hype"]}])).status,200);
assert.deepEqual((await call("GET","/api/tags",null,a.body.token)).body.tags[tagId],{tags:[],manual:true});
assert.equal((await writeTags("auto",[{id:"local-file",tags:["Chill"]}])).status,400);
assert.equal((await writeTags("manual",[{id:tagId,tags:["x".repeat(33)]}])).status,400);
assert.deepEqual((await call("GET","/api/sync",null,a.body.token)).body.data,guestData);
console.log("Song tags: Google isolation, manual edits, auto resume, validation and collection independence passed.");
await google('logout',null,a.body.token);
assert.equal((await call('GET','/api/sync',null,a.body.token)).status,401);
assert.deepEqual((await call('GET','/api/sync',null,second.body.token)).body.data,guestData);

// Standalone TV with synthetic Google account and in-memory database.
const tvRequest=(method,path,payload,cookie,origin='https://wrld.test',extra={})=>worker.fetch(new Request('https://wrld.test'+path,{method,headers:{...(cookie?{Cookie:cookie}:{}),...(method!=='GET'&&method!=='HEAD'?{Origin:origin,'Content-Type':'application/json'}:{}),...extra},...(payload?{body:JSON.stringify(payload)}:{})}),env);
const tvData=async(...args)=>{const r=await tvRequest(...args);return {status:r.status,body:await r.json(),cookie:r.headers.get('Set-Cookie')}};
assert.equal((await tvRequest('GET','/tv')).status,200);
assert.equal((await tvRequest('GET','/tv/starfield.js')).status,200);
assert.equal((await tvRequest('GET','/tv/api/tracks')).status,401);
assert.equal((await tvData('POST','/tv/pair/start',{},null,'https://evil.test')).status,403);
const pair=await tvData('POST','/tv/pair/start',{});
assert.equal(pair.status,200);assert.match(pair.body.code,/^[a-f0-9]{12}$/);
assert.match(pair.cookie,/HttpOnly/);assert.match(pair.cookie,/Secure/);assert.match(pair.cookie,/SameSite=Strict/);
const deviceCookie=pair.cookie.split(';')[0];
assert.equal((await tvData('GET','/tv/pair/status',null,deviceCookie)).body.ready,false);
assert.equal((await tvData('GET','/tv/api/tracks',null,deviceCookie)).status,401);
const pair2=await tvData('POST','/tv/pair/start',{});const cookie2=pair2.cookie.split(';')[0];
const tvChallenge=await tvData('POST','/tv/link/challenge',{});
assert.equal(tvChallenge.status,200);
const signData={code:pair.body.code,nonce:tvChallenge.body.nonce,idToken:await jwt(tvChallenge.body.nonce,'alice')};
assert.equal((await tvData('POST','/tv/link/finish',signData,null,'https://evil.test')).status,403);
const finish=await tvData('POST','/tv/link/finish',signData);
assert.equal(finish.status,200);assert.equal(finish.body.connected,true);assert.ok(!('token' in finish.body));
assert.equal((await tvData('POST','/tv/link/finish',signData)).status,410);
assert.equal((await tvData('GET','/tv/pair/status',null,deviceCookie)).body.ready,true);
assert.equal((await tvData('GET','/tv/pair/status',null,cookie2)).body.ready,false);
const tvCatalog=await tvData('GET','/tv/api/tracks',null,deviceCookie);assert.equal(tvCatalog.status,200);assert.ok(tvCatalog.body.tracks.length);assert.match(tvCatalog.body.tracks[0].id,/^r2_[a-f0-9]{24}$/);assert.match(tvCatalog.body.tracks[0].mediaPath,/^\/tv\/media\//);
const tvCollections=await tvData('GET','/tv/api/sync',null,deviceCookie);assert.equal(tvCollections.status,200);assert.deepEqual(tvCollections.body.data,guestData);
assert.equal((await tvData('PUT','/tv/api/sync',tvCollections.body,deviceCookie,'https://evil.test')).status,403);
assert.equal((await tvData('PUT','/tv/api/sync',tvCollections.body,deviceCookie)).status,200);
assert.equal((await tvRequest('HEAD',tvCatalog.body.tracks[0].mediaPath,null,deviceCookie,'https://wrld.test',{Range:'bytes=0-31'})).status,206);
assert.equal((await tvRequest('HEAD',tvCatalog.body.tracks[0].mediaPath,null,cookie2)).status,401);
assert.equal((await tvData('POST','/tv/pair/logout',{},deviceCookie)).status,200);
assert.equal((await tvData('GET','/tv/api/tracks',null,deviceCookie)).status,401);
assert.equal((await call('GET','/api/sync',null,second.body.token)).status,200);
console.log('TV pairing: signed Google account, HttpOnly cookie, isolation, replay, catalog, sync, range and logout passed.');

globalThis.fetch=oldFetch;
console.log('Google account profiles: real signature verification, owner linking, private sync across devices, invalid credentials, replay and logout passed.');
