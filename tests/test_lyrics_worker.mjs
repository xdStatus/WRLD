import assert from 'node:assert/strict';
import fs from 'node:fs';
const source=fs.readFileSync(new URL('../cloud/worker.js',import.meta.url),'utf8');
const start=source.indexOf('function validateLyrics('),end=source.indexOf('async function songTags(',start);
const {validateLyrics,songLyrics}=new Function('PLAYBACK_TRACK','json','error','body',source.slice(start,end)+';return {validateLyrics,songLyrics}')(/^r2_[0-9a-f]{24}$/, (data,status=200)=>({data,status}), (message,status)=>({message,status}), async req=>req.json());
const lines=[{start:0,end:1000,text:'Synthetic speech'}];
assert.deepEqual(validateLyrics(lines),lines);
assert.equal(validateLyrics([{start:100,end:0,text:'x'}]),null);
assert.equal(validateLyrics([{start:0,end:1000,text:'x\n y'}]),null);
const records=new Map();
const db={prepare(sql){let params=[];return {bind(...p){params=p;return this},async run(){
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
assert.match(source,/if\(url.pathname==="\/api\/lyrics"\)\{\s*if\(!GOOGLE_SESSION.test/);
console.log('Lyrics route validation, account separation and manual overwrite protection passed.');
