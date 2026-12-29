import * as ort from '/ai-runtime/ort.wasm.min.mjs';
import {HEADS,predict,moodTags} from '/mood-ai-core.mjs';
ort.env.wasm.numThreads=1;
ort.env.wasm.wasmPaths=new URL('/ai-runtime/',self.location.href).href;
let embed,heads;
async function load(name){
 self.postMessage({progress:'Loading '+name+' model (first run downloads about 21 MB)…'});
 const res=await fetch('/ai-models/'+name+'.onnx');
 if(!res.ok)throw Error('Could not download or verify '+name+' model');
 return ort.InferenceSession.create(await res.arrayBuffer(),{executionProviders:['wasm']});
}
self.onmessage=async({data})=>{
 try{
  if(data.type==='init'){
   embed=await load('embed');heads={};
   for(const key of Object.keys(HEADS))heads[key]=await load(key);
   self.postMessage({id:data.id,ok:true});
  }else if(data.type==='predict'){
   if(!embed||!heads)throw Error('AI is not initialized');
   const scores=await predict(ort,embed,heads,data.clips);
   self.postMessage({id:data.id,tags:moodTags(scores)});
  }
 }catch(e){self.postMessage({id:data.id,error:String(e.message||e)})}
};
