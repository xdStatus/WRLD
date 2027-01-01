(function(){'use strict';
var canvas=document.getElementById('starfield'),ctx=canvas.getContext('2d',{alpha:false,desynchronized:true});
if(!ctx)return;
var stars=[],w=0,h=0,frame=0,deadline=0,last=0,frames=0,twinkling=0,FPS=30,buckets=[[],[],[],[],[],[]];
function random(a,b){return a+Math.random()*(b-a);}
function resize(){
 if(document.hidden)return;
 var nw=Math.max(1,canvas.clientWidth),nh=Math.max(1,window.innerHeight);
 if(w===nw&&h===nh&&canvas.width===nw)return;
 var ow=w,oh=h;w=nw;h=nh;canvas.width=w;canvas.height=h;
 if(stars.length&&ow>0&&oh>0)stars.forEach(function(s){s.x*=w/ow;s.y*=h/oh;});
 if(!stars.length){var count=Math.max(240,Math.min(460,Math.round(w*h/4200)));
 for(var i=0;i<count;i++){var z=Math.random(),bright=z>.83;stars.push({x:random(0,w),y:random(0,h),r:bright?random(.95,1.45):random(.35,.85),base:random(.65,1),speed:1.5+z*4.5,phase:random(0,Math.PI*2),freq:random(.8,2.35),twinkle:Math.random()<.35,bright:bright,glint:bright&&Math.random()<.4});}}
 deadline=last=0;
}
function start(){if(!frame&&!document.hidden)frame=requestAnimationFrame(draw);}
function draw(now){
 frame=0;if(document.hidden)return;start();var interval=1000/FPS;if(deadline&&now+.5<deadline)return;
 var dt=Math.min(.07,last?(now-last)/1000:interval/1000);last=now;deadline=!deadline||now-deadline>interval*2?now+interval:deadline+interval;
 ctx.globalAlpha=1;ctx.fillStyle='#000';ctx.fillRect(0,0,w,h);ctx.fillStyle='#fff';
 for(var b=0;b<buckets.length;b++)buckets[b].length=0;twinkling=0;
 for(var i=0;i<stars.length;i++){var s=stars[i];s.x-=s.speed*dt;if(s.x<-5)s.x=w+4;
 var p=.5+.5*Math.sin(now*.001*s.freq*2*Math.PI+s.phase),intensity=s.twinkle?.31+.69*p*p:.70+.30*p,alpha=Math.min(1,s.base*intensity*(s.bright?1.4:1.1));
 var band=Math.min(5,Math.max(0,Math.floor(alpha*6)));buckets[band].push(s);s.spark=s.glint&&p>.95;if(s.spark)twinkling++;
 }
 for(var b=0;b<buckets.length;b++){ctx.globalAlpha=(b+1)/6;ctx.beginPath();var a=buckets[b];for(var i=0;i<a.length;i++){var s=a[i];ctx.moveTo(s.x+s.r,s.y);ctx.arc(s.x,s.y,s.r,0,Math.PI*2);}
 ctx.fill();}
 ctx.globalAlpha=.75;ctx.beginPath();for(var i=0;i<stars.length;i++){var s=stars[i];if(s.spark){ctx.rect(s.x-2.4,s.y-.35,4.8,.7);ctx.rect(s.x-.35,s.y-2.4,.7,4.8);}}ctx.fill();ctx.globalAlpha=1;frames++;
}
window.addEventListener('resize',resize);document.addEventListener('visibilitychange',function(){if(document.hidden){if(frame)cancelAnimationFrame(frame);frame=0;canvas.width=1;canvas.height=1;deadline=last=0;}else{resize();start();}});
window.__wrldStarStatus=function(){return{frames:frames,numberOfStars:stars.length,direction:'right-to-left',twinkling:twinkling,targetFPS:FPS};};resize();start();
})();