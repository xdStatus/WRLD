// Music-specific local inference. Independent Slaney log-mel implementation.
export const RATE=16000, FRAMES=128, HOP=256, FFT=512, BANDS=96;
export const PATCH=(FRAMES-1)*HOP+FFT;
const mel=f=>f<1000?f*0.015:15+Math.log(f/1000)/(Math.log(6.4)/27);
const hz=m=>m<15?m/0.015:1000*Math.exp((m-15)*Math.log(6.4)/27);
const edges=Array.from({length:BANDS+2},(_,i)=>hz(mel(8000)*i/(BANDS+1)));
const filters=Array.from({length:BANDS},(_,i)=>{
 const [l,c,r]=edges.slice(i,i+3),bins=[];
 for(let k=0;k<=FFT/2;k++){const f=k*RATE/FFT,w=Math.max(0,Math.min((f-l)/(c-l),(r-f)/(r-c)))*2/(r-l);if(w>0)bins.push([k,w]);}
 return bins;
});
const hann=Float64Array.from({length:FFT},(_,i)=>0.5-0.5*Math.cos(2*Math.PI*i/(FFT-1)));
const reverse=Array.from({length:FFT},(_,i)=>{let n=i,r=0;for(let k=0;k<9;k++){r=r*2+(n&1);n>>=1}return r});
const cosine=Float64Array.from({length:FFT/2},(_,i)=>Math.cos(-2*Math.PI*i/FFT));
const sine=Float64Array.from({length:FFT/2},(_,i)=>Math.sin(-2*Math.PI*i/FFT));
export function melPatch(pcm,start=0){
 const out=new Float32Array(FRAMES*BANDS),re=new Float64Array(FFT),im=new Float64Array(FFT),power=new Float64Array(FFT/2+1);
 for(let frame=0;frame<FRAMES;frame++){
  const pos=start+frame*HOP;for(let n=0;n<FFT;n++){re[reverse[n]]=(pcm[pos+n]||0)*hann[n];im[n]=0}
  for(let size=2;size<=FFT;size*=2){const half=size/2,stride=FFT/size;for(let base=0;base<FFT;base+=size)for(let j=0;j<half;j++){const a=base+j,b=a+half,t=j*stride,rr=re[b]*cosine[t]-im[b]*sine[t],ii=re[b]*sine[t]+im[b]*cosine[t];re[b]=re[a]-rr;im[b]=im[a]-ii;re[a]+=rr;im[a]+=ii}}
  for(let k=0;k<power.length;k++)power[k]=re[k]**2+im[k]**2;
  for(let b=0;b<BANDS;b++){let sum=0;for(const [k,w] of filters[b])sum+=power[k]*w;out[frame*BANDS+b]=Math.log10(1+10000*sum)}
 }
 return out;
}
export function excerpts(pcm){
 const length=Math.min(pcm.length,RATE*8);
 const starts=[Math.floor((pcm.length-length)*.15),Math.floor((pcm.length-length)*.5),Math.floor((pcm.length-length)*.85)];
 return [...new Set(starts)].map(s=>pcm.slice(s,s+length));
}
export const HEADS={sad:1,happy:0,relaxed:1,aggressive:0,party:1};
// MTG-Jamendo mood/theme model output indices, as defined in model metadata.
export const THEME_INDICES={calm:5,groovy:25,love:31,melancholic:33,romantic:43,sadTheme:44,energetic:18};
export const MODEL_KEYS=[...Object.keys(HEADS),'theme'];
export async function predict(ort,embed,heads,clips){
 const sum=Object.fromEntries([...Object.keys(HEADS),...Object.keys(THEME_INDICES)].map(k=>[k,0]));let count=0;
 for(const clip of clips){
  if(clip.length<RATE)continue;
  for(const start of new Set([0,Math.floor(Math.max(0,clip.length-PATCH)/2),Math.max(0,clip.length-PATCH)])){
   const e=await embed.run({melspectrogram:new ort.Tensor('float32',melPatch(clip,start),[1,FRAMES,BANDS])});
   try{
    for(const [key,index] of Object.entries(HEADS)){
     const h=await heads[key].run({embeddings:e.embeddings});
     const v=h.activations.data[index];if(!Number.isFinite(v))throw Error('Invalid mood prediction');
     sum[key]+=v;for(const t of Object.values(h))t.dispose?.();
    }
    const theme=await heads.theme.run({embeddings:e.embeddings});
    try{
     for(const [key,index] of Object.entries(THEME_INDICES)){
      const v=theme.activations.data[index];if(!Number.isFinite(v))throw Error('Invalid mood theme prediction');sum[key]+=v;
     }
    }finally{for(const t of Object.values(theme))t.dispose?.()}
    count++;
   }finally{for(const t of Object.values(e))t.dispose?.()}
  }
 }
 if(!count)throw Error('No valid mood prediction');
 return Object.fromEntries(Object.entries(sum).map(([k,v])=>[k,v/count]));
}
export function moodTags(p){
 // Scores are independent model activations, not calibrated probabilities.
 // Calm is low-arousal; Chill is relaxed without requiring subdued energy.
 // Hype is independent from tempo; a fast song can still be sad.
 const tags=[];
 const sad=p.sad>=.58&&p.sad>p.happy+.12||Math.max(p.sadTheme||0,p.melancholic||0)>=.32;
 const hype=p.party>=.75||p.aggressive>=.75||(p.party>=.60&&(p.energetic||0)>=.24);
 const calm=p.relaxed>=.73&&p.party<.45&&p.aggressive<.35||
     (p.calm||0)>=.25&&p.party<.45&&p.aggressive<.35;
 const chill=!calm&&!hype&&(p.relaxed>=.55||(p.groovy||0)>=.25);
 // The theme model often predicts weak "love" scores on melodic rap;
 // require substantial evidence rather than treating its top label as truth.
 const love=(p.romantic||0)>=.16||((p.love||0)>=.32&&(p.romantic||0)>=.05);
 if(chill)tags.push('Chill');
 if(love)tags.push('Love');
 if(sad)tags.push('Sad');
 if(hype)tags.push('Hype');
 if(calm)tags.push('Calm');
 // No forced label for uncertain emotion. Tempo is added separately.
 return tags;
}
