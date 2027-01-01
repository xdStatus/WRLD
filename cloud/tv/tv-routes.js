// WRLD TV: same-origin hosted player; never exposes a bearer token to browser JS.
const tvPairSchema=new WeakSet();
async function ensureTV(db){
 if(tvPairSchema.has(db))return;
 await db.batch([
   db.prepare("CREATE TABLE IF NOT EXISTS wrld_tv_pairs (code TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, origin_hash TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, linked_at INTEGER)"),
   db.prepare("CREATE INDEX IF NOT EXISTS wrld_tv_pairs_origin ON wrld_tv_pairs(origin_hash,created_at)")
 ]);
 tvPairSchema.add(db);
}
const TV_COOKIE="__Secure-wrld_tv";
const tvToken=req=>{const c=(req.headers.get("Cookie")||"").split(";").map(s=>s.trim()).find(s=>s.startsWith(TV_COOKIE+"="));const t=c?c.slice(TV_COOKIE.length+1):"";return GOOGLE_SESSION.test(t)?t:"";};
const tvCookie=(token,age)=>TV_COOKIE+"="+token+"; Path=/tv; Secure; HttpOnly; SameSite=Strict; Max-Age="+age;
const tvJson=(data,status=200,cookie)=>{const r=json(data,status);r.headers.set("Referrer-Policy","no-referrer");if(cookie)r.headers.set("Set-Cookie",cookie);return r;};
const tvError=(msg,status)=>tvJson({message:msg},status);
const tvPost=(req,url)=>req.method==="POST"&&req.headers.get("Origin")===url.origin;
const tvStatic=(value,type,csp)=>new Response(value,{headers:{"Content-Type":type,"Cache-Control":"no-store","X-Content-Type-Options":"nosniff","Referrer-Policy":"no-referrer","Content-Security-Policy":csp||"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; media-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'","X-Frame-Options":"DENY"}});
async function tvIdentity(request,env,token){
 if(!token)return null;
 return auth(new Request(request.url,{headers:{"Authorization":"Bearer "+token}}),env);
}
async function tvRoute(request,env,ctx,core){
 const url=new URL(request.url),path=url.pathname;
 if(request.method==="GET"){
  if(path==="/tv"||path==="/tv/")return tvStatic(TV_PLAYER_HTML,"text/html; charset=utf-8");
  if(path==="/tv/style.css")return tvStatic(TV_STYLE,"text/css; charset=utf-8");
  if(path==="/tv/spectrum.js")return tvStatic(TV_SPECTRUM,"text/javascript; charset=utf-8");
  if(path==="/tv/player.js")return tvStatic(TV_PLAYER_JS,"text/javascript; charset=utf-8");
  if(path==="/tv/link")return tvStatic(TV_LINK_HTML,"text/html; charset=utf-8","default-src 'none'; script-src 'self' https://accounts.google.com/gsi/client; style-src 'unsafe-inline' https://accounts.google.com/gsi/style; frame-src https://accounts.google.com/gsi/; connect-src 'self' https://accounts.google.com/gsi/; img-src https: data:; base-uri 'none'; frame-ancestors 'none'");
  if(path==="/tv/link.js")return tvStatic(TV_LINK_JS,"text/javascript; charset=utf-8");
 }
 if(!env.SYNC_DB||!env.WRLD_ACCESS_TOKEN||!env.MUSIC_BUCKET)return tvError("WRLD Cloud is not configured",503);
 const db=env.SYNC_DB,token=tvToken(request),identity=await tvIdentity(request,env,token);
 const now=Date.now();
 try{
  if(path==="/tv/pair/status"&&request.method==="GET"){
   if(identity)return tvJson({ready:true});
   if(!token)return tvJson({ready:false});
   await ensureTV(db);
   const row=await db.prepare("SELECT code,expires_at FROM wrld_tv_pairs WHERE token_hash=? AND linked_at IS NULL AND expires_at>?").bind(await hash(token),now).first();
   return tvJson(row?{ready:false,code:row.code,expiresAt:row.expires_at}:{ready:false});
  }
  if(path==="/tv/pair/start"){
   if(!tvPost(request,url))return tvError("Invalid pairing request",403);
   if(identity)return tvJson({ready:true});
   await ensureTV(db);
   await db.prepare("DELETE FROM wrld_tv_pairs WHERE expires_at<=?").bind(now).run();
   const origin=await hash(request.headers.get("CF-Connecting-IP")||"unknown");
   const count=await db.prepare("SELECT COUNT(*) AS total FROM wrld_tv_pairs WHERE origin_hash=? AND created_at>?").bind(origin,now-10*60000).first();
   if(count.total>=10)return tvError("Too many codes requested. Try again later.",429);
   const deviceToken="gacct_"+random(32),code=random(6),tokenHash=await hash(deviceToken);
   const row=await db.prepare("INSERT OR IGNORE INTO wrld_tv_pairs(code,token_hash,origin_hash,created_at,expires_at) SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM wrld_tv_pairs WHERE linked_at IS NULL)<1000").bind(code,tokenHash,origin,now,now+10*60000).run();
   if(row.meta.changes!==1)return tvError("Could not create a pairing code.",503);
   return tvJson({ready:false,code},200,tvCookie(deviceToken,180*86400));
  }
  if(path==="/tv/link/challenge"){
   if(!tvPost(request,url))return tvError("Invalid sign-in request",403);
   return googleAuth(request,env,"/api/auth/google/challenge");
  }
  if(path==="/tv/link/finish"){
   if(!tvPost(request,url))return tvError("Invalid sign-in request",403);
   let incoming;try{incoming=await body(request,18000)}catch{return tvError("Invalid sign-in",400)}
   if(!/^[a-f0-9]{12}$/.test(incoming?.code||""))return tvError("Invalid TV code",400);
   await ensureTV(db);await ensureGoogle(db);
   const row=await db.prepare("SELECT token_hash FROM wrld_tv_pairs WHERE code=? AND linked_at IS NULL AND expires_at>?").bind(incoming.code,now).first();
   if(!row)return tvError("TV code expired or already used. Get a new code.",410);
   // Reuse the existing signature, issuer, audience and nonce-verification flow.
   const verifyReq=new Request(url.origin+"/api/auth/google/signin",{method:"POST",headers:{"Content-Type":"application/json","CF-Connecting-IP":request.headers.get("CF-Connecting-IP")||"unknown"},body:JSON.stringify({idToken:incoming.idToken,nonce:incoming.nonce})});
   const verify=await googleAuth(verifyReq,env,"/api/auth/google/signin");
   if(!verify.ok)return verify;
   const result=await verify.json(),tempHash=await hash(result.token),stamp=Date.now();
   if(!GOOGLE_SESSION.test(result.token))return tvError("Could not verify account.",503);
   // Only the device holding the HttpOnly pairing cookie can use the granted
   // session. No raw Google ID token or WRLD token is persisted in pairing data.
   const writes=await db.batch([
     db.prepare("INSERT OR IGNORE INTO wrld_google_sessions(token_hash,subject_hash,expires_at) SELECT p.token_hash,s.subject_hash,? FROM wrld_tv_pairs p JOIN wrld_google_sessions s ON s.token_hash=? WHERE p.code=? AND p.token_hash=? AND p.linked_at IS NULL AND p.expires_at>? AND s.expires_at>?").bind(stamp+180*86400000,tempHash,incoming.code,row.token_hash,stamp,stamp),
     db.prepare("UPDATE wrld_tv_pairs SET linked_at=? WHERE code=? AND token_hash=? AND linked_at IS NULL AND EXISTS(SELECT 1 FROM wrld_google_sessions WHERE token_hash=?)").bind(stamp,incoming.code,row.token_hash,row.token_hash),
     db.prepare("DELETE FROM wrld_google_sessions WHERE token_hash=?").bind(tempHash)
   ]);
   return writes[0].meta.changes===1?tvJson({connected:true}):tvError("That code was already used or expired.",410);
  }
  if(path==="/tv/pair/logout"){
   if(!tvPost(request,url))return tvError("Invalid sign-out request",403);
   if(token){await ensureGoogle(db);await ensureTV(db);await ensureConnect(db);const device=await connectDeviceId(token);await mirrorEnd(db,device);await db.prepare("DELETE FROM wrld_connect_code WHERE device=?").bind(device).run();const k=await hash(token);await db.batch([db.prepare("DELETE FROM wrld_google_sessions WHERE token_hash=?").bind(k),db.prepare("DELETE FROM wrld_tv_pairs WHERE token_hash=?").bind(k)]);}
   return tvJson({signedOut:true},200,tvCookie("",0));
  }
  if(!identity)return tvError("Sign in to WRLD Cloud",401);
  if(path==="/tv/api/tracks"&&request.method==="GET"){
   const r=await catalog(env,identity);if(!r.ok)return r;
   const data=await r.json();const songs=await Promise.all(data.tracks.map(async t=>({id:"r2_"+(await hash(t.id)).slice(0,24),title:t.title,artist:t.artist,durationMs:t.durationMs||0,mediaPath:"/tv/media/"+encodeURIComponent(t.id)})));
   return tvJson({tracks:songs,count:songs.length});
  }
  if(path==="/tv/api/sync"){
   if(request.method==="PUT"&&request.headers.get("Origin")!==url.origin)return tvError("Invalid collection update",403);
   return tvCollectionSync(request,env,identity,token);
  }
  if(path.startsWith("/tv/media/")&&["GET","HEAD"].includes(request.method)){
   // Reuse the existing range-aware, authenticated stream implementation.
   let song;try{song=decodeURIComponent(path.slice("/tv/media/".length));}catch{return tvError("Invalid track",400);}
   if(!song||song.length>2048)return tvError("Invalid track",400);
   const headers=new Headers({"Authorization":"Bearer "+token});
   const range=request.headers.get("Range");if(range)headers.set("Range",range);
   return core.fetch(new Request(url.origin+"/api/stream/"+encodeURIComponent(song),{method:request.method,headers}),env,ctx);
  }
  return tvError("Not found",404);
 }catch{return tvError("WRLD TV service unavailable",503);}
}
