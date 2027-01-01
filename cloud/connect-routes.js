// Scoped WRLD Connect. Receiver retains its own sign-in cookie; a temporary
// phone-authorized lease selects exact collection profile, never the phone token.
const CONNECT_AGE=15000, CONNECT_LIMIT=12000, MIRROR_AGE=4*3600000, CODE_AGE=5*60000;
const CONNECT_ID=/^r2_[a-f0-9]{24}$/;
const CONNECT_DEVICE=/^[a-f0-9]{32}$/;
const CONNECT_SCHEMA=new WeakSet();
const emptyRemote={ids:[],index:-1,playing:false,buffering:false,position:0,duration:0,repeat:"off"};
const activeClause="m.expires>? AND EXISTS(SELECT 1 FROM wrld_google_sessions gs WHERE gs.token_hash=m.controller_hash AND gs.expires_at>?)";
async function ensureConnect(db){
 if(CONNECT_SCHEMA.has(db))return;
 await db.batch([
  db.prepare("CREATE TABLE IF NOT EXISTS wrld_connect_tv (device TEXT PRIMARY KEY, profile TEXT NOT NULL, seen INTEGER NOT NULL, state TEXT NOT NULL, pending TEXT, command_id TEXT, expires INTEGER NOT NULL DEFAULT 0)"),
  db.prepare("CREATE INDEX IF NOT EXISTS wrld_connect_tv_profile ON wrld_connect_tv(profile,seen)"),
  db.prepare("CREATE TABLE IF NOT EXISTS wrld_connect_mirror (device TEXT PRIMARY KEY, controller_hash TEXT NOT NULL, controller_profile TEXT NOT NULL, scope TEXT NOT NULL, expires INTEGER NOT NULL)"),
  db.prepare("CREATE INDEX IF NOT EXISTS wrld_connect_controller ON wrld_connect_mirror(controller_hash,expires)"),
  db.prepare("CREATE TABLE IF NOT EXISTS wrld_connect_code (device TEXT PRIMARY KEY, code_hash TEXT UNIQUE NOT NULL, expires INTEGER NOT NULL)"),
  db.prepare("CREATE TABLE IF NOT EXISTS wrld_connect_attempts (profile TEXT PRIMARY KEY, window INTEGER NOT NULL, count INTEGER NOT NULL)")
 ]);
 CONNECT_SCHEMA.add(db);
}
const connectDeviceId=async token=>(await hash("wrld-connect:"+token)).slice(0,32);
async function activeMirror(db,device,now){
 return db.prepare("SELECT m.controller_hash,m.controller_profile,m.scope,m.expires FROM wrld_connect_mirror m WHERE m.device=? AND "+activeClause).bind(device,now,now).first();
}
function connectIds(v){return Array.isArray(v)&&v.length<=CONNECT_LIMIT&&v.every(x=>typeof x==="string"&&CONNECT_ID.test(x))?v:null;}
function connectCommand(v){
 if(!v||typeof v!=="object")return null;
 const op=v.op;
 if(["play","pause","next","previous","shuffle"].includes(op))return {op};
 if(op==="queue"){const ids=connectIds(v.ids);if(!ids||!ids.length||!Number.isInteger(v.index)||v.index<0||v.index>=ids.length)return null;const result={op,ids,index:v.index};if(typeof v.playing==="boolean"){result.playing=v.playing;result.position=Number.isFinite(v.position)?Math.round(Math.max(0,Math.min(86400000,v.position))):0;}return result;}
 if(op==="nextUp"&&CONNECT_ID.test(v.id||""))return {op,id:v.id};
 if(op==="seek"&&Number.isFinite(v.position)&&v.position>=0&&v.position<=86400000)return {op,position:Math.round(v.position)};
 if(op==="repeat"&&["off","one","all"].includes(v.mode))return {op,mode:v.mode};
 if(["jump","remove","move"].includes(op)&&Number.isInteger(v.index)&&v.index>=0&&v.index<CONNECT_LIMIT&&CONNECT_ID.test(v.id||"")){
  if(op==="move"&&(!Number.isInteger(v.to)||v.to<0||v.to>=CONNECT_LIMIT||!CONNECT_ID.test(v.target||"")))return null;
  return op==="move"?{op,index:v.index,id:v.id,to:v.to,target:v.target}:{op,index:v.index,id:v.id};
 }
 return null;
}
function connectState(v){
 const ids=connectIds(v?.ids);if(!ids)return null;
 const index=v.index;if(!Number.isInteger(index)||index< -1||index>=ids.length||(!ids.length&&index!==-1))return null;
 const bounded=x=>Number.isFinite(x)?Math.round(Math.max(0,Math.min(86400000,x))):0;
 return {ids,index,playing:v.playing===true,buffering:v.buffering===true,position:bounded(v.position),duration:bounded(v.duration),repeat:["off","all","one"].includes(v.repeat)?v.repeat:"off"};
}
function displayedState(row,scope){
 let s;try{s=JSON.parse(row.state);}catch{return emptyRemote;}
 return (s.scope||"")===scope?(s.data||s):emptyRemote;
}
async function mirrorEnd(db,device,controller=null,scope=null){
 const where=controller?" AND controller_hash=? AND scope=?":"";
 const args=controller?[device,controller,scope]:[device];
 await db.batch([
  db.prepare("UPDATE wrld_connect_tv SET pending=NULL,command_id=NULL,expires=0 WHERE device=? AND EXISTS(SELECT 1 FROM wrld_connect_mirror WHERE device=?"+where+")").bind(device,...args),
  db.prepare("DELETE FROM wrld_connect_mirror WHERE device=?"+where).bind(...args)
 ]);
}
async function tvCollectionSync(request,env,identity,token){
 const db=env.SYNC_DB,device=await connectDeviceId(token);
 await ensureConnect(db);
 const m=await activeMirror(db,device,Date.now()),scope=m?.scope||"";
 if(request.method==="PUT"&&(request.headers.get("X-WRLD-Scope")||"")!==scope)return tvJson({message:"TV profile changed",scopeChanged:true,scope},409);
 const profile=m?.controller_profile||identity.profile;
 // Stale writes are bound to the previous profile, and cannot target a new profile.
 const result=await sync(request,env,{profile,owner:profile==="owner"});
 const data=await result.json();return tvJson({...data,scope},result.status);
}
async function attachMirror(db,device,controller,profile,now,codeHash){
 const nonce=random(16),expires=now+MIRROR_AGE;
 const eligibility=codeHash?" AND EXISTS(SELECT 1 FROM wrld_connect_code c WHERE c.device=t.device AND c.code_hash=? AND c.expires>?)":" AND t.profile=?";
 const extra=codeHash?[codeHash,now]:[profile];
 // Insert only for a current TV and atomically consume the one-time code.
 // Active sessions can only be renewed by their existing controller.
 const statement=db.prepare("INSERT INTO wrld_connect_mirror(device,controller_hash,controller_profile,scope,expires) SELECT t.device,?,?,?,? FROM wrld_connect_tv t WHERE t.device=? AND t.seen>?"+eligibility+" ON CONFLICT(device) DO UPDATE SET controller_hash=excluded.controller_hash,controller_profile=excluded.controller_profile,scope=excluded.scope,expires=excluded.expires WHERE wrld_connect_mirror.expires<=? OR wrld_connect_mirror.controller_hash=excluded.controller_hash OR NOT EXISTS(SELECT 1 FROM wrld_google_sessions gs WHERE gs.token_hash=wrld_connect_mirror.controller_hash AND gs.expires_at>?)").bind(controller,profile,nonce,expires,device,now-CONNECT_AGE,...extra,now,now);
 const result=await db.batch([statement,
  db.prepare("DELETE FROM wrld_connect_code WHERE device=? AND EXISTS(SELECT 1 FROM wrld_connect_mirror WHERE device=? AND scope=?)").bind(device,device,nonce),
  db.prepare("UPDATE wrld_connect_tv SET pending=NULL,command_id=NULL,expires=0 WHERE device=? AND EXISTS(SELECT 1 FROM wrld_connect_mirror WHERE device=? AND scope=?)").bind(device,device,nonce)
 ]);
 if(result[0].meta.changes!==1)return tvError("TV is unavailable or another phone is connected",409);
 // No previous controller's queue, history, or profile information is returned.
 return tvJson({device:{id:device,name:"WRLD TV",state:{...emptyRemote},scope:nonce},expiresAt:expires});
}
async function connectRoute(request,env){
 const url=new URL(request.url),tv=url.pathname==="/tv/api/connect",db=env.SYNC_DB;
 if(!db)return tvError("Connect unavailable",503);
 const token=tv?tvToken(request):(request.headers.get("Authorization")||"").replace(/^Bearer /,"");
 if(!GOOGLE_SESSION.test(token))return tvError("Sign in to WRLD Cloud",401);
 const who=await tvIdentity(request,env,token);if(!who)return tvError("Sign in to WRLD Cloud",401);
 const now=Date.now(),controller=await hash(token);
 try{
  await ensureConnect(db);
  if(tv){
   if(!tvPost(request,url))return tvError("Invalid TV request",403);
   const device=await connectDeviceId(token),data=await body(request,450000);
   if(data.action==="end"){await mirrorEnd(db,device);await db.prepare("DELETE FROM wrld_connect_code WHERE device=?").bind(device).run();return tvJson({ok:true});}
   if(data.action==="code"){
    if(await activeMirror(db,device,now))return tvError("Disconnect the current phone first",409);
    const online=await db.prepare("SELECT seen FROM wrld_connect_tv WHERE device=? AND seen>?").bind(device,now-CONNECT_AGE).first();if(!online)return tvError("Wait for TV to connect",409);
    const code=random(4).toUpperCase(),key=await hash(env.WRLD_ACCESS_TOKEN+"|connect|"+code);
    await db.prepare("INSERT INTO wrld_connect_code(device,code_hash,expires) VALUES(?,?,?) ON CONFLICT(device) DO UPDATE SET code_hash=excluded.code_hash,expires=excluded.expires").bind(device,key,now+CODE_AGE).run();
    return tvJson({code,expiresAt:now+CODE_AGE});
   }
   const state=connectState(data.state);if(!state)return tvError("Invalid TV state",400);
   const m=await activeMirror(db,device,now),scope=m?.scope||"";
   const ack=CONNECT_DEVICE.test(data.ack||"")?data.ack:"",observed=CONNECT_DEVICE.test(data.scope||"")?data.scope:"";
   await db.prepare("INSERT INTO wrld_connect_tv(device,profile,seen,state) VALUES(?,?,?,?) ON CONFLICT(device) DO UPDATE SET seen=excluded.seen,state=excluded.state,pending=CASE WHEN command_id=? OR expires<=? THEN NULL ELSE pending END,command_id=CASE WHEN command_id=? OR expires<=? THEN NULL ELSE command_id END WHERE profile=excluded.profile").bind(device,who.profile,now,JSON.stringify({scope:observed,data:state}),ack,now,ack,now).run();
   const row=await db.prepare("SELECT pending,command_id,expires FROM wrld_connect_tv WHERE device=? AND profile=?").bind(device,who.profile).first();
   let command=null;
   if(row?.pending&&row.expires>now){const p=JSON.parse(row.pending);if((p.scope||"")===scope)command={id:row.command_id,data:p.data||p};}
   return tvJson({scope,mirrored:!!m,otherProfile:!!m&&m.controller_profile!==who.profile,command});
  }
  if(request.method==="GET"){
   const rows=await db.prepare("SELECT t.device,t.state,t.seen,t.profile,m.scope,m.controller_hash FROM wrld_connect_tv t LEFT JOIN wrld_connect_mirror m ON m.device=t.device AND "+activeClause+" WHERE t.seen>? AND ((m.scope IS NULL AND t.profile=?) OR m.controller_hash=?) ORDER BY t.seen DESC LIMIT 12").bind(now,now,now-CONNECT_AGE,who.profile,controller).all();
   return tvJson({devices:rows.results.map(r=>({id:r.device,name:"WRLD TV",state:displayedState(r,r.scope||""),scope:r.scope||"",seen:r.seen})),serverTime:now});
  }
  if(request.method!=="POST")return tvError("Method not allowed",405);
  const d=await body(request,450000);
  if(d.action==="pair"){
   const code=String(d.code||"").replace(/[^0-9a-f]/gi,"").toUpperCase();
   if(!/^[A-F0-9]{8}$/.test(code))return tvError("Enter the eight-character TV code",400);
   const win=Math.floor(now/CODE_AGE);
   await db.prepare("INSERT INTO wrld_connect_attempts(profile,window,count) VALUES(?,?,1) ON CONFLICT(profile) DO UPDATE SET count=CASE WHEN window=excluded.window THEN count+1 ELSE 1 END,window=excluded.window").bind(who.profile,win).run();
   const attempt=await db.prepare("SELECT count FROM wrld_connect_attempts WHERE profile=?").bind(who.profile).first();if(attempt.count>5)return tvError("Too many attempts; wait five minutes",429);
   const key=await hash(env.WRLD_ACCESS_TOKEN+"|connect|"+code);
   const pair=await db.prepare("SELECT device FROM wrld_connect_code WHERE code_hash=? AND expires>?").bind(key,now).first();
   if(!pair)return tvError("TV code expired or incorrect",404);
   return attachMirror(db,pair.device,controller,who.profile,now,key);
  }
  if(!CONNECT_DEVICE.test(d.device||""))return tvError("Invalid TV",400);
  if(d.action==="attach"){
   const m=await activeMirror(db,d.device,now);
   if(m?.controller_hash===controller){const online=await db.prepare("SELECT state FROM wrld_connect_tv WHERE device=? AND seen>?").bind(d.device,now-CONNECT_AGE).first();if(!online)return tvError("TV is offline",404);return tvJson({device:{id:d.device,name:"WRLD TV",scope:m.scope,state:displayedState(online,m.scope)},expiresAt:m.expires});}
   return attachMirror(db,d.device,controller,who.profile,now,null);
  }
  if(d.action==="detach"){
   if(!CONNECT_DEVICE.test(d.scope||""))return tvError("Invalid session",400);
   const m=await activeMirror(db,d.device,now);if(!m||m.controller_hash!==controller||m.scope!==d.scope)return tvError("Session already ended",404);
   await mirrorEnd(db,d.device,controller,d.scope);return tvJson({ok:true});
  }
  const cmd=connectCommand(d.command);if(!CONNECT_DEVICE.test(d.id||"")||!cmd)return tvError("Invalid command",400);
  const m=await activeMirror(db,d.device,now),scope=m?.scope||"";
  const row=await db.prepare("SELECT profile,command_id FROM wrld_connect_tv WHERE device=? AND seen>?").bind(d.device,now-CONNECT_AGE).first();
  if(!row||(m?m.controller_hash!==controller:row.profile!==who.profile)||(d.scope||"")!==scope)return tvError("TV is offline or unavailable",404);
  // The WHERE condition rechecks the lease atomically to prevent a stale
  // phone command from being inserted during a profile switch.
  const guard=m?"EXISTS(SELECT 1 FROM wrld_connect_mirror m WHERE m.device=wrld_connect_tv.device AND m.controller_hash=? AND m.scope=? AND "+activeClause+")":"profile=? AND NOT EXISTS(SELECT 1 FROM wrld_connect_mirror m WHERE m.device=wrld_connect_tv.device AND "+activeClause+")";
  const bind=m?[controller,scope,now,now]:[who.profile,now,now];
  const r=await db.prepare("UPDATE wrld_connect_tv SET pending=?,command_id=?,expires=? WHERE device=? AND seen>? AND (pending IS NULL OR expires<=?) AND "+guard).bind(JSON.stringify({scope,data:cmd}),d.id,now+CONNECT_AGE,d.device,now-CONNECT_AGE,now,...bind).run();
  if(r.meta.changes===1||row.command_id===d.id)return tvJson({ok:true});
  return tvError("TV is handling another command",409);
 }catch(e){return tvError("Connect unavailable",503);}
}
