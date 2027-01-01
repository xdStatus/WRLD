(function(){
'use strict';
var audio=document.getElementById('audio'),canvas=document.getElementById('liveSpectrum');
if(!audio||!canvas)return;
var ctx=canvas.getContext('2d'),ac=null,analyser=null,source=null,buffer=null,ready=false,frame=0,last=0,deadline=0,w=0,h=0,started=0,signalSeen=false,attempted='',request=null,decoded=null,decodeKey='',generation=0;
if(!ctx)return;
var bars=100,levels=new Float32Array(bars),starts=new Int32Array(bars),ends=new Int32Array(bars),N=2048,real=new Float32Array(N),imag=new Float32Array(N),fft=new Uint8Array(N/2),hann=new Float32Array(N);
for(var n=0;n<N;n++)hann[n]=.5-.5*Math.cos(2*Math.PI*n/(N-1));
function size(){var r=canvas.getBoundingClientRect(),dpr=1;w=r.width;h=r.height;if(w<=0||h<=0)return;canvas.width=Math.round(w*dpr);canvas.height=Math.round(h*dpr);ctx.setTransform(dpr,0,0,dpr,0,0);}
function bands(rate,len,fftSize){for(var i=0;i<bars;i++){var p=i/(bars-1),q=Math.min(1,(i+1)/(bars-1)),lo=35,hi=Math.min(16000,rate*.45),f1=lo*Math.pow(hi/lo,p),f2=lo*Math.pow(hi/lo,q);starts[i]=Math.max(0,Math.min(len-1,Math.floor(f1*fftSize/rate)));ends[i]=Math.max(starts[i]+1,Math.min(len,Math.ceil(f2*fftSize/rate)));}}
function resume(){if(ac&&ac.resume&&ac.state!=='running'&&ac.state!=='closed'){try{var p=ac.resume();if(p&&p.catch)p.catch(function(){});}catch(ignore){}}}
function activate(){if(ready){resume();return;}var C=window.AudioContext||window.webkitAudioContext;if(!C)return;try{if(!ac)ac=new C();analyser=ac.createAnalyser();analyser.fftSize=2048;analyser.smoothingTimeConstant=.32;analyser.minDecibels=-88;analyser.maxDecibels=-18;
  // Keep a direct playback route even on TVs with an analyser that always reads zero.
  if(!source){source=ac.createMediaElementSource(audio);source.connect(ac.destination);}
  source.connect(analyser);buffer=new Uint8Array(analyser.frequencyBinCount);bands(ac.sampleRate,buffer.length,analyser.fftSize);ready=true;resume();size();
}catch(e){canvas.setAttribute('data-spectrum-state','native-unavailable');}}
window.wrldActivateSpectrum=activate;
function reset(){generation++;if(request){try{request.abort();}catch(ignore){}request=null;}decoded=null;decodeKey='';attempted='';started=0;signalSeen=false;levels.fill(0);if(ready)bands(ac.sampleRate,buffer.length,analyser.fftSize);}
audio.addEventListener('loadstart',reset);
function decodeBytes(context,bytes){return new Promise(function(resolve,reject){try{var result=context.decodeAudioData(bytes,resolve,reject);if(result&&result.then)result.then(resolve,reject);}catch(e){reject(e);}});}
function fallback(){
  var url=audio.currentSrc||audio.src;if(!url||attempted===url||decoded||!isFinite(audio.duration)||audio.duration>480)return;
  // Only use the current authenticated user-selected track, never an external source.
  var resolved;try{resolved=new URL(url,location.href);}catch(e){return;}if(resolved.origin!==location.origin||resolved.pathname.indexOf('/tv/media/')!==0)return;
  attempted=url;canvas.setAttribute('data-spectrum-state','decoding');var token=generation,controller=typeof AbortController!=='undefined'?new AbortController():null;request=controller;var opts={credentials:'same-origin',cache:'no-store'};if(controller)opts.signal=controller.signal;
  var Offline=window.OfflineAudioContext||window.webkitOfflineAudioContext,decoder=null;try{decoder=Offline?new Offline(1,1,22050):ac;}catch(e){decoder=ac;}if(!decoder)return;
  fetch(resolved.href,Object.assign({method:'HEAD'},opts)).then(function(r){
    var size=Number(r.headers.get('Content-Length'));if(!r.ok||!size||size>24000000||token!==generation)throw Error('Spectrum decode size unavailable');return fetch(resolved.href,opts);
  }).then(function(r){if(!r.ok||token!==generation)throw Error('Spectrum request failed');return r.arrayBuffer();}).then(function(bytes){if(token!==generation||bytes.byteLength>24000000)throw Error('Spectrum decode cancelled');return decodeBytes(decoder,bytes);}).then(function(b){
    if(token!==generation)return;var data=b.getChannelData(0);decoded={data:data,rate:b.sampleRate};decodeKey=url;bands(decoded.rate,fft.length,N);canvas.setAttribute('data-spectrum-state','decoded');request=null;
  }).catch(function(){if(token===generation){canvas.setAttribute('data-spectrum-state','unavailable');request=null;}});
}
function decodedFrame(){
  var data=decoded.data,rate=decoded.rate,pos=Math.floor(audio.currentTime*rate)-N/2;
  for(var i=0;i<N;i++){var v=pos+i;real[i]=(v>=0&&v<data.length?data[v]:0)*hann[i];imag[i]=0;}
  for(var i=1,j=0;i<N;i++){var bit=N>>1;for(;j&bit;bit>>=1)j^=bit;j^=bit;if(i<j){var t=real[i];real[i]=real[j];real[j]=t;}}
  for(var len=2;len<=N;len<<=1){var angle=-2*Math.PI/len,wr0=Math.cos(angle),wi0=Math.sin(angle);for(var base=0;base<N;base+=len){var wr=1,wi=0;for(var j=0;j<len/2;j++){var u=base+j,v=u+len/2,tr=real[v]*wr-imag[v]*wi,ti=real[v]*wi+imag[v]*wr;real[v]=real[u]-tr;imag[v]=imag[u]-ti;real[u]+=tr;imag[u]+=ti;var next=wr*wr0-wi*wi0;wi=wi*wr0+wr*wi0;wr=next;}}}
  for(var i=0;i<fft.length;i++){var amplitude=4*Math.sqrt(real[i]*real[i]+imag[i]*imag[i])/N,db=20*Math.log(Math.max(amplitude,1e-8))/Math.LN10;fft[i]=Math.max(0,Math.min(255,(db+88)*255/70));}return fft;
}
function draw(now){frame=0;if(document.hidden)return;frame=requestAnimationFrame(draw);var interval=1000/30;if(deadline&&now+.5<deadline)return;deadline=!deadline||now-deadline>interval*2?now+interval:deadline+interval;last=now;if(!w||!h){size();if(!w||!h)return;}ctx.clearRect(0,0,w,h);var d=Math.min(w,h),cx=w/2,cy=h/2,r=d*.302,max=d*.181,active=!audio.paused&&!audio.ended&&audio.currentTime>0,values=null;
  if(active){
    if(!started)started=now;
    if(ready&&(ac.state==='running'||typeof ac.state==='undefined')){analyser.getByteFrequencyData(buffer);for(var j=0;j<buffer.length;j++){if(buffer[j]>12){signalSeen=true;break;}}if(signalSeen){values=buffer;if(decoded){decoded=null;bands(ac.sampleRate,buffer.length,analyser.fftSize);}canvas.setAttribute('data-spectrum-state','native');}}
    if(!signalSeen&&now-started>1800){if(decoded&&decodeKey===(audio.currentSrc||audio.src))values=decodedFrame();else fallback();}
  }else started=0;
  var baseline=h*.5,pad=Math.min(14,w*.025),dx=(w-2*pad)/(bars-1),amp=h*.44;
  for(var i=0;i<bars;i++){
    var level=0;
    if(values){var a=starts[i],b=ends[i],sum=0;for(var k=a;k<b;k++)sum+=values[k]*values[k];level=Math.sqrt(sum/Math.max(1,b-a))/255;level=Math.pow(Math.max(0,(level-.045)/.955),1.12);}
    levels[i]+=(level-levels[i])*(level>levels[i]?.70:.32);
  }
  function y(i){return baseline-(i%2===0?1:-1)*levels[i]*amp;}
  ctx.beginPath();ctx.moveTo(pad,y(0));
  for(var i=0;i<bars-1;i++){var x1=pad+i*dx,x2=x1+dx;ctx.quadraticCurveTo(x1,y(i),(x1+x2)*.5,(y(i)+y(i+1))*.5);}
  ctx.lineTo(w-pad,y(bars-1));ctx.globalAlpha=values?1:.5;ctx.strokeStyle='#fff';ctx.lineWidth=2;ctx.lineJoin='round';ctx.lineCap='round';ctx.stroke();ctx.globalAlpha=1;

}
function start(){if(!frame&&!document.hidden)frame=requestAnimationFrame(draw);}
audio.addEventListener('play',function(){activate();start();});audio.addEventListener('playing',function(){resume();size();start();});
window.addEventListener('resize',size);document.addEventListener('visibilitychange',function(){if(document.hidden){if(frame)cancelAnimationFrame(frame);frame=0;canvas.width=1;canvas.height=1;w=h=deadline=0;}else{size();start();}});size();start();
})();
