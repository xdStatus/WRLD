(function(){
'use strict';
var $=function(x){return document.getElementById(x);}, audio=$('audio'), tracks=[], byId={}, shown=[], mode='all', playlist=null, current=null, queue=[], index=-1, repeat='off', collections={liked:[],history:[],playlists:[],listeningMs:0}, revision=0, pairTimer=null, ready=false, activeRequest=0, syncBusy=false, pending=[], pageSize=60, page=0, oldFocus=null, size=0, profileScope="", profileBusy=false, profileEpoch=0, profileFetched=0, mirroredOther=false, pairNoticeTimer=null;
function api(path,method,data){var opts={method:method||'GET',credentials:'same-origin',cache:'no-store'};if(data!==undefined){opts.headers={'Content-Type':'application/json'};if(path==='api/sync')opts.headers['X-WRLD-Scope']=profileScope;opts.body=JSON.stringify(data);}return fetch('/tv/'+path,opts).then(function(r){return r.json().then(function(d){if(!r.ok){var e=Error(d.message||'WRLD Cloud request failed');e.status=r.status;e.data=d;throw e;}return d;});});}
function error(e){$('detail').textContent=e.message||'Something went wrong.';if(e.status===401)showLogin();}
var icons={play:'<svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor" focusable="false"><path d="M7 4l14 8L7 20z"/></svg>',pause:'<svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor" focusable="false"><path d="M6 4h4v16H6zM14 4h4v16h-4z"/></svg>',heart:'<svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor" focusable="false"><path d="M12 20.5 4.4 13C-1 7.6 6.6 1.2 12 7c5.4-5.8 13 .6 7.6 6z" fill="none" stroke="currentColor" stroke-width="1.8"/></svg>',liked:'<svg viewBox="0 0 24 24" aria-hidden="true" fill="currentColor" focusable="false"><path d="M12 20.5 4.4 13C-1 7.6 6.6 1.2 12 7c5.4-5.8 13 .6 7.6 6z"/></svg>'};function setIcon(id,key){$(id).innerHTML=icons[key];}function format(n){if(!isFinite(n)||n<0)n=0;return Math.floor(n/60)+':'+('0'+Math.floor(n%60)).slice(-2);}
function showLogin(){ready=false;profileEpoch++;profileScope="";profileBusy=false;mirroredOther=false;$('pairPhoneBtn').hidden=true;$('pairNotice').hidden=true;audio.pause();audio.removeAttribute('src');audio.load();current=null;tracks=[];byId={};queue=[];index=-1;pending=[];collections={liked:[],history:[],playlists:[],listeningMs:0};$('player').hidden=true;$('signout').hidden=true;$('login').hidden=false;$('status').textContent='Not connected';$('status').classList.remove('connected');document.querySelector('header nav').hidden=true;$('linkurl').textContent=location.host+'/tv/link';}
function poll(){clearTimeout(pairTimer);api('pair/status').then(function(d){if(d.ready){connect();return;}if(d.code){$('code').textContent=d.code.match(/.{1,4}/g).join('-').toUpperCase();$('loginmsg').textContent='Waiting for Google sign-in…';pairTimer=setTimeout(poll,3000);}else{startPair();}}).catch(function(e){$('loginmsg').textContent=e.message;pairTimer=setTimeout(poll,6000);});}
function startPair(){clearTimeout(pairTimer);$('loginmsg').textContent='Getting a secure code…';$('code').textContent='—';api('pair/start','POST',{}).then(poll).catch(function(e){$('loginmsg').textContent=e.message;});}
function connect(){clearTimeout(pairTimer);$('loginmsg').textContent='Loading your library…';Promise.all([api('api/tracks'),api('api/sync')]).then(function(data){tracks=data[0].tracks.sort(function(a,b){return a.title.localeCompare(b.title);});byId={};tracks.forEach(function(t){byId[t.id]=t;});collections=data[1].data;revision=data[1].revision;profileScope=data[1].scope||'';profileFetched=Date.now();ready=true;$('pairPhoneBtn').hidden=false;showConnectButton();$('login').hidden=true;$('player').hidden=false;$('signout').hidden=false;$('status').textContent='Connected';$('status').classList.add('connected');document.querySelector('header nav').hidden=false;render();$('all').focus();}).catch(function(e){showLogin();$('loginmsg').textContent=e.message;if(e.status===401)startPair();});}
function filtered(){var list=tracks;if(mode==='liked')list=collections.liked.map(function(k){return byId[k];}).filter(Boolean);else if(mode==='queueMode')list=queue.map(function(k){return byId[k];}).filter(Boolean);else if(mode==='history')list=collections.history.map(function(k){return byId[k];}).filter(Boolean);else if(mode==='playlists'){var ids=playlist?playlist.ids:collections.playlists.reduce(function(a,p){return a.concat(p.ids||[]);},[]);list=Array.from(new Set(ids)).map(function(k){return byId[k];}).filter(Boolean);}var search=$('search').value.trim().toLowerCase();return list.filter(function(t){return !search||t.title.toLowerCase().indexOf(search)!==-1;});}
function addButton(title,action,meta,id){var b=document.createElement('button');b.className='track'+(id&&current&&id===current.id?' selected':'');var n=document.createElement('span');n.className='name';n.textContent=title;b.appendChild(n);if(meta){var m=document.createElement('span');m.className='meta';m.textContent=meta;b.appendChild(m);}b.setAttribute('role','listitem');b.onclick=action;$('tracks').appendChild(b);return b;}
function render(keep){var focused=document.activeElement,sp=$('tracks').scrollTop;$('tracks').innerHTML='';['all','liked','history','playlists','queueMode'].forEach(function(m){$(m).className=m===mode?'active':'';});if(mode==='playlists'&&!playlist){$('subhead').textContent=collections.playlists.length+' playlists';addButton('All songs',function(){setMode('all');});collections.playlists.forEach(function(p){addButton(p.name,function(){playlist=p;page=0;render();},p.ids.length+' songs');});return;}shown=filtered();$('subhead').textContent=(playlist&&mode==='playlists'?playlist.name+' · ':'')+(mode==='queueMode'?'Queue · ':'')+shown.length+' songs';var start=page*pageSize;if(start>=shown.length){page=0;start=0;}if(page>0)addButton('Previous page',function(){page--;render();$('tracks').firstChild.focus();});shown.slice(start,start+pageSize).forEach(function(t){var b=addButton(t.title,function(){if(mode!=='queueMode')queue=shown.map(function(s){return s.id;});index=queue.indexOf(t.id);playCurrent();},(collections.liked.indexOf(t.id)>=0?'♥  ':'')+format(t.durationMs/1000),t.id);b.dataset.id=t.id;if(keep&&focused&&focused.dataset.id===t.id)oldFocus=b;});if(start+pageSize<shown.length)addButton('Next page',function(){page++;render();$('tracks').firstChild.focus();});if(!shown.length)$('subhead').textContent='No songs found';if(keep){$('tracks').scrollTop=sp;if(oldFocus)oldFocus.focus();oldFocus=null;}else $('tracks').scrollTop=0;}
function setMode(m){var order=['all','liked','history','playlists','queueMode'],dir=order.indexOf(m)>=order.indexOf(mode)?1:-1;mode=m;playlist=null;page=0;$('search').value='';render();Array.prototype.slice.call($('tracks').children,0,16).forEach(function(n,i){n.classList.add('stagger-row');n.style.setProperty('--delay',(140+Math.min(i,12)*42)+'ms');n.style.setProperty('--dir',(dir*100)+'%');});}
function applyOperation(s,op){if(op.type==='like'){var i=s.liked.indexOf(op.id);if(op.desired&&i<0)s.liked.push(op.id);if(!op.desired&&i>=0)s.liked.splice(i,1);}if(op.type==='history'){s.history=s.history.filter(function(k){return k!==op.id;});s.history.unshift(op.id);s.history=s.history.slice(0,500);}return s;}
function change(op){pending.push(op);applyOperation(collections,op);sendChanges();}
function sendChanges(){if(syncBusy||profileBusy||!pending.length||!ready)return;syncBusy=true;var epoch=profileEpoch,count=pending.length,snapshot=JSON.parse(JSON.stringify(collections));api('api/sync','PUT',{revision:revision,data:snapshot}).then(function(r){if(epoch!==profileEpoch)return;revision=r.revision;pending.splice(0,count);collections=r.data;pending.forEach(function(op){applyOperation(collections,op);});syncBusy=false;sendChanges();}).catch(function(e){if(epoch!==profileEpoch)return;syncBusy=false;if(e.data&&e.data.scopeChanged){switchProfile(e.data.scope||'',true);return;}if(e.status===409&&e.data.data){revision=e.data.revision;collections=e.data.data;pending.forEach(function(op){applyOperation(collections,op);});setTimeout(sendChanges,250);}else{error(e);if(e.status!==401)setTimeout(sendChanges,5000);}});}
function showConnectButton(){$('pairPhoneBtn').textContent=profileScope?'Disconnect phone':'Pair phone';if(profileScope)$('pairNotice').hidden=true;}
function clearProfilePlayback(){audio.pause();audio.removeAttribute('src');audio.load();current=null;queue=[];index=-1;repeat='off';$('repeat').textContent='Repeat off';$('nowTitle').textContent='Select a song';$('nowArtist').textContent='Choose a song';$('duration').textContent='0:00';$('elapsed').textContent='0:00';$('seek').value=0;updateSeekVisual(0);setIcon('like','heart');setIcon('play','play');}
function switchProfile(scope,other){
 var epoch=++profileEpoch,reset=other||mirroredOther;mirroredOther=other;profileScope=scope;profileBusy=true;syncBusy=false;pending=[];collections={liked:[],history:[],playlists:[],listeningMs:0};revision=0;
 if(reset)clearProfilePlayback();mode='all';playlist=null;page=0;$('search').value='';render();showConnectButton();
 return api('api/sync').then(function(r){if(epoch!==profileEpoch)return false;profileScope=r.scope||'';collections=r.data;revision=r.revision;profileFetched=Date.now();profileBusy=false;showConnectButton();if(current)setIcon('like',collections.liked.indexOf(current.id)>=0?'liked':'heart');render(true);return true;}).catch(function(e){if(epoch===profileEpoch){profileBusy=false;error(e);}return false;});
}
function refreshProfile(){if(!ready||syncBusy||profileBusy||pending.length||Date.now()-profileFetched<5000)return;profileFetched=Date.now();var epoch=profileEpoch;api('api/sync').then(function(r){if(epoch!==profileEpoch||syncBusy||pending.length)return;if((r.scope||'')!==profileScope){switchProfile(r.scope||'',true);return;}if(r.revision!==revision){collections=r.data;revision=r.revision;if(current)setIcon('like',collections.liked.indexOf(current.id)>=0?'liked':'heart');render(true);}}).catch(function(e){if(epoch===profileEpoch&&e.status===401)showLogin();});}
$('pairPhoneBtn').onclick=function(){if(!ready)return;clearTimeout(pairNoticeTimer);if(profileScope){api('api/connect','POST',{action:'end'}).then(function(){switchProfile('',false);}).catch(error);return;}api('api/connect','POST',{action:'code'}).then(function(d){$('pairNotice').textContent='Enter this code in WRLD on your phone:\n'+d.code.slice(0,4)+'-'+d.code.slice(4)+'\nExpires in 5 minutes';$('pairNotice').hidden=false;pairNoticeTimer=setTimeout(function(){$('pairNotice').hidden=true;},300000);}).catch(error);};
function updateSeekVisual(value){var position=Math.max(0,Math.min(1000,Number(value)||0)),fill=$('seekFill'),growth=Math.min(1,position/750),width=position>0?Math.round(42+118*growth):0,alpha=position>0?.78+.22*growth:0;fill.style.width=position/10+'%';fill.style.setProperty('--line-growth',String(growth));['seekTrailUp','seekTrailDown'].forEach(function(id){var trail=$(id);if(trail){trail.style.width=width+'px';trail.style.opacity=String(alpha);}});}
function playCurrent(options){if(index<0||index>=queue.length)return;var t=byId[queue[index]];if(!t)return;current=t;updateSeekVisual(0);$('seek').value=0;$('elapsed').textContent='0:00';audio.pause();audio.src=t.mediaPath;audio.load();$('nowTitle').textContent=t.title;$('nowArtist').textContent=t.artist;['nowTitle','nowArtist'].forEach(function(k){var n=$(k);n.classList.remove('changed');void n.offsetWidth;n.classList.add('changed');});$('duration').textContent=format(t.durationMs/1000);$('detail').textContent='Loading audio…';setIcon('like',collections.liked.indexOf(t.id)>=0?'liked':'heart');if(options&&options.position>0){var seekAfter=function(){audio.removeEventListener('loadedmetadata',seekAfter);if(current===t)try{audio.currentTime=Math.min(audio.duration,options.position/1000);}catch(ignore){}};if(audio.readyState>0)seekAfter();else audio.addEventListener('loadedmetadata',seekAfter);}if(!options||options.playing!==false){audio.play().catch(function(){if(current===t)$('detail').textContent='Press Play to start.';});change({type:'history',id:t.id});}else $('detail').textContent='';render(true);}
function step(delta,automatic){if(!queue.length)return;if(delta>0&&automatic&&repeat==='one'){audio.currentTime=0;audio.play().catch(error);return;}var n=index+delta;if(n>=queue.length||n<0){if(repeat!=='all'){if(automatic)$('detail').textContent='Queue finished';return;}n=(n+queue.length)%queue.length;}index=n;playCurrent();}
function shuffle(){var ids=Array.from(new Set(filtered().map(function(t){return t.id;})));if(!ids.length){$('detail').textContent='No songs to shuffle on this page';return;}queue=ids;for(var i=queue.length-1;i>0;i--){var j=Math.floor(Math.random()*(i+1)),tmp=queue[i];queue[i]=queue[j];queue[j]=tmp;}index=0;playCurrent();}
$('newcode').onclick=startPair;$('signout').onclick=function(){api('pair/logout','POST',{}).then(function(){showLogin();startPair();}).catch(error);};
['all','liked','history','playlists','queueMode'].forEach(function(m){$(m).onclick=function(){setMode(m);};});$('search').oninput=function(){page=0;render();};$('shuffle').onclick=shuffle;
$('play').onclick=function(){var b=$('play');b.classList.remove('tap-bloom');void b.offsetWidth;b.classList.add('tap-bloom');if(!current){if(shown.length){queue=shown.map(function(t){return t.id;});index=0;playCurrent();}return;}if(audio.paused){audio.play().catch(error);}else audio.pause();};$('prev').onclick=function(){if(audio.currentTime>4)audio.currentTime=0;else step(-1,false);};$('next').onclick=function(){step(1,false);};$('repeat').onclick=function(){repeat=repeat==='off'?'all':repeat==='all'?'one':'off';$('repeat').textContent='Repeat '+repeat;};$('like').onclick=function(){if(!current)return;var like=collections.liked.indexOf(current.id)<0;change({type:'like',id:current.id,desired:like});setIcon('like',like?'liked':'heart');render(true);};
audio.addEventListener('playing',function(){$('detail').textContent='';setIcon('play','pause');});audio.addEventListener('pause',function(){setIcon('play','play');});audio.addEventListener('ended',function(){step(1,true);});audio.addEventListener('error',function(){if(current)$('detail').textContent='Unable to play this song. Try another or reconnect.';});audio.addEventListener('timeupdate',function(){$('elapsed').textContent=format(audio.currentTime);if(isFinite(audio.duration)&&audio.duration>0){$('duration').textContent=format(audio.duration);$('seek').value=Math.round(audio.currentTime/audio.duration*1000);updateSeekVisual(Math.round(audio.currentTime/audio.duration*1000));}});$('seek').oninput=function(){updateSeekVisual($('seek').value);};$('seek').onchange=function(){if(isFinite(audio.duration))audio.currentTime=audio.duration*Number($('seek').value)/1000;};

function focusTarget(el){
  if(!el)return false;
  try{el.focus({preventScroll:true});}catch(ignore){el.focus();}
  if(el.parentElement===$('tracks')){
    var r=el.getBoundingClientRect(), box=$('tracks').getBoundingClientRect();
    if(r.top<box.top+4)$('tracks').scrollTop+=r.top-box.top-4;
    else if(r.bottom>box.bottom-4)$('tracks').scrollTop+=r.bottom-box.bottom+4;
  }
  return true;
}
function entryTrack(){
  var list=$('tracks'), rows=list.querySelectorAll('button'),box=list.getBoundingClientRect(),selected=list.querySelector('.selected');
  if(selected){var r=selected.getBoundingClientRect();if(r.bottom>box.top&&r.top<box.bottom)return selected;}
  for(var i=0;i<rows.length;i++){var r=rows[i].getBoundingClientRect();if(r.bottom>box.top+10&&r.top<box.bottom-10)return rows[i];}
  return rows[0]||$('shuffle');
}
var homeBridge=null,homePending=false,backgroundRequested=false;
function returnHome(){
 if(homePending)return;homePending=true;backgroundRequested=true;
 var uri='luna://com.webos.applicationManager/launch',params={id:'com.adfree.launcher'};
 function reset(){homePending=false;homeBridge=null;}
 function unavailable(){backgroundRequested=false;reset();if(/Web0S|webOS|SmartTV/i.test(navigator.userAgent)){try{window.close();}catch(ignore){}}else $('detail').textContent='Open Status TV from your television home screen.';}
 try{
   if(typeof PalmServiceBridge!=='undefined'){
     homeBridge=new PalmServiceBridge();
     homeBridge.onservicecallback=function(message){try{var result=JSON.parse(message);if(result.returnValue){reset();return;}}catch(ignore){}unavailable();};
     homeBridge.call(uri,JSON.stringify(params));setTimeout(function(){if(homePending)unavailable();},3500);return;
   }
   if(window.webOS&&webOS.service&&webOS.service.request){
     webOS.service.request('luna://com.webos.applicationManager',{method:'launch',parameters:params,onSuccess:reset,onFailure:unavailable});setTimeout(function(){if(homePending)unavailable();},3500);return;
   }
 }catch(ignore){}
 unavailable();
}
$('logoCometBtn').onclick=returnHome;
function codeOf(e){return {ArrowLeft:37,ArrowUp:38,ArrowRight:39,ArrowDown:40,Escape:27,Backspace:8,Enter:13}[e.key]||e.keyCode||e.which;}
var controlIds=['prev','play','next','like','repeat'], navIds=['logoCometBtn','all','liked','history','playlists','queueMode','search','pairPhoneBtn','signout'];
document.addEventListener('keydown',function(e){
  var k=codeOf(e), focus=document.activeElement, id=focus&&focus.id;
  if(ready&&[415,19,417,412,413].indexOf(k)>=0){e.preventDefault();if(k===415){if(current)audio.play().catch(error);else $('play').click();}else if(k===19||k===413)audio.pause();else step(k===417?1:-1,false);return;}
  if(id==='search'){
    if(k===38||k===40||k===461||k===27){
      e.preventDefault();focus.blur();focusTarget(k===40?entryTrack():$('queueMode'));return;
    }
    if(k===13){e.preventDefault();focus.blur();focusTarget(entryTrack());return;}
    // Allow cursor editing only while the search field is actually focused.
    if(k===37&&focus.selectionStart===0&&focus.selectionEnd===0){e.preventDefault();focus.blur();focusTarget($('queueMode'));return;}
    if(k===39&&focus.selectionStart===focus.value.length&&focus.selectionEnd===focus.value.length){e.preventDefault();focus.blur();focusTarget($('pairPhoneBtn'));return;}
    return;
  }
  if(k===461||k===27){if(mode==='playlists'&&playlist){e.preventDefault();playlist=null;render();focusTarget($('playlists'));}return;}
  if([37,38,39,40].indexOf(k)<0)return;
  if(!ready)return;
  var ci=controlIds.indexOf(id),ni=navIds.indexOf(id),row=focus&&focus.parentElement===$('tracks'),target=null;
  if(ci>=0){
    if(k===37)target=ci===0?entryTrack():$(controlIds[ci-1]);
    if(k===39)target=ci===controlIds.length-1?$('pairPhoneBtn'):$(controlIds[ci+1]);
    if(k===38)target=$('search');
    if(k===40)target=$('seek');
  }else if(id==='seek'){
    if(k===38)target=$('play');
    if(k===40)target=entryTrack();
    if(k===37||k===39)return; // native range adjustment
  }else if(row){
    if(k===38)target=focus.previousElementSibling||$('shuffle');
    if(k===40)target=focus.nextElementSibling||focus;
    if(k===39)target=$('prev');
    if(k===37)target=$('all');
  }else if(id==='shuffle'){
    if(k===40)target=entryTrack();
    if(k===38||k===37)target=$('all');
    if(k===39)target=$('prev');
  }else if(ni>=0){
    if(k===37)target=navIds[Math.max(0,ni-1)]&&$(navIds[Math.max(0,ni-1)]);
    if(k===39)target=$(navIds[Math.min(navIds.length-1,ni+1)]);
    if(k===40)target=ni<=4?$('shuffle'):$('play');
    if(k===38)target=focus;
  }else target=$('all');
  if(target){e.preventDefault();focusTarget(target);}
},true);
document.addEventListener('visibilitychange',function(){if(document.hidden){if(!backgroundRequested)audio.pause();}else{backgroundRequested=false;}});showLogin();poll();$('newcode').focus();

// Discoverable only while visible and signed in. Keep receiving commands even
// when paused; TV remains the sole audio owner.
var remoteAck='',remoteTimer=null,remoteBusy=false;
function remoteState(){return {ids:queue.slice(0,12000),index:index,playing:!!current&&!audio.paused&&!audio.ended,buffering:!!current&&!audio.paused&&audio.readyState<3,position:Math.round((audio.currentTime||0)*1000),duration:Math.round((isFinite(audio.duration)?audio.duration:current?current.durationMs/1000:0)*1000),repeat:repeat};}
function remoteApply(c){
 if(c.op==='queue'){
  if(!c.ids.length||c.ids.some(function(k){return !byId[k];}))return;
  queue=c.ids.slice();index=c.index;playCurrent(c);return;
 }
 if(c.op==='shuffle'){shuffle();return;}
 if(c.op==='play'){if(current)audio.play().catch(error);else $('play').click();return;}
 if(c.op==='pause'){audio.pause();return;}
 if(c.op==='next'){step(1,false);return;}
 if(c.op==='previous'){$('prev').click();return;}
 if(c.op==='seek'){if(current&&isFinite(audio.duration))audio.currentTime=Math.min(audio.duration,c.position/1000);return;}
 if(c.op==='repeat'){repeat=c.mode;$('repeat').textContent='Repeat '+repeat;return;}
 if(c.op==='nextUp'&&byId[c.id]){
  if(!current){queue=[c.id];index=0;playCurrent();return;}
  var next=index+1,found=queue.indexOf(c.id,next);if(found>=0)queue.splice(found,1);queue.splice(next,0,c.id);if(repeat==='one'){repeat='off';$('repeat').textContent='Repeat off';}render(true);return;
 }
 if(c.index<=index||queue[c.index]!==c.id)return;
 if(c.op==='jump'){index=c.index;playCurrent();}
 if(c.op==='remove'){queue.splice(c.index,1);render(true);}
 if(c.op==='move'&&c.to>index&&queue[c.to]===c.target){var id=queue.splice(c.index,1)[0];queue.splice(c.to,0,id);render(true);}
}
function remotePoll(){
 clearTimeout(remoteTimer);
 if(!ready||document.hidden||remoteBusy){remoteTimer=setTimeout(remotePoll,3500);return;}
 remoteBusy=true;
 api('api/connect','POST',{state:remoteState(),ack:remoteAck,scope:profileScope}).then(function(r){
  if(!ready||document.hidden)return;
  var scope=r.scope||'';
  function apply(){if(!ready||document.hidden||profileScope!==scope||profileBusy)return;if(r.command&&r.command.id!==remoteAck){remoteAck=r.command.id;try{remoteApply(r.command.data);}catch(e){error(e);}}refreshProfile();}
  if(scope!==profileScope)return switchProfile(scope,!!r.otherProfile).then(function(ok){if(ok)apply();});
  mirroredOther=!!r.otherProfile;apply();
 }).catch(function(e){if(e.status===401)showLogin();}).then(function(){remoteBusy=false;remoteTimer=setTimeout(remotePoll,remoteAck?1800:2800);});
}
remotePoll();
})();