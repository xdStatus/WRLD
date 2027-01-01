// Same-account remote control. A TV is discoverable only while its signed-in
// player is open. Commands contain catalog IDs, never media URLs or credentials.
const CONNECT_AGE=15000, CONNECT_LIMIT=12000;
const CONNECT_ID=/^r2_[a-f0-9]{24}$/;
const CONNECT_DEVICE=/^[a-f0-9]{32}$/;
const CONNECT_SCHEMA=new WeakSet();
async function ensureConnect(db){
 if(CONNECT_SCHEMA.has(db))return;
 await db.batch([
  db.prepare("CREATE TABLE IF NOT EXISTS wrld_connect_tv (device TEXT PRIMARY KEY, profile TEXT NOT NULL, seen INTEGER NOT NULL, state TEXT NOT NULL, pending TEXT, command_id TEXT, expires INTEGER NOT NULL DEFAULT 0)"),
  db.prepare("CREATE INDEX IF NOT EXISTS wrld_connect_tv_profile ON wrld_connect_tv(profile,seen)")
 ]);
 CONNECT_SCHEMA.add(db);
}
function connectIds(v){return Array.isArray(v)&&v.length<=CONNECT_LIMIT&&v.every(x=>typeof x==="string"&&CONNECT_ID.test(x))?v:null;}
function connectCommand(v){
 if(!v||typeof v!=="object")return null;
 const op=v.op;
 if(["play","pause","next","previous","shuffle"].includes(op))return {op};
 if(op==="queue"){const ids=connectIds(v.ids);return ids&&ids.length&&Number.isInteger(v.index)&&v.index>=0&&v.index<ids.length?{op,ids,index:v.index}:null;}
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
async function connectRoute(request,env){
 const url=new URL(request.url), tv=url.pathname==="/tv/api/connect", db=env.SYNC_DB;
 if(!db)return tvError("Connect unavailable",503);
 // A TV uses its own linked HttpOnly cookie; phones use Google sessions only.
 const token=tv?tvToken(request):(request.headers.get("Authorization")||"").replace(/^Bearer /,"");
 if(!GOOGLE_SESSION.test(token))return tvError("Sign in to WRLD Cloud",401);
 const who=await tvIdentity(request,env,token);
 if(!who)return tvError("Sign in to WRLD Cloud",401);
 const now=Date.now();
 try{
  await ensureConnect(db);
  if(tv){
   if(!tvPost(request,url))return tvError("Invalid TV request",403);



   const device=(await hash("wrld-connect:"+token)).slice(0,32);
   const data=await body(request,450000),state=connectState(data.state);
   if(!state)return tvError("Invalid TV state",400);
   const ack=CONNECT_DEVICE.test(data.ack||"")?data.ack:"";
   await db.prepare("INSERT INTO wrld_connect_tv(device,profile,seen,state) VALUES(?,?,?,?) ON CONFLICT(device) DO UPDATE SET seen=excluded.seen,state=excluded.state,pending=CASE WHEN command_id=? OR expires<=? THEN NULL ELSE pending END,command_id=CASE WHEN command_id=? OR expires<=? THEN NULL ELSE command_id END WHERE profile=excluded.profile").bind(device,who.profile,now,JSON.stringify(state),ack,now,ack,now).run();
   const row=await db.prepare("SELECT pending,command_id,expires FROM wrld_connect_tv WHERE device=? AND profile=?").bind(device,who.profile).first();
   return tvJson({command:row?.pending&&row.expires>now?{id:row.command_id,data:JSON.parse(row.pending)}:null});
  }
  if(request.method==="GET"){
   const rows=await db.prepare("SELECT device,state,seen FROM wrld_connect_tv WHERE profile=? AND seen>? ORDER BY seen DESC LIMIT 12").bind(who.profile,now-CONNECT_AGE).all();
   return tvJson({devices:rows.results.map(r=>({id:r.device,name:"WRLD TV",state:JSON.parse(r.state),seen:r.seen})),serverTime:now});
  }
  if(request.method!=="POST")return tvError("Method not allowed",405);
  const d=await body(request,450000),cmd=connectCommand(d.command);
  if(!CONNECT_DEVICE.test(d.device||"")||!CONNECT_DEVICE.test(d.id||"")||!cmd)return tvError("Invalid command",400);
  const r=await db.prepare("UPDATE wrld_connect_tv SET pending=?,command_id=?,expires=? WHERE device=? AND profile=? AND seen>? AND (pending IS NULL OR expires<=?)").bind(JSON.stringify(cmd),d.id,now+CONNECT_AGE,d.device,who.profile,now-CONNECT_AGE,now).run();
  if(r.meta.changes===1)return tvJson({ok:true});
  const row=await db.prepare("SELECT command_id,seen FROM wrld_connect_tv WHERE device=? AND profile=? AND seen>?").bind(d.device,who.profile,now-CONNECT_AGE).first();
  if(!row)return tvError("TV is offline or unavailable",404);
  if(row.command_id===d.id)return tvJson({ok:true});
  return tvError("TV is handling another command",409);
 }catch(e){return tvError("Connect unavailable",503);}
}
