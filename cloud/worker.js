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
// Google Sign-In: public OAuth client IDs only; no client secret or owner key is
// provided to the app. Google subjects, not email addresses, identify profiles.
const GOOGLE_SESSION=/^gacct_[a-f0-9]{64}$/;
const OAUTH_ID=/^[a-zA-Z0-9_-]{1,160}\.apps\.googleusercontent\.com$/;
const googleSchema=new WeakSet();
async function ensureGoogle(db){
 if(googleSchema.has(db))return;
 await ensure(db);
 await db.batch([
  db.prepare("CREATE TABLE IF NOT EXISTS wrld_google_accounts (subject_hash TEXT PRIMARY KEY, profile_id TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, email TEXT NOT NULL, updated_at INTEGER NOT NULL)"),
  db.prepare("CREATE TABLE IF NOT EXISTS wrld_google_sessions (token_hash TEXT PRIMARY KEY, subject_hash TEXT NOT NULL, expires_at INTEGER NOT NULL)"),
  db.prepare("CREATE TABLE IF NOT EXISTS wrld_google_challenges (nonce_hash TEXT PRIMARY KEY, origin_hash TEXT NOT NULL, expires_at INTEGER NOT NULL, consumed_at INTEGER)"),
  db.prepare("CREATE INDEX IF NOT EXISTS wrld_google_challenges_origin ON wrld_google_challenges (origin_hash, expires_at)"),
  db.prepare("CREATE INDEX IF NOT EXISTS wrld_google_sessions_expiry ON wrld_google_sessions (expires_at)")
 ]);
 googleSchema.add(db);
}
function googleEnabled(env){return OAUTH_ID.test(env.GOOGLE_WEB_CLIENT_ID||"")&&OAUTH_ID.test(env.GOOGLE_ANDROID_CLIENT_ID||"")&&!!env.SYNC_DB}
let googleKeys={keys:[],until:0,lastAttempt:0};
let googleKeysLoading=null;
const b64url=value=>{
 if(!/^[A-Za-z0-9_-]+$/.test(value))throw Error("Invalid encoding");
 return Uint8Array.from(atob(value.replace(/-/g,"+").replace(/_/g,"/")+"=".repeat((4-value.length%4)%4)),c=>c.charCodeAt(0));
};
async function refreshGoogleKeys(force=false){
 const now=Date.now();
 if(!force&&googleKeys.until>now&&googleKeys.keys.length)return true;
 if(!googleKeysLoading&&now-googleKeys.lastAttempt>=60_000){
  googleKeys.lastAttempt=now;
  googleKeysLoading=(async()=>{
   try{
    // Manual redirect handling also works on older Worker compatibility dates.
    // Accept only a successful response from the fixed Google HTTPS endpoint.
    const r=await fetch("https://www.googleapis.com/oauth2/v3/certs",{redirect:"manual"});
    if(!r.ok){console.warn("WRLD_GOOGLE_KEYS_HTTP:"+r.status);return;}
    const value=await r.json();
    const keys=Array.isArray(value.keys)?value.keys.filter(k=>k&&k.kty==="RSA"&&typeof k.kid==="string"&&typeof k.n==="string"&&typeof k.e==="string"&&(!k.alg||k.alg==="RS256")&&(!k.use||k.use==="sig")):[];
    if(!keys.length){console.warn("WRLD_GOOGLE_KEYS_INVALID");return;}
    const ttl=Math.max(60,Math.min(86400,Number(/max-age=(\d+)/.exec(r.headers.get("Cache-Control")||"")?.[1]||300)));
    googleKeys={keys,until:Date.now()+ttl*1000,lastAttempt:now};
    console.log("WRLD_GOOGLE_KEYS_READY");
   }catch{console.warn("WRLD_GOOGLE_KEYS_FETCH_FAILED");}
  })().finally(()=>{googleKeysLoading=null});
 }
 if(googleKeysLoading)await googleKeysLoading;
 return googleKeys.until>Date.now()&&googleKeys.keys.length>0;
}
async function googleKey(kid){
 const lookup=()=>googleKeys.until>Date.now()?googleKeys.keys.find(k=>k.kid===kid):null;
 const cached=lookup();if(cached)return cached;
 if(!await refreshGoogleKeys(true))throw Error("Google signing keys unavailable");
 return lookup();
}
// Log only fixed diagnostic codes. Do not log JWTs, claims, email, subject,
// credentials, nonce, or IP addresses. The challenge guarantees fresh sign-in.
function googleReject(reason){
 console.warn("WRLD_GOOGLE_REJECT:"+reason);
 return null;
}
async function verifiedGoogle(token,nonce,env){
 if(typeof token!=="string"||token.length>12000)return googleReject("token_format");
 try{
  const parts=token.split(".");if(parts.length!==3)return googleReject("token_format");
  const decode=s=>JSON.parse(new TextDecoder().decode(b64url(s)));
  const [header,claims]=parts.slice(0,2).map(decode),now=Math.floor(Date.now()/1000);
  if(header.alg!=="RS256"||typeof header.kid!=="string"||header.kid.length>200)return googleReject("algorithm");
  if(!["accounts.google.com","https://accounts.google.com"].includes(claims.iss))return googleReject("issuer");
  if(claims.aud!==env.GOOGLE_WEB_CLIENT_ID)return googleReject("audience");
  if(claims.azp!==undefined&&![env.GOOGLE_WEB_CLIENT_ID,env.GOOGLE_ANDROID_CLIENT_ID].includes(claims.azp))return googleReject("presenter");
  if(!Number.isSafeInteger(claims.exp)||claims.exp<=now)return googleReject("expired_token");
  if(!Number.isSafeInteger(claims.iat)||claims.iat>now+300||claims.iat>=claims.exp)return googleReject("issued_at");
  if(claims.nonce!==nonce)return googleReject("nonce");
  if(typeof claims.sub!=="string"||!claims.sub||claims.sub.length>255)return googleReject("subject");
  // Google's OpenID documentation shows both JSON true and "true". Accept
  // only these exact verified values, never false or other truthy values.
  if((claims.email_verified!==true&&claims.email_verified!=="true")||typeof claims.email!=="string"||!claims.email||claims.email.length>320)return googleReject("email");
  let jwk;try{jwk=await googleKey(header.kid)}catch{return googleReject("signing_keys_unavailable")}
  if(!jwk)return googleReject("signing_key_missing");
  let key;try{key=await crypto.subtle.importKey("jwk",jwk,{name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"},false,["verify"])}catch{return googleReject("signing_key_import")}
  if(!await crypto.subtle.verify("RSASSA-PKCS1-v1_5",key,b64url(parts[2]),new TextEncoder().encode(parts[0]+"."+parts[1])))return googleReject("signature");
  return {subject:await hash("google:"+claims.sub),email:claims.email,name:typeof claims.name==="string"?claims.name.slice(0,200):""};
 }catch{return googleReject("token_decode")}
}
async function googleAuth(request,env,path){
 if(!googleEnabled(env))return error("Google Sign-In is not configured yet",503);
 if(request.method!=="POST")return error("Method not allowed",405);
 try{
  const db=env.SYNC_DB,now=Date.now();await ensureGoogle(db);
  if(path==="/api/auth/google/challenge"){
   const origin=await hash(request.headers.get("CF-Connecting-IP")||"unknown");
   await db.prepare("DELETE FROM wrld_google_challenges WHERE expires_at <= ?").bind(now).run();
   const count=await db.prepare("SELECT COUNT(*) AS total FROM wrld_google_challenges WHERE origin_hash=? AND expires_at>?").bind(origin,now).first();
   if(count.total>=60)return error("Too many sign-in attempts",429);
   if(!await refreshGoogleKeys())return error("Google signing keys temporarily unavailable",503);
   const nonce=random(32);
   await db.prepare("INSERT INTO wrld_google_challenges (nonce_hash,origin_hash,expires_at) VALUES (?,?,?)").bind(await hash(nonce),origin,now+300000).run();
   return json({clientId:env.GOOGLE_WEB_CLIENT_ID,nonce});
  }
  let incoming;try{incoming=await body(request,16000)}catch{return error("Invalid sign-in",400)}
  if(!CODE.test(incoming?.nonce||""))return error("Invalid sign-in",400);
  const nonceHash=await hash(incoming.nonce);
  const challenge=await db.prepare("SELECT expires_at,consumed_at FROM wrld_google_challenges WHERE nonce_hash=?").bind(nonceHash).first();
  if(!challenge||challenge.expires_at<=now||challenge.consumed_at!==null)return error("Sign-in expired; try again",410);
  const account=await verifiedGoogle(incoming.idToken,incoming.nonce,env);
  if(!account)return error("Google identity could not be verified",401);
  const consumed=await db.prepare("UPDATE wrld_google_challenges SET consumed_at=? WHERE nonce_hash=? AND consumed_at IS NULL AND expires_at>?").bind(Date.now(),nonceHash,Date.now()).run();
  if(consumed.meta.changes!==1)return error("Sign-in expired; try again",410);
  // Only a currently authenticated legacy credential may link an existing
  // profile. Unique constraints protect against conflicting/racing links.
  let legacy=null;
  if(request.headers.has("Authorization")){
   const token=(request.headers.get("Authorization")||"").slice(7);
   if(GOOGLE_SESSION.test(token))return error("Sign out before switching accounts",409);
   legacy=await auth(request,env);
   if(!legacy){googleReject("legacy_credential");return error("Existing connection could not be verified",401);}
  }
  const existing=await db.prepare("SELECT profile_id FROM wrld_google_accounts WHERE subject_hash=?").bind(account.subject).first();
  if(legacy&&existing&&existing.profile_id!==legacy.profile)return error("Google account is already linked to another profile",409);
  const profile=existing?.profile_id||legacy?.profile||random(16);
  await db.prepare("INSERT OR IGNORE INTO wrld_google_accounts (subject_hash,profile_id,display_name,email,updated_at) VALUES (?,?,?,?,?)").bind(account.subject,profile,account.name,account.email,now).run();
  const linked=await db.prepare("SELECT profile_id FROM wrld_google_accounts WHERE subject_hash=?").bind(account.subject).first();
  if(!linked||(legacy&&linked.profile_id!==legacy.profile))return error("Profile is already linked to another Google account",409);
  // If a simultaneous new-account sign-in won, use its existing profile.
  const token="gacct_"+random(32);
  await db.batch([
   db.prepare("UPDATE wrld_google_accounts SET display_name=?,email=?,updated_at=? WHERE subject_hash=?").bind(account.name,account.email,now,account.subject),
   db.prepare("DELETE FROM wrld_google_sessions WHERE expires_at<=?").bind(now),
   db.prepare("INSERT INTO wrld_google_sessions (token_hash,subject_hash,expires_at) VALUES (?,?,?)").bind(await hash(token),account.subject,now+180*86400000)
  ]);
  return json({token,name:account.name,email:account.email,role:linked.profile_id==="owner"?"owner":"guest"});
 }catch{return error("Google sign-in service unavailable",503)}
}

async function auth(request,env){
 const value=request.headers.get("Authorization")||"";
 if(value===`Bearer ${env.WRLD_ACCESS_TOKEN}`)return {owner:true,profile:"owner"};
 const token=value.startsWith("Bearer ")?value.slice(7):"";
 if(!env.SYNC_DB)return null;
 if(GOOGLE_SESSION.test(token)){
  try{
   await ensureGoogle(env.SYNC_DB);
   const row=await env.SYNC_DB.prepare("SELECT a.profile_id FROM wrld_google_sessions s JOIN wrld_google_accounts a ON a.subject_hash=s.subject_hash WHERE s.token_hash=? AND s.expires_at>?").bind(await hash(token),Date.now()).first();
   return row&&(row.profile_id==="owner"||PROFILE.test(row.profile_id))?{owner:row.profile_id==="owner",profile:row.profile_id}:null;
  }catch{return null}
 }
 if(!GUEST.test(token))return null;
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
// One-tap device connection: a device creates its own high-entropy credential.
// The credential has NO library access until the existing owner approves it.
const accessSchema=new WeakSet();
async function ensureAccess(db){
 if(accessSchema.has(db))return;
 await ensure(db);
 await db.batch([
  db.prepare("CREATE TABLE IF NOT EXISTS wrld_access_requests (token_hash TEXT PRIMARY KEY, profile_id TEXT NOT NULL UNIQUE, label TEXT NOT NULL, origin_hash TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, status TEXT NOT NULL)"),
  db.prepare("CREATE INDEX IF NOT EXISTS wrld_access_origin_idx ON wrld_access_requests(origin_hash,created_at)"),
  db.prepare("CREATE INDEX IF NOT EXISTS wrld_access_pending_idx ON wrld_access_requests(status,expires_at)")
 ]);
 accessSchema.add(db);
}
const connectionCode=id=>id.slice(0,8).toUpperCase();
async function connectDevice(request,env){
 if(request.method!=="GET"&&request.method!=="POST")return error("Method not allowed",405);
 if(!env.SYNC_DB)return error("Connection service unavailable",503);
 const token=(request.headers.get("Authorization")||"").replace(/^Bearer /,"");
 if(!GUEST.test(token))return error("Invalid device credential",400);
 try{
  const db=env.SYNC_DB,now=Date.now(),key=await hash(token);
  await ensureAccess(db);
  const guest=await db.prepare("SELECT profile_id,revoked_at FROM wrld_guests WHERE token_hash=?").bind(key).first();
  if(guest)return guest.revoked_at!=null?json({status:"revoked"}):json({status:"approved",role:"guest",profile:guest.profile_id});
  const lookup=()=>db.prepare("SELECT profile_id,label,created_at,expires_at,status FROM wrld_access_requests WHERE token_hash=?").bind(key).first();
  let row=await lookup();
  if(!row&&request.method==="POST"){
   let incoming;try{incoming=await body(request,1024)}catch{return error("Invalid device request",400)}
   const label=typeof incoming?.label==="string"?incoming.label.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g,"").trim().slice(0,80):"";
   if(!label)return error("Device label required",400);
   // The edge supplies this IP. Persist only a server-secret salted hash, never the raw address.
   const origin=await hash(env.WRLD_ACCESS_TOKEN+"|"+(request.headers.get("CF-Connecting-IP")||"unknown"));
   // Bounds for unauthenticated requests. Do not delete active or approved profiles.
   await db.batch([
    db.prepare("DELETE FROM wrld_access_requests WHERE status IN ('pending','declined') AND expires_at < ?").bind(now-7*86400000),
    db.prepare("INSERT OR IGNORE INTO wrld_access_requests(token_hash,profile_id,label,origin_hash,created_at,expires_at,status) SELECT ?,?,?,?,?,?,'pending' WHERE (SELECT COUNT(*) FROM wrld_access_requests WHERE status='pending' AND expires_at>?)<100 AND (SELECT COUNT(*) FROM wrld_access_requests WHERE origin_hash=? AND created_at>?)<6").bind(key,random(16),label,origin,now,now+INVITE_TTL,now,origin,now-15*60*1000)
   ]);
   row=await lookup();
   if(!row)return error("Too many connection requests; try again later",429);
  }
  if(!row)return json({status:"not_requested"});
  if(row.status==="declined")return json({status:"declined"});
  if(row.expires_at<=now)return json({status:"expired"});
  // Never claim approval merely from a request record; only wrld_guests authorizes playback.
  if(row.status!=="pending")return json({status:"revoked"});
  return json({status:"pending",deviceCode:connectionCode(row.profile_id),expiresAt:row.expires_at});
 }catch{return error("Connection service unavailable",503)}
}
async function manageConnections(request,env,path,identity){
 if(!identity.owner)return error("Owner access required",403);
 if(!env.SYNC_DB)return error("Connection service unavailable",503);
 try{
  const db=env.SYNC_DB,now=Date.now();await ensureAccess(db);
  if(path==="/api/connect/requests"&&request.method==="GET"){
   const pending=await db.prepare("SELECT profile_id,label,created_at,expires_at FROM wrld_access_requests WHERE status='pending' AND expires_at>? ORDER BY created_at DESC LIMIT 100").bind(now).all();
   const guests=await db.prepare("SELECT g.profile_id,g.created_at,g.revoked_at,r.label FROM wrld_guests g LEFT JOIN wrld_access_requests r ON r.profile_id=g.profile_id ORDER BY g.created_at DESC LIMIT 200").all();
   return json({
    pending:pending.results.map(r=>({id:r.profile_id,label:r.label,deviceCode:connectionCode(r.profile_id),createdAt:r.created_at,expiresAt:r.expires_at})),
    guests:guests.results.map(g=>({id:g.profile_id,label:g.label||"Existing guest",deviceCode:g.label?connectionCode(g.profile_id):"",createdAt:g.created_at,revokedAt:g.revoked_at||0}))
   });
  }
  if(path==="/api/connect/decision"&&request.method==="POST"){
   let incoming;try{incoming=await body(request,1024)}catch{return error("Invalid decision",400)}
   if(!PROFILE.test(incoming?.profile||"")||typeof incoming.approve!=="boolean")return error("Invalid decision",400);
   const id=incoming.profile;
   if(!incoming.approve){
    const changed=await db.prepare("UPDATE wrld_access_requests SET status='declined' WHERE profile_id=? AND status='pending' AND expires_at>?").bind(id,now).run();
    return changed.meta.changes===1?json({status:"declined"}):error("Request is no longer pending",409);
   }
   // Atomically grant exactly the requesting device a separate guest profile.
   const [changed]=await db.batch([
    db.prepare("UPDATE wrld_access_requests SET status='approved' WHERE profile_id=? AND status='pending' AND expires_at>?").bind(id,now),
    db.prepare("INSERT OR IGNORE INTO wrld_guests(token_hash,profile_id,created_at) SELECT token_hash,profile_id,? FROM wrld_access_requests WHERE profile_id=? AND status='approved' AND expires_at>?").bind(now,id,now)
   ]);
   const guest=await db.prepare("SELECT profile_id FROM wrld_guests WHERE profile_id=? AND revoked_at IS NULL").bind(id).first();
   if(guest)return json({status:"approved"});
   return error(changed.meta.changes?"Could not grant device access":"Request is no longer pending",409);
  }
  return error("Method not allowed",405);
 }catch{return error("Connection service unavailable",503)}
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
// Playback is deliberately separate from /api/sync: old clients can update
// likes and playlists without ever deleting the new playback or statistics state.
const PLAYBACK_DEVICE=/^[a-f0-9]{32}$/;
const PLAYBACK_TRACK=/^r2_[a-f0-9]{24}$/;
const PLAYBACK_MONTH=/^20\d{2}-(0[1-9]|1[0-2])$/;
const playbackSchema=new WeakSet();
async function ensurePlayback(db){
 if(playbackSchema.has(db))return;
 await db.batch([
  db.prepare("CREATE TABLE IF NOT EXISTS wrld_playback_session(profile_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, device_id TEXT NOT NULL, payload TEXT NOT NULL)"),
  db.prepare("CREATE TABLE IF NOT EXISTS wrld_playback_luck(profile_id TEXT PRIMARY KEY, revision INTEGER NOT NULL, payload TEXT NOT NULL)"),
  db.prepare("CREATE TABLE IF NOT EXISTS wrld_playback_stats(profile_id TEXT NOT NULL, device_id TEXT NOT NULL, month TEXT NOT NULL, revision INTEGER NOT NULL, total_ms INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(profile_id,device_id,month))")
 ]);
 playbackSchema.add(db);
}
const playbackIds=v=>Array.isArray(v)&&v.length<=20000&&v.every(id=>typeof id==="string"&&PLAYBACK_TRACK.test(id));
function validatePlaybackSession(v){
 if(!v||!playbackIds(v.items)||!v.items.length||!Number.isInteger(v.index)||v.index<0||v.index>=v.items.length||!Number.isSafeInteger(v.positionMs)||v.positionMs<0||v.positionMs>86400000||!["off","one","all"].includes(v.repeat))return null;
 let rolling=null;
 if(v.rolling!=null){
  const r=v.rolling;
  if(!playbackIds(r.remaining)||!playbackIds(r.postponed)||!playbackIds(r.recent)||r.recent.length>50||v.items.length+r.remaining.length+r.postponed.length>20000)return null;
  rolling={remaining:[...new Set(r.remaining)],postponed:r.postponed,recent:[...new Set(r.recent)]};
 }
 return {items:v.items,index:v.index,positionMs:v.positionMs,repeat:v.repeat,rolling,playing:v.playing===true};
}
function validatePlaybackLuck(v){
 return v&&typeof v.enabled==="boolean"&&Number.isFinite(v.multiplier)&&v.multiplier>=1&&v.multiplier<=10&&Number.isInteger(v.multiplier*2)?{enabled:v.enabled,multiplier:v.multiplier}:null;
}
function validatePlaybackStats(v){
 if(!v||typeof v!=="object"||Array.isArray(v)||Object.keys(v).length>20000)return null;
 let total=0;
 for(const [id,ms] of Object.entries(v)){
  if(!PLAYBACK_TRACK.test(id)||!Number.isSafeInteger(ms)||ms<0||ms>2678400000)return null;
  total+=ms;
 }
 return total<=2678400000?v:null;
}
async function playbackSync(request,env,identity,url){
 if(!env.SYNC_DB)return error("Playback sync unavailable",503);
 if(!["GET","POST"].includes(request.method))return error("Method not allowed",405);
 try{
  const db=env.SYNC_DB,profile=identity.profile;
  await ensurePlayback(db);
  const readSession=async()=>{const r=await db.prepare("SELECT revision,device_id,payload FROM wrld_playback_session WHERE profile_id=?").bind(profile).first();return r?{revision:r.revision,device:r.device_id,data:JSON.parse(r.payload)}:{revision:0,device:"",data:null}};
  const readLuck=async()=>{const r=await db.prepare("SELECT revision,payload FROM wrld_playback_luck WHERE profile_id=?").bind(profile).first();return r?{revision:r.revision,data:JSON.parse(r.payload)}:{revision:0,data:null}};
  if(request.method==="GET"){
   const month=url.searchParams.get("month");
   const result={session:await readSession(),luck:await readLuck(),serverTime:Date.now()};
   if(month!==null){
    if(!PLAYBACK_MONTH.test(month))return error("Invalid month",400);
    const rows=await db.prepare("SELECT payload FROM wrld_playback_stats WHERE profile_id=? AND month=?").bind(profile,month).all();
    const tracks={};
    for(const row of rows.results)for(const [id,ms] of Object.entries(JSON.parse(row.payload)))tracks[id]=(tracks[id]||0)+ms;
    const ranked=Object.entries(tracks).filter(([,ms])=>ms>0).sort((a,b)=>b[1]-a[1]);
    const lifetime=await db.prepare("SELECT SUM(total_ms) AS total FROM wrld_playback_stats WHERE profile_id=?").bind(profile).first();
    result.report={month,listeningMs:ranked.reduce((n,[,ms])=>n+ms,0),trackCount:ranked.length,top:ranked.slice(0,5).map(([id,ms])=>({id,ms})),lifetimeMs:lifetime?.total||0};
   }
   return json(result);
  }
  let input;try{input=await body(request,1_500_000)}catch{return error("Invalid playback data",400)}
  if(!input||!PLAYBACK_DEVICE.test(input.device||""))return error("Invalid device",400);
  if(input.action==="session"){
   const data=validatePlaybackSession(input.data);
   if(!data||!Number.isSafeInteger(input.revision)||input.revision<0||typeof input.claim!=="boolean")return error("Invalid playback session",400);
   const current=await readSession();
   if(current.revision!==input.revision||(!input.claim&&current.device!==input.device))return json({session:current,conflict:true},409);
   // Server-stamped activity lease: idle followers stop polling once stale.
   data.updatedAt=Date.now();
   const payload=JSON.stringify(data);
   const write=current.revision===0
    ?await db.prepare("INSERT OR IGNORE INTO wrld_playback_session(profile_id,revision,device_id,payload) VALUES (?,1,?,?)").bind(profile,input.device,payload).run()
    :await db.prepare("UPDATE wrld_playback_session SET revision=revision+1,device_id=?,payload=? WHERE profile_id=? AND revision=?").bind(input.device,payload,profile,current.revision).run();
   if(write.meta.changes!==1)return json({session:await readSession(),conflict:true},409);
   return json({session:{revision:current.revision+1,device:input.device,data}});
  }
  if(input.action==="luck"){
   const data=validatePlaybackLuck(input.data);if(!data)return error("Invalid luck settings",400);
   if(input.initialize===true)
    await db.prepare("INSERT OR IGNORE INTO wrld_playback_luck(profile_id,revision,payload) VALUES (?,1,?)").bind(profile,JSON.stringify(data)).run();
   else await db.prepare("INSERT INTO wrld_playback_luck(profile_id,revision,payload) VALUES (?,1,?) ON CONFLICT(profile_id) DO UPDATE SET revision=revision+1,payload=excluded.payload").bind(profile,JSON.stringify(data)).run();
   return json({luck:await readLuck()});
  }
  if(input.action==="stats"){
   const incoming=validatePlaybackStats(input.tracks);
   if(!incoming||!PLAYBACK_MONTH.test(input.month||""))return error("Invalid listening statistics",400);
   const read=()=>db.prepare("SELECT revision,payload FROM wrld_playback_stats WHERE profile_id=? AND device_id=? AND month=?").bind(profile,input.device,input.month).first();
   // Each installation reports its own cumulative monthly counters. Max per
   // track makes retries idempotent and cannot double-count another device.
   for(let i=0;i<4;i++){
    const old=await read(),merged=old?JSON.parse(old.payload):{};
    for(const [id,ms] of Object.entries(incoming))merged[id]=Math.max(merged[id]||0,ms);
    if(!validatePlaybackStats(merged))return error("Monthly statistics limit exceeded",400);
    const total=Object.values(merged).reduce((n,ms)=>n+ms,0),payload=JSON.stringify(merged);
    if(old&&payload===old.payload)return json({ok:true});
    const result=old?await db.prepare("UPDATE wrld_playback_stats SET revision=revision+1,total_ms=?,payload=? WHERE profile_id=? AND device_id=? AND month=? AND revision=?").bind(total,payload,profile,input.device,input.month,old.revision).run()
    :await db.prepare("INSERT OR IGNORE INTO wrld_playback_stats(profile_id,device_id,month,revision,total_ms,payload) VALUES (?,?,?,1,?,?)").bind(profile,input.device,input.month,total,payload).run();
    if(result.meta.changes===1)return json({ok:true});
   }
   return error("Statistics changed; retry",409);
  }
  return error("Invalid playback action",400);
 }catch{return error("Playback sync unavailable",503)}
}
// Song tags are per-Google-profile and independent of the legacy collections snapshot.
const tagSchema=new WeakSet();
async function ensureTags(db){
 if(tagSchema.has(db))return;
 await db.prepare("CREATE TABLE IF NOT EXISTS wrld_song_tags(profile_id TEXT NOT NULL,track_id TEXT NOT NULL,tags TEXT NOT NULL,manual INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(profile_id,track_id))").run();
 tagSchema.add(db);
}
function validateSongTags(tags){
 if(!Array.isArray(tags)||tags.length>8)return null;
 const unique=new Map();
 for(const item of tags){
  if(typeof item!=="string")return null;
  const name=item.trim();
  if(!name||name.length>32||/[\x00-\x1f\x7f]/.test(name))return null;
  unique.set(name.toLowerCase(),name);
 }
 return [...unique.values()];
}
// Private, user-derived timestamped lyrics. No public catalog or cross-account access.
function validateLyrics(lines){
 if(!Array.isArray(lines)||lines.length>500)return null;
 let last=-1;const clean=[];
 for(const row of lines){
  if(!row||!Number.isSafeInteger(row.start)||!Number.isSafeInteger(row.end)||row.start<0||row.start<last||row.end<=row.start||row.end>1200000||typeof row.text!=="string")return null;
  const text=row.text.trim();if(!text||text.length>300||/[\u0000-\u001f]/.test(text))return null;
  clean.push({start:row.start,end:row.end,text});last=row.start;
 }
 return new TextEncoder().encode(JSON.stringify(clean)).length<=178976?clean:null;
}
async function songLyrics(request,env,identity,url){
 if(!env.SYNC_DB)return error("Lyrics sync unavailable",503);
 if(!["GET","POST","DELETE"].includes(request.method))return error("Method not allowed",405);
 const id=url.searchParams.get("id")||"";
 const reset=request.method==="DELETE"||(request.method==="POST"&&url.searchParams.get("action")==="clear-generated");
 if(reset?id!=="" : !PLAYBACK_TRACK.test(id))return error("Invalid song ID",400);
 const profile=identity.profile,db=env.SYNC_DB;
 try{
  await db.prepare("CREATE TABLE IF NOT EXISTS wrld_song_lyrics (profile_id TEXT NOT NULL, track_id TEXT NOT NULL, lines TEXT NOT NULL, manual INTEGER NOT NULL, PRIMARY KEY(profile_id,track_id))").run();
  if(reset){
   if(request.method==="POST"){
    let input;try{input=await body(request,1024)}catch{return error("Invalid reset request",400)}
    if(input?.confirm!=="clear-generated")return error("Invalid reset request",400);
   }
   await ensureTags(db);
   const [lyrics,tags]=await db.batch([
    db.prepare("DELETE FROM wrld_song_lyrics WHERE profile_id=? AND manual=0").bind(profile),
    db.prepare("DELETE FROM wrld_song_tags WHERE profile_id=? AND manual=0").bind(profile)
   ]);
   return json({cleared:true,lyrics:lyrics.meta.changes,tags:tags.meta.changes});
  }
  if(request.method==="POST"){
   let input;try{input=await body(request,180000)}catch{return error("Invalid lyrics",400)}
   const lines=validateLyrics(input?.lines);
   if(lines===null||typeof input?.manual!=="boolean")return error("Invalid lyrics",400);
   await db.prepare("INSERT INTO wrld_song_lyrics(profile_id,track_id,lines,manual) SELECT ?,?,?,? WHERE (SELECT COUNT(*) FROM wrld_song_lyrics WHERE profile_id=?)<5000 OR EXISTS(SELECT 1 FROM wrld_song_lyrics WHERE profile_id=? AND track_id=?) ON CONFLICT(profile_id,track_id) DO UPDATE SET lines=excluded.lines,manual=excluded.manual WHERE excluded.manual=1 OR wrld_song_lyrics.manual=0")
    .bind(profile,id,JSON.stringify(lines),input.manual?1:0,profile,profile,id).run();
  }
  const row=await db.prepare("SELECT lines,manual FROM wrld_song_lyrics WHERE profile_id=? AND track_id=?").bind(profile,id).first();
  if(!row&&request.method==="POST")return error("Lyrics storage limit reached",409);
  return json({lyrics:row?{lines:JSON.parse(row.lines),manual:!!row.manual}:null});
 }catch{return error("Lyrics sync unavailable",503)}
}
async function songTags(request,env,identity){
 if(!env.SYNC_DB)return error("Song tags unavailable",503);
 if(!["GET","POST"].includes(request.method))return error("Method not allowed",405);
 try{
  const db=env.SYNC_DB,profile=identity.profile;
  await ensureTags(db);
  if(request.method==="GET"){
   const rows=await db.prepare("SELECT track_id,tags,manual FROM wrld_song_tags WHERE profile_id=? LIMIT 5001").bind(profile).all();
   if(rows.results.length>5000)return error("Song tag limit exceeded",409);
   return json({tags:Object.fromEntries(rows.results.map(r=>[r.track_id,{tags:JSON.parse(r.tags),manual:!!r.manual}]))});
  }
  let input;try{input=await body(request,48_000)}catch{return error("Invalid song tags",400)}
  const refresh=input?.mode==="auto-refresh",automatic=input?.mode==="auto"||refresh;
  if(!automatic&&input?.mode!=="manual")return error("Invalid tag edit mode",400);
  if(!Array.isArray(input.items)||input.items.length<1||input.items.length>(automatic?20:1))return error("Invalid tag batch",400);
  const items=[];
  for(const item of input.items){
   const tags=validateSongTags(item?.tags);
   if(typeof item?.id!=="string"||!PLAYBACK_TRACK.test(item.id)||tags===null)return error("Invalid song tags",400);
   items.push({id:item.id,tags});
  }
  const count=await db.prepare("SELECT COUNT(*) AS n FROM wrld_song_tags WHERE profile_id=?").bind(profile).first();
  if((count?.n||0)>5000)return error("Song tag limit exceeded",409);
  const sql=refresh
   ?"INSERT INTO wrld_song_tags(profile_id,track_id,tags,manual) SELECT ?,?,?,0 WHERE (SELECT COUNT(*) FROM wrld_song_tags WHERE profile_id=?)<5000 OR EXISTS(SELECT 1 FROM wrld_song_tags WHERE profile_id=? AND track_id=?) ON CONFLICT(profile_id,track_id) DO UPDATE SET tags=excluded.tags WHERE wrld_song_tags.manual=0"
   :automatic
   ?"INSERT OR IGNORE INTO wrld_song_tags(profile_id,track_id,tags,manual) SELECT ?,?,?,0 WHERE (SELECT COUNT(*) FROM wrld_song_tags WHERE profile_id=?)<5000"
   :"INSERT INTO wrld_song_tags(profile_id,track_id,tags,manual) SELECT ?,?,?,1 WHERE (SELECT COUNT(*) FROM wrld_song_tags WHERE profile_id=?)<5000 OR EXISTS(SELECT 1 FROM wrld_song_tags WHERE profile_id=? AND track_id=?) ON CONFLICT(profile_id,track_id) DO UPDATE SET tags=excluded.tags,manual=1";
  const writes=items.map(item=>automatic&&!refresh?db.prepare(sql).bind(profile,item.id,JSON.stringify(item.tags),profile):db.prepare(sql).bind(profile,item.id,JSON.stringify(item.tags),profile,profile,item.id));
  await db.batch(writes);
  return json({ok:true});
 }catch{return error("Song tags unavailable",503)}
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
   const track={id:item.key,title:item.key.split("/").pop().replace(/\.[^.]+$/,""),artist:"Juice WRLD",size:item.size,modified:item.uploaded,revision,fileName:item.key.split("/").pop(),format:ext,streamPath:"/api/stream/"+encodeURIComponent(item.key)};
   if(saved&&saved.object_version===revision&&saved.size_bytes===item.size&&validDuration(saved.duration_ms)&&validQuality(saved.quality)){
    track.durationMs=saved.duration_ms;track.durationQuality=saved.quality;
   }
   songs.push(track);
  }
  cursor=page.truncated?page.cursor:undefined;
 }while(cursor&&songs.length<10000);
 return json({count:songs.length,tracks:songs,durationStore,automaticMetadata:true,connectionRequests:durationStore&&identity.owner,accessRole:identity.owner?"owner":"guest",inviteSupport:durationStore&&identity.owner});
}

// Background ingestion: bounded container/header reads only, always from the private R2 binding.
// No device, external service, audio decoding, or additional upload is needed.
const MEDIA_PAGE = 75, MEDIA_STEPS = 3, SCAN_BYTES = 262144;
const mediaSchema = new WeakSet();
async function ensureMedia(db) {
  if (mediaSchema.has(db)) return;
  await ensure(db);
  await db.batch([
    db.prepare("CREATE TABLE IF NOT EXISTS wrld_media_index (track_key TEXT PRIMARY KEY, object_version TEXT NOT NULL, size_bytes INTEGER NOT NULL, status TEXT NOT NULL, retry_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, payload TEXT NOT NULL)"),
    db.prepare("CREATE TABLE IF NOT EXISTS wrld_media_cursor (id INTEGER PRIMARY KEY, last_key TEXT NOT NULL)")
  ]);
  mediaSchema.add(db);
}
const sameObject=(row,o)=>row&&row.object_version===version(o)&&row.size_bytes===o.size;
const extOf=key=>key.split(".").pop().toLowerCase();
const number=(b,i,n,little=false)=>{let v=0;for(let k=0;k<n;k++)v=v*256+b[i+(little?n-1-k:k)];return v};
const tag=(b,i,s)=>i>=0&&i+s.length<=b.length&&s.split("").every((c,j)=>b[i+j]===c.charCodeAt(0));
const ms=(samples,rate)=>{const d=Math.round(samples*1000/rate);return validDuration(d)?d:0};
const good=(durationMs,extra={})=>durationMs?{durationMs, ...extra}:null;
async function mediaRead(bucket,o,at,count) {
  if(!Number.isSafeInteger(at)||at<0||at>=o.size||count<1)return new Uint8Array();
  const length=Math.min(count,o.size-at);
  const data=await bucket.get(o.key,{range:{offset:at,length}});
  if(!data||!data.body||version(data)!==version(o)||data.size!==o.size)throw Error("Object changed during indexing");
  const bytes=new Uint8Array(await data.arrayBuffer());
  if(bytes.length!==length)throw Error("Incomplete metadata range");
  return bytes;
}
function reader(bucket,o) {
  let calls=0,bytes=0;const saved=[];
  return async(at,n)=>{
    if(at<0||at>=o.size||n<1)return new Uint8Array();
    n=Math.min(n,o.size-at);
    const hit=saved.find(x=>x.at<=at&&at+n<=x.at+x.bytes.length);
    if(hit)return hit.bytes.subarray(at-hit.at,at-hit.at+n);
    const length=Math.min(o.size-at,Math.max(n,4096));
    if(++calls>16||(bytes+=length)>262144) return new Uint8Array();
    const value=await mediaRead(bucket,o,at,length);saved.push({at,bytes:value});
    return value.subarray(0,n);
  };
}
const rate1=[0,32,40,48,56,64,80,96,112,128,160,192,224,256,320,0];
const rate2=[0,8,16,24,32,40,48,56,64,80,96,112,128,144,160,0];
const aacRates=[96000,88200,64000,48000,44100,32000,24000,22050,16000,12000,11025,8000,7350];
function mp3Frame(b,i){
  if(i+4>b.length||b[i]!==255||(b[i+1]&224)!==224)return null;
  const v=(b[i+1]>>3)&3,layer=(b[i+1]>>1)&3,index=b[i+2]>>4,f=(b[i+2]>>2)&3;
  if(v===1||layer!==1||!index||index===15||f===3)return null;
  const rate=[44100,48000,32000][f]/(v===3?1:v===2?2:4),bitrate=(v===3?rate1:rate2)[index],channels=(b[i+3]>>6)===3?1:2;
  return {rate,v,channels,samples:v===3?1152:576,length:Math.floor((v===3?144000:72000)*bitrate/rate)+((b[i+2]>>1)&1),side:v===3?(channels===1?17:32):(channels===1?9:17),crc:(b[i+1]&1)?0:2};
}
function aacFrame(b,i){
  if(i+7>b.length||b[i]!==255||(b[i+1]&246)!==240)return null;
  const rate=aacRates[(b[i+2]>>2)&15],length=((b[i+3]&3)<<11)|(b[i+4]<<3)|(b[i+5]>>5);
  if(!rate||length<(b[i+1]&1?7:9))return null;
  return {rate,v:0,channels:((b[i+2]&1)<<2)|(b[i+3]>>6),length,samples:1024*((b[i+6]&3)+1)};
}
const sameFrame=(a,b)=>a&&b&&a.rate===b.rate&&a.v===b.v;
function firstFrame(b,parse){
  for(let i=0;i+7<b.length;i++){
    if(b[i]!==255)continue;
    const a=parse(b,i);if(!a)continue;
    const c=parse(b,i+a.length);
    if(sameFrame(a,c)&&sameFrame(a,parse(b,i+a.length+c.length)))return {at:i,frame:a};
  }
  return null;
}
async function inspectMedia(bucket,o){
  const read=reader(bucket,o),ext=extOf(o.key);
  let start=0;
  for(let i=0;i<3;i++){
    const h=await read(start,10);if(h.length<10||!tag(h,0,"ID3")||h.slice(6,10).some(x=>x>127))break;
    start+=10+h[6]*2097152+h[7]*16384+h[8]*128+h[9]+(h[3]===4&&(h[5]&16)?10:0);
  }
  if(start>=o.size)return null;
  const head=await read(start,16384);
  if(tag(head,0,"fLaC")&&head.length>=42&&(head[4]&127)===0&&number(head,5,3)===34){
    const rate=number(head,18,3)>>4,samples=(head[21]&15)*4294967296+number(head,22,4);
    return good(ms(samples,rate),{format:"flac",sampleRate:rate,channels:((head[20]>>1)&7)+1});
  }
  if(tag(head,0,"OggS")&&head.length>=28){
    const serial=number(head,14,4,true),packet=27+head[26],opus=tag(head,packet,"OpusHead"),vorbis=tag(head,packet,"\u0001vorbis");
    const rate=opus&&packet+19<=head.length?48000:vorbis&&packet+16<=head.length?number(head,packet+12,4,true):0;
    if(!rate)return null;
    const pre=opus?number(head,packet+10,2,true):0,tailAt=Math.max(start,o.size-65536),tail=await read(tailAt,o.size-tailAt);
    let eos=-1,lastSerial=-1;
    for(let i=tail.indexOf(79);i>=0&&i+27<=tail.length;i=tail.indexOf(79,i+1)){
      if(!tag(tail,i,"OggS")||tail[i+4]!==0)continue;
      const count=tail[i+26];if(i+27+count>tail.length)continue;
      let payload=0;for(let j=0;j<count;j++)payload+=tail[i+27+j];
      if(i+27+count+payload>tail.length)continue;
      if(tail[i+5]&4){lastSerial=number(tail,i+14,4,true);eos=number(tail,i+6,8,true)}
    }
    return lastSerial===serial&&eos>=pre&&Number.isSafeInteger(eos)?good(ms(eos-pre,rate),{format:opus?"opus":"vorbis",sampleRate:rate,channels:opus?head[packet+9]:head[packet+11]}):null;
  }
  if(tag(head,0,"RIFF")&&tag(head,8,"WAVE")){
    let at=start+12,byteRate=0,dataBytes=0,rate=0,channels=0;
    for(let i=0;i<48;i++){
      const h=await read(at,8);if(h.length!==8)break;
      const len=number(h,4,4,true),p=at+8;if(len>o.size-p)break;
      if(tag(h,0,"fmt ")&&len>=16){const fmt=await read(p,16);if(fmt.length!==16||![1,3].includes(number(fmt,0,2,true)))return null;channels=number(fmt,2,2,true);rate=number(fmt,4,4,true);byteRate=number(fmt,8,4,true)}
      else if(tag(h,0,"data"))dataBytes=len;
      if(byteRate&&dataBytes)return good(ms(dataBytes,byteRate),{format:"wav",sampleRate:rate,channels});
      at=p+len+(len&1);
    }
    return null;
  }
  if(tag(head,4,"ftyp")||["m4a","mp4"].includes(ext)){
    async function box(at,limit){
      const h=await read(at,16);if(h.length<8)return null;
      let size=number(h,0,4),header=8;
      if(size===1){if(h.length<16)return null;size=number(h,8,8);header=16}
      else if(size===0)size=limit-at;
      if(!Number.isSafeInteger(size)||size<header||size>limit-at)return null;
      return {name:String.fromCharCode(...h.slice(4,8)),payload:at+header,end:at+size};
    }
    let at=start;
    for(let i=0;i<48&&at<o.size;i++){
      const b=await box(at,o.size);if(!b)return null;
      if(b.name==="moov"){
        let child=b.payload;
        for(let j=0;j<48&&child<b.end;j++){
          const c=await box(child,b.end);if(!c)return null;
          if(c.name==="mvhd"){
            const x=await read(c.payload,Math.min(32,c.end-c.payload));
            const d=x[0]===0&&x.length>=20?ms(number(x,16,4),number(x,12,4)):x[0]===1&&x.length>=32?ms(number(x,24,8),number(x,20,4)):0;
            return good(d,{format:ext});
          }child=c.end;
        }
        return null;
      }at=b.end;
    }
    return null;
  }
  const parse=ext==="aac"?aacFrame:mp3Frame;
  if(!["mp3","aac"].includes(ext)&&head[0]!==255)return null;
  const found=firstFrame(head,parse);if(!found)return null;
  const {frame,at}=found,format=ext==="aac"?"aac":"mp3";
  const extra={format,sampleRate:frame.rate,channels:frame.channels};
  if(format==="mp3"){
    const x=at+4+frame.crc+frame.side,v=at+36;
    if(x+12<=head.length&&(tag(head,x,"Xing")||tag(head,x,"Info"))&&(number(head,x+4,4)&1)){
      const result=good(ms(number(head,x+8,4)*frame.samples,frame.rate),extra);if(result)return result;
    }
    if(v+18<=head.length&&tag(head,v,"VBRI")){
      const result=good(ms(number(head,v+14,4)*frame.samples,frame.rate),extra);if(result)return result;
    }
  }
  // Headerless MP3 and ADTS AAC: count frames in small, resumable byte windows.
  // This is exact even for variable-bitrate files; no bitrate/size guessing.
  let end=o.size;
  const tail=await read(Math.max(start,end-256),Math.min(256,end-start));
  if(tail.length>=128&&tag(tail,tail.length-128,"TAG"))end-=128;
  if(end>=32){const footer=await read(end-32,32);if(tag(footer,0,"APETAGEX")){const size=number(footer,12,4,true);if(size>=32&&size<=end-start)end-=size}}
  if(end<=start+at)return null;
  return {...extra,scan:true,offset:start+at,end,samples:0,v:frame.v};
}
async function continueFrames(bucket,o,state){
  if(!state.scan||!Number.isSafeInteger(state.offset)||!Number.isSafeInteger(state.end)||state.offset<0||state.end>o.size||state.offset>=state.end)return null;
  const parse=state.format==="aac"?aacFrame:mp3Frame,chunk=await mediaRead(bucket,o,state.offset,Math.min(SCAN_BYTES+7,state.end-state.offset));
  let pos=0,samples=state.samples;
  // Leave enough bytes for the next frame header; resume from its exact position.
  const limit=Math.min(SCAN_BYTES,chunk.length);
  while(pos<limit&&state.offset+pos<state.end){
    const frame=parse(chunk,pos);
    if(!frame){if(chunk.length-pos<7&&state.offset+chunk.length<state.end)break;return null}
    if(frame.rate!==state.sampleRate||frame.v!==state.v||state.offset+pos+frame.length>state.end)return null;
    pos+=frame.length;samples+=frame.samples;
    if(!Number.isSafeInteger(samples)||samples*1000/state.sampleRate>=maxDuration)return null;
  }
  if(!pos)return null;
  const offset=state.offset+pos;
  return offset===state.end?good(ms(samples,state.sampleRate),{format:state.format,sampleRate:state.sampleRate,channels:state.channels}):{...state,offset,samples};
}
async function mediaJob(db,key){return db.prepare("SELECT track_key,object_version,size_bytes,status,retry_at,updated_at,payload FROM wrld_media_index WHERE track_key=?").bind(key).first()}
async function knownLength(db,key){return db.prepare("SELECT track_key,object_version,size_bytes,duration_ms,quality FROM wrld_durations WHERE track_key=?").bind(key).first()}
async function indexMedia(env,o,saved,job){
  if(!o||!AUDIO_TYPES[extOf(o.key)]||!o.size)return false;
  const db=env.SYNC_DB;
  if(saved===undefined)saved=await knownLength(db,o.key);
  if(sameObject(saved,o)&&validDuration(saved.duration_ms))return false;
  if(job===undefined)job=await mediaJob(db,o.key);
  if(sameObject(job,o)&&job.status==="unsupported"&&job.retry_at>Date.now())return false;
  const state=sameObject(job,o)&&job.status==="scanning"?JSON.parse(job.payload):null;
  const result=state?await continueFrames(env.MUSIC_BUCKET,o,state):await inspectMedia(env.MUSIC_BUCKET,o);
  const current=await env.MUSIC_BUCKET.head(o.key);
  if(!current||version(current)!==version(o)||current.size!==o.size)return false;
  const now=Date.now(),status=result?.scan?"scanning":validDuration(result?.durationMs)?"ready":"unsupported";
  const meta=result||{format:extOf(o.key)};
  const record=db.prepare("INSERT INTO wrld_media_index (track_key,object_version,size_bytes,status,retry_at,updated_at,payload) VALUES (?,?,?,?,?,?,?) ON CONFLICT(track_key) DO UPDATE SET object_version=excluded.object_version,size_bytes=excluded.size_bytes,status=excluded.status,retry_at=excluded.retry_at,updated_at=excluded.updated_at,payload=excluded.payload").bind(o.key,version(o),o.size,status,status==="unsupported"?now+7*86400000:0,now,JSON.stringify(meta));
  if(status==="ready"){
    await db.batch([record,db.prepare("INSERT INTO wrld_durations (track_key,object_version,size_bytes,duration_ms,quality) VALUES (?,?,?,?,2) ON CONFLICT(track_key) DO UPDATE SET object_version=excluded.object_version,size_bytes=excluded.size_bytes,duration_ms=excluded.duration_ms,quality=excluded.quality WHERE wrld_durations.object_version!=excluded.object_version OR wrld_durations.size_bytes!=excluded.size_bytes OR wrld_durations.quality<2").bind(o.key,version(o),o.size,result.durationMs)]);
  } else await record.run();
  return true;
}
async function runMediaIndex(env){
  if(!env.SYNC_DB||!env.MUSIC_BUCKET)return;
  const db=env.SYNC_DB;await ensureMedia(db);
  // Resume one incomplete frame scan fairly before discovering new versions.
  const pending=await db.prepare("SELECT track_key,object_version,size_bytes,status,retry_at,updated_at,payload FROM wrld_media_index WHERE status='scanning' ORDER BY updated_at LIMIT 1").first();
  if(pending){
    try{const o=await env.MUSIC_BUCKET.head(pending.track_key);if(o&&sameObject(pending,o)){const changed=await indexMedia(env,o,undefined,pending);if(!changed)await db.prepare("UPDATE wrld_media_index SET status='superseded' WHERE track_key=? AND object_version=? AND status='scanning'").bind(pending.track_key,pending.object_version).run()}
      else await db.prepare("UPDATE wrld_media_index SET status='superseded' WHERE track_key=? AND object_version=? AND status='scanning'").bind(pending.track_key,pending.object_version).run();
    }catch(e){console.warn("WRLD media continuation will retry");await db.prepare("UPDATE wrld_media_index SET updated_at=? WHERE track_key=? AND object_version=?").bind(Date.now(),pending.track_key,pending.object_version).run()}
  }
  const cursor=(await db.prepare("SELECT last_key FROM wrld_media_cursor WHERE id=1").first())?.last_key||"";
  const page=await env.MUSIC_BUCKET.list({limit:MEDIA_PAGE,...(cursor?{startAfter:cursor}:{})});
  if(!page.objects.length){await db.prepare("INSERT INTO wrld_media_cursor (id,last_key) VALUES (1,'') ON CONFLICT(id) DO UPDATE SET last_key=''").run();return}
  const objects=page.objects,keys=objects.map(x=>x.key),slots=keys.map(()=>"?").join(",");
  const rows=await db.batch([
    db.prepare("SELECT track_key,object_version,size_bytes,duration_ms,quality FROM wrld_durations WHERE track_key IN ("+slots+")").bind(...keys),
    db.prepare("SELECT track_key,object_version,size_bytes,status,retry_at,updated_at,payload FROM wrld_media_index WHERE track_key IN ("+slots+")").bind(...keys)
  ]);
  const lengths=new Map(rows[0].results.map(x=>[x.track_key,x])),jobs=new Map(rows[1].results.map(x=>[x.track_key,x]));
  let cursorNext=cursor,processed=0;
  for(const o of objects){
    const stored=lengths.get(o.key),job=jobs.get(o.key);
    if(AUDIO_TYPES[extOf(o.key)]&&o.size&&!(sameObject(stored,o)&&validDuration(stored.duration_ms))&&!(sameObject(job,o)&&(job.status==="scanning"||(job.status==="unsupported"&&job.retry_at>Date.now())))){
      if(processed>=MEDIA_STEPS)break;
      processed++;
      try{await indexMedia(env,o,stored||null,job||null)}catch{console.warn("WRLD media discovery will retry")}
    }
    cursorNext=o.key;
  }
  if(cursorNext===objects[objects.length-1].key&&!page.truncated)cursorNext="";
  await db.prepare("INSERT INTO wrld_media_cursor (id,last_key) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET last_key=excluded.last_key").bind(cursorNext).run();
}
async function consumeMediaEvents(batch,env){
  await ensureMedia(env.SYNC_DB);
  for(const message of batch.messages){
    try{
      const key=message.body?.object?.key;
      // Only read the current object in our own bound private bucket. Ignore removal events.
      if(typeof key==="string"&&key.length<=2048&&AUDIO_TYPES[extOf(key)]){
        const obj=await env.MUSIC_BUCKET.head(key);
        if(obj)await indexMedia(env,obj);
      }
      message.ack();
    }catch{message.retry()}
  }
}

const publicHeaders={"Cache-Control":"no-store","Referrer-Policy":"no-referrer","X-Content-Type-Options":"nosniff","Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"};
export default {
 async scheduled(_controller,env,ctx){ctx.waitUntil(runMediaIndex(env))},
 async queue(batch,env){await consumeMediaEvents(batch,env)},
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
  if(url.pathname==="/api/auth/google/challenge"||url.pathname==="/api/auth/google/signin")return googleAuth(request,env,url.pathname);
  if(url.pathname==="/api/auth/google/logout"){
   if(method!=="POST")return error("Method not allowed",405);
   const token=(request.headers.get("Authorization")||"").slice(7);
   if(!GOOGLE_SESSION.test(token)||!env.SYNC_DB)return error("Unauthorized",401);
   try{await ensureGoogle(env.SYNC_DB);await env.SYNC_DB.prepare("DELETE FROM wrld_google_sessions WHERE token_hash=?").bind(await hash(token)).run();return json({signedOut:true})}catch{return error("Sign-out service unavailable",503)}
  }
  if(url.pathname==="/api/invite/redeem")return redeem(request,env);
  if(url.pathname==="/api/connect")return connectDevice(request,env);
  const identity=await auth(request,env);if(!identity)return error("Unauthorized",401);
  if(url.pathname==="/api/sync")return sync(request,env,identity);
  if(url.pathname==="/api/lyrics"){
   if(!GOOGLE_SESSION.test((request.headers.get("Authorization")||"").slice(7)))return error("Sign in with Google to sync lyrics",403);
   return songLyrics(request,env,identity,url);
  }
  if(url.pathname==="/api/tags"){
   if(!GOOGLE_SESSION.test((request.headers.get("Authorization")||"").slice(7)))return error("Sign in with Google to sync tags",403);
   return songTags(request,env,identity);
  }
  if(url.pathname==="/api/playback-sync"){
   // Legacy owner/guest keys can still use their existing collections, but
   // private playback continuity is available only to verified Google sessions.
   if(!GOOGLE_SESSION.test((request.headers.get("Authorization")||"").slice(7)))return error("Sign in with Google to sync playback",403);
   return playbackSync(request,env,identity,url);
  }
  if(url.pathname==="/api/connect/requests"||url.pathname==="/api/connect/decision")return manageConnections(request,env,url.pathname,identity);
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
