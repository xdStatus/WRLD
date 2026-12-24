// WRLD Cloud Worker: private R2 audio, shared duration metadata and private profile sync.
// Existing bindings: MUSIC_BUCKET (R2), SYNC_DB (D1), WRLD_ACCESS_TOKEN (owner secret).
const AUDIO_TYPES = {mp3:"audio/mpeg",m4a:"audio/mp4",mp4:"audio/mp4",flac:"audio/flac",wav:"audio/wav",ogg:"audio/ogg",opus:"audio/ogg",aac:"audio/aac"};
const json=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{"Content-Type":"application/json","Cache-Control":"no-store","X-Content-Type-Options":"nosniff"}});
const error=(message,status)=>json({message},status);
const EMPTY={liked:[],playlists:[],history:[],listeningMs:0};
function validate(value){
  if(!value||typeof value!=="object"||Array.isArray(value))return null;
  const ids=v=>Array.isArray(v)&&v.length<=20000&&v.every(x=>typeof x==="string"&&x.length>0&&x.length<=2048);
  if(!ids(value.liked)||!ids(value.history)||value.history.length>500)return null;
  if(!Array.isArray(value.playlists)||value.playlists.length>500)return null;
  for(const p of value.playlists){
    if(!p||typeof p.id!=="string"||p.id.length>128||!p.id||typeof p.name!=="string"||p.name.length>200||!ids(p.ids))return null;
  }
  if(!Number.isSafeInteger(value.listeningMs)||value.listeningMs<0)return null;
  return {liked:[...new Set(value.liked)],playlists:value.playlists.map(p=>({id:p.id,name:p.name,ids:[...new Set(p.ids)]})),history:value.history.slice(0,500),listeningMs:value.listeningMs};
}

const CODE=/^[a-f0-9]{64}$/;
const GUEST=/^guest_[a-f0-9]{64}$/;
const PROFILE=/^[a-f0-9]{32}$/;
const INVITE_TTL=48*60*60*1000;
const maxDuration=86400000;
const validDuration=n=>Number.isSafeInteger(n)&&n>0&&n<maxDuration;
const validQuality=q=>q===1||q===2;
const hex=bytes=>Array.from(bytes,b=>b.toString(16).padStart(2,"0")).join("");
const random=n=>hex(crypto.getRandomValues(new Uint8Array(n)));
const hash=async s=>hex(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(s))));
const version=o=>String(o.version||o.etag||"")+":"+new Date(o.uploaded).toISOString();
const schema=new WeakSet();
async function ensure(db){
 if(!db)throw Error("Database missing");
 if(schema.has(db))return;
 await db.batch([
  db.prepare("CREATE TABLE IF NOT EXISTS wrld_durations (track_key TEXT PRIMARY KEY, object_version TEXT NOT NULL, size_bytes INTEGER NOT NULL, duration_ms INTEGER NOT NULL, quality INTEGER NOT NULL)"),
  db.prepare("CREATE TABLE IF NOT EXISTS wrld_invites (invite_hash TEXT PRIMARY KEY, profile_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, redeemed_hash TEXT, redeemed_at INTEGER, revoked_at INTEGER)"),
  db.prepare("CREATE TABLE IF NOT EXISTS wrld_guests (token_hash TEXT PRIMARY KEY, profile_id TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL, revoked_at INTEGER)"),
  db.prepare("CREATE TABLE IF NOT EXISTS wrld_guest_sync (profile_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, payload TEXT NOT NULL)")
 ]);
 schema.add(db);
}
async function body(request,limit){
 if(Number(request.headers.get("Content-Length")||0)>limit)throw Error("Body too large");
 // Read a bounded stream, including requests without a Content-Length.
 if(!request.body)throw Error("Missing body");
 const reader=request.body.getReader(),decoder=new TextDecoder();let total=0,text="";
 try{
  while(true){const {done,value}=await reader.read();if(done)break;total+=value.byteLength;
   if(total>limit){await reader.cancel();throw Error("Body too large")}text+=decoder.decode(value,{stream:true})}
  return JSON.parse(text+decoder.decode());
 }finally{reader.releaseLock()}
}
async function auth(request,env){
 const value=request.headers.get("Authorization")||"";
 if(value===`Bearer ${env.WRLD_ACCESS_TOKEN}`)return {owner:true,profile:"owner"};
 const token=value.startsWith("Bearer ")?value.slice(7):"";
 if(!GUEST.test(token)||!env.SYNC_DB)return null;
 try{
  const row=await env.SYNC_DB.prepare("SELECT profile_id FROM wrld_guests WHERE token_hash = ? AND revoked_at IS NULL").bind(await hash(token)).first();
  return row&&PROFILE.test(row.profile_id)?{owner:false,profile:row.profile_id}:null;
 }catch{return null}
}
async function redeem(request,env){
 if(request.method!=="POST")return error("Method not allowed",405);
 let incoming;try{incoming=await body(request,1024)}catch{return error("Invalid invitation",400)}
 if(!CODE.test(incoming?.code||"")||!GUEST.test(incoming?.credential||""))return error("Invalid invitation",400);
 if(!env.SYNC_DB)return error("Invitations unavailable",503);
 try{
  await ensure(env.SYNC_DB);
  const db=env.SYNC_DB,codeHash=await hash(incoming.code),credentialHash=await hash(incoming.credential),now=Date.now();
  // A single transaction claims the invitation; retrying with the same device
  // credential is safe, but a second device cannot claim the same code.
  await db.batch([
   db.prepare("UPDATE wrld_invites SET redeemed_hash = ?, redeemed_at = ? WHERE invite_hash = ? AND expires_at > ? AND revoked_at IS NULL AND redeemed_hash IS NULL").bind(credentialHash,now,codeHash,now),
   db.prepare("INSERT OR IGNORE INTO wrld_guests (token_hash,profile_id,created_at) SELECT ?,profile_id,? FROM wrld_invites WHERE invite_hash = ? AND redeemed_hash = ? AND expires_at > ? AND revoked_at IS NULL").bind(credentialHash,now,codeHash,credentialHash,now)
  ]);
  const row=await db.prepare("SELECT g.profile_id FROM wrld_guests g JOIN wrld_invites i ON i.profile_id = g.profile_id WHERE i.invite_hash = ? AND i.redeemed_hash = ? AND i.expires_at > ? AND i.revoked_at IS NULL AND g.token_hash = ? AND g.revoked_at IS NULL").bind(codeHash,credentialHash,now,credentialHash).first();
  return row?json({role:"guest",profile:row.profile_id}):error("Invitation expired, used or revoked",410);
 }catch{return error("Invitation service unavailable",503)}
}
async function invites(request,env,path,identity){
 if(!identity.owner)return error("Owner access required",403);
 if(!env.SYNC_DB)return error("Invitations unavailable",503);
 try{
  const db=env.SYNC_DB;await ensure(db);
  const now=Date.now();
  if(path==="/api/invites"&&request.method==="POST"){
   const code=random(32),profile=random(16),expires=now+INVITE_TTL;
   await db.prepare("INSERT INTO wrld_invites (invite_hash,profile_id,created_at,expires_at) VALUES (?,?,?,?)").bind(await hash(code),profile,now,expires).run();
   return json({code,profile,expiresAt:expires});
  }
  if(path==="/api/invites"&&request.method==="GET"){
   const result=await db.prepare("SELECT profile_id,created_at,expires_at,redeemed_at,revoked_at FROM wrld_invites ORDER BY created_at DESC LIMIT 200").all();
   return json({guests:(result.results||[]).map(x=>({id:x.profile_id,createdAt:x.created_at,expiresAt:x.expires_at,redeemedAt:x.redeemed_at||0,revokedAt:x.revoked_at||0}))});
  }
  if(path==="/api/invites/revoke"&&request.method==="POST"){
   let incoming;try{incoming=await body(request,1024)}catch{return error("Invalid profile",400)}
   if(!PROFILE.test(incoming?.profile||""))return error("Invalid profile",400);
   await db.batch([
    db.prepare("UPDATE wrld_invites SET revoked_at = ? WHERE profile_id = ? AND revoked_at IS NULL").bind(now,incoming.profile),
    db.prepare("UPDATE wrld_guests SET revoked_at = ? WHERE profile_id = ? AND revoked_at IS NULL").bind(now,incoming.profile)
   ]);
   return json({revoked:true});
  }
  return error("Method not allowed",405);
 }catch{return error("Invitation service unavailable",503)}
}
async function sync(request,env,identity){
 if(!env.SYNC_DB)return error("Sync database is not configured",503);
 if(request.method!=="GET"&&request.method!=="PUT")return error("Method not allowed",405);
 try{
  const db=env.SYNC_DB,owner=identity.owner,profile=identity.profile;
  if(!owner)await ensure(db);
  const read=()=>owner?db.prepare("SELECT revision, payload FROM sync_state WHERE id = 1").first():
   db.prepare("SELECT revision,payload FROM wrld_guest_sync WHERE profile_id = ?").bind(profile).first();
  if(request.method==="GET"){
   const row=await read();
   return json({revision:row?.revision??0,data:row?JSON.parse(row.payload):EMPTY});
  }
  let incoming;try{incoming=await body(request,2_000_000)}catch{return error("Invalid sync data",400)}
  const data=validate(incoming?.data);
  if(!data||!Number.isSafeInteger(incoming.revision)||incoming.revision<0)return error("Invalid sync data or revision",400);
  const payload=JSON.stringify(data);
  const result=owner?await db.prepare("UPDATE sync_state SET revision = revision + 1, payload = ? WHERE id = 1 AND revision = ?").bind(payload,incoming.revision).run():
   await db.prepare("UPDATE wrld_guest_sync SET revision = revision + 1, payload = ? WHERE profile_id = ? AND revision = ?").bind(payload,profile,incoming.revision).run();
  if(result.meta.changes===1)return json({revision:incoming.revision+1,data});
  if(incoming.revision===0){
   const inserted=owner?await db.prepare("INSERT OR IGNORE INTO sync_state (id,revision,payload) VALUES (1,1,?)").bind(payload).run():
    await db.prepare("INSERT OR IGNORE INTO wrld_guest_sync (profile_id,revision,payload) VALUES (?,1,?)").bind(profile,payload).run();
   if(inserted.meta.changes===1)return json({revision:1,data});
  }
  const current=await read();
  return json({message:"Sync conflict: refresh and merge before retrying",revision:current?.revision??0,data:current?JSON.parse(current.payload):EMPTY},409);
 }catch{return error("Sync database request failed",503)}
}
async function writeDurations(request,env){
 if(request.method!=="POST")return error("Method not allowed",405);
 if(!env.SYNC_DB)return error("Duration index unavailable",503);
 let incoming;try{incoming=await body(request,100_000)}catch{return error("Invalid duration data",400)}
 const items=incoming?.items;
 if(!Array.isArray(items)||items.length<1||items.length>20)return error("Expected one to twenty durations",400);
 const seen=new Set();
 for(const item of items){
  if(!item||typeof item.key!=="string"||item.key.length<1||item.key.length>2048||!AUDIO_TYPES[item.key.split(".").pop().toLowerCase()]||
    typeof item.revision!=="string"||item.revision.length<1||item.revision.length>256||!Number.isSafeInteger(item.size)||item.size<1||
    !validDuration(item.durationMs)||!validQuality(item.quality)||seen.has(item.key))return error("Invalid duration record",400);
  seen.add(item.key);
 }
 try{
  const db=env.SYNC_DB;await ensure(db);
  const verified=[];
  for(const item of items){
   const object=await env.MUSIC_BUCKET.head(item.key);
   if(object&&object.size===item.size&&version(object)===item.revision)verified.push(item);
  }
  if(verified.length){
   await db.batch(verified.map(item=>db.prepare("INSERT INTO wrld_durations (track_key,object_version,size_bytes,duration_ms,quality) VALUES (?,?,?,?,?) ON CONFLICT(track_key) DO UPDATE SET object_version=excluded.object_version,size_bytes=excluded.size_bytes,duration_ms=excluded.duration_ms,quality=excluded.quality WHERE wrld_durations.object_version != excluded.object_version OR wrld_durations.size_bytes != excluded.size_bytes OR excluded.quality > wrld_durations.quality").bind(item.key,item.revision,item.size,item.durationMs,item.quality)));
  }
  // Return canonical accepted durations; a less reliable upload cannot replace
  // a previously measured length for the same version of the song.
  const rows=verified.length?await db.prepare("SELECT track_key,duration_ms,quality FROM wrld_durations WHERE track_key IN ("+verified.map(()=>"?").join(",")+")").bind(...verified.map(x=>x.key)).all():{results:[]};
  return json({stored:(rows.results||[]).map(row=>({key:row.track_key,durationMs:row.duration_ms,quality:row.quality})),rejected:items.filter(x=>!verified.some(v=>v.key===x.key)).map(x=>x.key)});
 }catch{return error("Duration index unavailable",503)}
}
async function catalog(env,identity){
 let durationStore=false;const cache=new Map();
 if(env.SYNC_DB)try{
  await ensure(env.SYNC_DB);
  const rows=await env.SYNC_DB.prepare("SELECT track_key,object_version,size_bytes,duration_ms,quality FROM wrld_durations LIMIT 20000").all();
  for(const row of rows.results||[])cache.set(row.track_key,row);
  durationStore=true;
 }catch{} // The catalog remains available even when D1 is temporarily unavailable.
 const songs=[];let cursor;
 do{
  const page=await env.MUSIC_BUCKET.list({limit:1000,...(cursor?{cursor}:{})});
  for(const item of page.objects){
   const ext=item.key.split(".").pop().toLowerCase();if(!AUDIO_TYPES[ext])continue;
   const revision=version(item),saved=cache.get(item.key);
   const track={id:item.key,title:item.key.split("/").pop().replace(/\.[^.]+$/,""),artist:"Juice WRLD",size:item.size,modified:item.uploaded,revision,streamPath:"/api/stream/"+encodeURIComponent(item.key)};
   if(saved&&saved.object_version===revision&&saved.size_bytes===item.size&&validDuration(saved.duration_ms)&&validQuality(saved.quality)){
    track.durationMs=saved.duration_ms;track.durationQuality=saved.quality;
   }
   songs.push(track);
  }
  cursor=page.truncated?page.cursor:undefined;
 }while(cursor&&songs.length<10000);
 return json({count:songs.length,tracks:songs,durationStore,accessRole:identity.owner?"owner":"guest",inviteSupport:durationStore&&identity.owner});
}
const publicHeaders={"Cache-Control":"no-store","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff","Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"};
export default {
 async fetch(request,env){
  if(!env.WRLD_ACCESS_TOKEN||!env.MUSIC_BUCKET)return error("Cloud is not configured",503);
  const url=new URL(request.url),method=request.method;
  if(url.pathname==="/.well-known/assetlinks.json"&&method==="GET")
   return json([{relation:["delegate_permission/common.handle_all_urls"],target:{namespace:"android_app",package_name:"com.wrld.player",sha256_cert_fingerprints:["CC:95:7C:40:B3:BD:AD:40:73:95:42:A2:6E:F4:E0:4D:46:92:A2:22:65:B6:7B:10:3B:89:A5:37:D2:AE:ED:5A"]}}]);
  if(url.pathname.startsWith("/join/")&&method==="GET"){
   const code=url.pathname.slice(6);
   if(!CODE.test(code))return error("Invalid invitation",404);
   return new Response('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Join WRLD</title><style>body{background:#101012;color:#eee;font:16px system-ui;padding:36px;line-height:1.5}a{display:inline-block;background:#eee;color:#111;padding:12px 22px;border-radius:9px;text-decoration:none;font-weight:600}</style><h1>Join WRLD</h1><p>Install WRLD, then open your private invitation. The invitation is one-time and expires after 48 hours.</p><a href="wrld://join/'+code+'">Open WRLD</a>',{headers:{...publicHeaders,"Content-Type":"text/html; charset=utf-8"}});
  }
  if(url.pathname==="/api/invite/redeem")return redeem(request,env);
  const identity=await auth(request,env);if(!identity)return error("Unauthorized",401);
  if(url.pathname==="/api/sync")return sync(request,env,identity);
  if(url.pathname==="/api/invites"||url.pathname==="/api/invites/revoke")return invites(request,env,url.pathname,identity);
  if(url.pathname==="/api/durations")return writeDurations(request,env);
  if(method!=="GET"&&method!=="HEAD")return error("Method not allowed",405);
  if(url.pathname==="/api/tracks")return catalog(env,identity);
    if(url.pathname.startsWith("/api/stream/")){
      let key;
      try{key=decodeURIComponent(url.pathname.slice("/api/stream/".length))}catch{return error("Invalid song",400)}
      const extension=key.split(".").pop().toLowerCase();
      if(!AUDIO_TYPES[extension])return error("Unsupported audio type",400);
      const info=await env.MUSIC_BUCKET.head(key);
      if(!info)return error("Song not found",404);
      const size=info.size,range=request.headers.get("Range");
      let start=0,end=size-1,partial=false;
      if(range){
        const match=/^bytes=(\d*)-(\d*)$/.exec(range);
        if(!match||(!match[1]&&!match[2]))return new Response(null,{status:416,headers:{"Content-Range":`bytes */${size}`}});
        partial=true;
        if(match[1]){start=Number(match[1]);end=match[2]?Math.min(Number(match[2]),size-1):size-1}
        else start=Math.max(0,size-Number(match[2]));
        if(start>end||start>=size)return new Response(null,{status:416,headers:{"Content-Range":`bytes */${size}`}});
      }
      const length=end-start+1;
      const song=method==="HEAD"?null:await env.MUSIC_BUCKET.get(key,{range:{offset:start,length}});
      if(method!=="HEAD"&&!song)return error("Song not found",404);
      const headers=new Headers({"Content-Type":AUDIO_TYPES[extension],"Accept-Ranges":"bytes","Content-Length":String(length),"Cache-Control":"private, no-store","X-Content-Type-Options":"nosniff"});
      if(partial)headers.set("Content-Range",`bytes ${start}-${end}/${size}`);
      return new Response(song?.body??null,{status:partial?206:200,headers});
    }

  return error("Not found",404);
 }
};
