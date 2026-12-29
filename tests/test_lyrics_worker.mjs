import assert from 'node:assert/strict';
import fs from 'node:fs';
const source=fs.readFileSync(new URL('../cloud/worker.js',import.meta.url),'utf8');
const start=source.indexOf('function validateLyrics('),end=source.indexOf('async function songTags(',start);
const {validateLyrics,songLyrics}=new Function('PLAYBACK_TRACK','json','error','body','ensureTags',source.slice(start,end)+';return {validateLyrics,songLyrics}')(/^r2_[0-9a-f]{24}$/, (data,status=200)=>({data,status}), (message,status)=>({message,status}), async req=>req.json(),async()=>{});
const lines=[{start:0,end:1000,text:'Synthetic speech'}];
assert.deepEqual(validateLyrics(lines),lines);
assert.equal(validateLyrics([{start:100,end:0,text:'x'}]),null);
assert.equal(validateLyrics([{start:0,end:1000,text:'x\n y'}]),null);
const records=new Map(), tagRecords=new Map();
const db={async batch(stmts){return Promise.all(stmts.map(s=>s.run()))},prepare(sql){let params=[];return {bind(...p){params=p;return this},async run(){
 if(sql.startsWith('DELETE')){const map=sql.includes('song_lyrics')?records:tagRecords;let changes=0;for(const [key,row] of map){if(key.startsWith(params[0]+'r2_')&&!row.manual){map.delete(key);changes++}}return {meta:{changes}}}
 if(sql.startsWith('INSERT')){const [profile,id,text,manual]=params,key=profile+id,previous=records.get(key);if(!previous||manual||!previous.manual)records.set(key,{lines:text,manual});}
},async first(){return records.get(params[0]+params[1])||null}}}};
const id='r2_'+'1'.repeat(24),url=new URL('https://example.test/api/lyrics?id='+id),env={SYNC_DB:db};
function post(lines,manual){return new Request(url,{method:'POST',body:JSON.stringify({lines,manual})})}
const one={profile:'a'},two={profile:'b'};
assert.equal((await songLyrics(post(lines,false),env,one,url)).status,200);
assert.equal((await songLyrics(new Request(url),env,two,url)).data.lyrics,null);
const manual=[{start:0,end:1200,text:'Edited synthetic speech'}];
await songLyrics(post(manual,true),env,one,url);
await songLyrics(post(lines,false),env,one,url);
assert.deepEqual((await songLyrics(new Request(url),env,one,url)).data.lyrics.lines,manual);
const autoId='r2_'+'2'.repeat(24);
records.set('a'+autoId,{lines:JSON.stringify(lines),manual:0});
records.set('b'+autoId,{lines:JSON.stringify(lines),manual:0});
tagRecords.set('a'+autoId,{manual:0});tagRecords.set('a'+id,{manual:1});tagRecords.set('b'+autoId,{manual:0});
const resetUrl=new URL('https://example.test/api/lyrics?action=clear-generated');
assert.equal((await songLyrics(new Request(resetUrl,{method:'POST',body:'{}'}),env,one,resetUrl)).status,400);
const cleared=await songLyrics(new Request(resetUrl,{method:'POST',body:JSON.stringify({confirm:'clear-generated'})}),env,one,resetUrl);
assert.deepEqual(cleared.data,{cleared:true,lyrics:1,tags:1});
assert.ok(records.has('a'+id)&&records.has('b'+autoId)&&tagRecords.has('a'+id)&&tagRecords.has('b'+autoId));
assert.match(source,/if\(url.pathname==="\/api\/lyrics"\)\{\s*if\(!GOOGLE_SESSION.test/);
console.log('Lyrics route validation, account separation and manual overwrite protection passed.');
