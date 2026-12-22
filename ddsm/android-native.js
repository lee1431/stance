/* APK only. Older APKs and regular browsers keep their existing JS map/SMS behavior. */
(function(root){
  'use strict';
  const bridge=root.DDSMNative;
  if(!bridge || typeof bridge.postMessage!=='function')return;
  const $=id=>document.getElementById(id);
  const valid=p=>p&&Number.isFinite(p.lat)&&Number.isFinite(p.lng)&&Math.abs(p.lat)<=90&&Math.abs(p.lng)<=180;
  let seq=0, active=false, callbacks={}, roundKey='', groups=[], currentDate='', currentRound=0;
  let preview=null, previewAddress='', previewSeq=0, previewActive=false, previewTimer=0;
  let lastLayout='', lastMode='', raf=0, error='', lastPayload='', lastRect=null;
  let overlay=false,routeSupported=false,routePreview=null,routeSeq=0,screenPoint=null;
  const webSdk=root.DDSM_NaverMap?.loadSdk;
  let pending=new Map(), geocodeFailed=new Set(), geocodeInFlight=new Set(), geocodeQueue=[];
  const post=(type,data={})=>bridge.postMessage(JSON.stringify({type,...data}));
  function request(type,data={},timeout=10000){
    const requestId=String(++seq);
    return new Promise(resolve=>{
      const timeoutId=setTimeout(()=>{pending.delete(requestId);resolve(null);},timeout);
      pending.set(requestId,result=>{clearTimeout(timeoutId);resolve(result);});
      try{post(type,{...data,requestId});}catch(_){clearTimeout(timeoutId);pending.delete(requestId);resolve(null);}
    });
  }
  const nativeGeocoder={Service:{Status:{OK:'OK'},geocode({query},done){
    request('geocode',{query},4800).then(result=>done(result?'OK':'ERROR',{v2:{addresses:result?.addresses||[]}}));
  }}};
  const loadSdk=()=>Promise.resolve(nativeGeocoder);
  function status(message,failed=false){
    const el=$('deliveryMapEmpty');if(!el)return;
    el.textContent=message;el.classList.toggle('hidden',!message);el.classList.toggle('map-error',failed);
  }
  function schedule(){if(!raf)raf=requestAnimationFrame(()=>{raf=0;layout();});}
  function rectFor(el){
    if(!el||!el.getClientRects().length)return null;
    const r=el.getBoundingClientRect(), vw=document.documentElement.clientWidth, vh=document.documentElement.clientHeight;
    if(r.width<10||r.height<10||r.left<0||r.top<0||r.right>vw+1||r.bottom>vh+1)return null;
    const dialog=el.closest('dialog');
    if(dialog){const d=dialog.getBoundingClientRect();if(r.top<d.top||r.bottom>d.bottom)return null;}
    return {x:r.left,y:r.top,width:r.width,height:r.height,viewportWidth:vw};
  }
  // CSS viewport coordinates, same coordinate system as the native map rectangle.
  function controlsFor(rect){
    const ids=['mapLocate','mapFitAll','mapRefresh','mapRound','recommendRouteMap','mapAddressWarning','mapPopup','pinPopup'];
    return ids.map(id=>{
      const el=$(id);
      if(!el||el.hidden||el.classList.contains('hidden')||!el.getClientRects().length)return null;
      const r=el.getBoundingClientRect(),x=Math.max(r.left,rect.x),y=Math.max(r.top,rect.y);
      const right=Math.min(r.right,rect.x+rect.width),bottom=Math.min(r.bottom,rect.y+rect.height);
      return right>x&&bottom>y?{x,y,width:right-x,height:bottom-y}:null;
    }).filter(Boolean);
  }
  function layout(){
    const dialogs=[...document.querySelectorAll('dialog[open]')];
    let mode='', rect=null;
    if(!document.hidden&&!error){
      if(previewActive&&valid(preview)&&dialogs.length===1&&dialogs[0].id==='editDialog'){
        rect=rectFor($('addressMapCanvas'));if(rect)mode='preview';
      }else if(routePreview&&dialogs.length===1&&dialogs[0].id==='routeDialog'&&routePreview.el.isConnected){
        rect=rectFor(routePreview.el);if(rect)mode='route';
      }else if(active&&!dialogs.length&&!$('mapPanel').classList.contains('hidden')&&document.body.dataset.page==='map'){
        rect=rectFor($('deliveryMapCanvas'));if(rect)mode='delivery';
      }
    }
    if(routePreview&&(!dialogs.some(d=>d.id==='routeDialog')||!routePreview.el.isConnected))clearRoutePreview();
    const transparent=overlay&&mode==='delivery';
    if(document.documentElement.classList.contains('ddsm-native-overlay')!==transparent)
      document.documentElement.classList.toggle('ddsm-native-overlay',transparent);
    if(mode==='delivery' && lastMode!=='delivery')post('mapRender',{key:roundKey,groups});
    if(mode==='preview' && lastMode!=='preview')post('mapPreview',{point:preview,key:String(previewSeq)});
    if(mode==='route'&&lastMode!=='route')post('mapRoute',routePreview.payload);
    const payload=rect?{visible:true,...rect,mode,overlay:overlay&&mode==='delivery',controls:overlay&&mode==='delivery'?controlsFor(rect):[]}:{visible:false};
    const signature=JSON.stringify(payload);
    if(signature!==lastLayout||mode!==lastMode){post('mapLayout',payload);lastLayout=signature;}
    lastMode=mode;lastRect=rect;
  }
  function rangeLabel(items){
    const nums=[...new Set(items.map(x=>x.position))].sort((a,b)=>a-b), ranges=[];
    for(let i=0;i<nums.length;i++){const start=nums[i];let end=start;while(i+1<nums.length&&nums[i+1]===end+1)end=nums[++i];ranges.push(start===end?String(start):start+'~'+end);}
    return ranges.join(', ');
  }
  function recipientName(stop){
    const name=Array.from(String(stop.recipient||'').trim()||'미입력');
    return name.length>8?name.slice(0,8).join('')+'…':name.join('');
  }
  function groupStops(stops){
    const result=[];
    for(const stop of stops.filter(valid)){
      const group=result.find(g=>Math.hypot((stop.lat-g[0].lat)*111195,(stop.lng-g[0].lng)*111195*Math.cos(g[0].lat*Math.PI/180))<=10);
      if(group)group.push(stop);else result.push([stop]);
    }
    return result.map(g=>({lat:g[0].lat,lng:g[0].lng,ids:g.map(s=>s.id),id:(g.find(s=>s.status!=='done')||g[0]).id,
      label:rangeLabel(g),name:g.length>1?g.length+'건':recipientName(g[0]),
      status:g.every(s=>s.status==='done')?'done':g.some(s=>s.status==='done')?'mixed':'pending'}));
  }
  function queueGeocodes(stops){
    for(const s of stops){
      const key=roundKey+'|'+s.id+'|'+s.address;
      if(!valid(s)&&s.address?.length>=4&&!geocodeFailed.has(key)&&!geocodeInFlight.has(key)&&!geocodeQueue.some(g=>g.key===key))
        geocodeQueue.push({s,key,date:currentDate,round:currentRound,scope:roundKey});
    }
    pumpGeocoder();
  }
  function pumpGeocoder(){
    while(active&&geocodeInFlight.size<2&&geocodeQueue.length){
      const item=geocodeQueue.shift();if(item.scope!==roundKey)continue;
      geocodeInFlight.add(item.key);
      root.DDSM_Address.resolve(nativeGeocoder,item.s.address).then(p=>{
        if(active&&item.scope===roundKey&&p?.verified&&valid(p))callbacks.onGeocoded?.(item.date,item.round,item.s.id,item.s.address,p);
        else geocodeFailed.add(item.key);
      }).catch(()=>geocodeFailed.add(item.key)).finally(()=>{geocodeInFlight.delete(item.key);pumpGeocoder();});
    }
  }
  function render(date,stops,nextCallbacks,round){
    active=true;callbacks=nextCallbacks;currentDate=date;currentRound=round;
    const key=date+'|'+round;
    if(roundKey!==key){screenPoint=null;roundKey=key;geocodeQueue=[];geocodeFailed.clear();lastPayload='';}
    groups=groupStops(stops);
    const payload=JSON.stringify({key,groups});
    $('deliveryMapCount').textContent=round+'회차 · 지도 '+groups.length+'곳 / 전체 '+stops.length+'건';
    const notice=$('deliveryMapEmpty');
    notice.classList.toggle('map-ready',!error);
    status(error||(!stops.length?'배송지 0건 · 지도를 자유롭게 이동할 수 있습니다.':!groups.length?'배송지 위치를 확인 중입니다.':''),Boolean(error));
    if(lastPayload!==payload){lastPayload=payload;if(!previewActive&&!routePreview)post('mapRender',{key,groups});}
    schedule();queueGeocodes(stops);
  }
  function locationState(state){
    const el=$('mapLocate');el.setAttribute('aria-pressed',String(state==='active'));el.setAttribute('aria-busy',String(state==='pending'));
    el.classList.toggle('location-pending',state==='pending');
  }
  function pause(){active=false;screenPoint=null;geocodeQueue=[];lastPayload='';locationState('idle');post('mapStopLocation');schedule();}
  function fit(){if(!groups.length)return false;post('mapFit');return true;}
  function locate(notify){callbacks.notify=notify;post('mapLocate');}
  function project(point){
    const stage=$('deliveryMapStage');
    if(overlay&&screenPoint&&lastRect&&valid(point)){
      const r=stage.getBoundingClientRect();
      return {x:lastRect.x-r.left+lastRect.width*screenPoint.rx,y:lastRect.y-r.top+lastRect.height*screenPoint.ry};
    }
    return {x:stage.clientWidth/2,y:stage.clientHeight/2};
  }
  function rememberProjection(data){
    if(Number.isFinite(data.rx)&&Number.isFinite(data.ry))screenPoint=data;
  }
  function clearRoutePreview(){
    if(routePreview){routePreview.el.classList.add('hidden');routePreview.trigger.disabled=false;routePreview.trigger.textContent=routePreview.label;routePreview=null;}
  }
  function showRoutePreview(el,plan,trigger){
    if(!routeSupported)return false;
    clearRoutePreview();
    const points=plan.ordered.filter(valid).map((s,i)=>({lat:s.lat,lng:s.lng,label:String(i+1),name:recipientName(s)}));
    if(valid(plan.origin))points.unshift({lat:plan.origin.lat,lng:plan.origin.lng,label:'출발',name:''});
    const payload={key:String(++routeSeq),points,path:(plan.path||[]).filter(valid).map(p=>({lat:p.lat,lng:p.lng}))};
    routePreview={el,trigger,payload,label:trigger.textContent};
    trigger.disabled=true;trigger.textContent='추천 지도 표시 중';el.classList.remove('hidden');
    el.scrollIntoView({block:'center'});lastMode='';schedule();
    return true;
  }
  function showDraft(p){post('mapDraft',{point:p});}
  function clearDraft(){post('mapDraft',{});}
  root.DDSM_DeliveryMap=Object.freeze({render,pause,fit,fitAll:fit,locate,project,showDraft,clearDraft,
    prepareRefresh(){lastPayload='';geocodeFailed.clear();},resetInteraction(){},resumeInteraction:schedule,showRoutePreview,native:true});

  function previewStatus(message,point){
    $('addressMapEmpty').textContent=message;
    $('addressMapEmpty').classList.toggle('hidden',!message);
    $('addressMapStage').classList.toggle('hidden',!valid(point));
    $('addressMapCoordinates').textContent=valid(point)?'중앙 위치 · '+point.lat.toFixed(6)+', '+point.lng.toFixed(6):'';
    schedule();
  }
  function update(address,stored){
    previewAddress=String(address||'').trim();const id=++previewSeq;
    clearTimeout(previewTimer);preview=null;lastMode='';lastLayout='';
    const link=$('addressMapLink');link.classList.toggle('hidden',!previewAddress);
    link.href='https://map.naver.com/p/search/'+encodeURIComponent(previewAddress);
    if(valid(stored)){preview={lat:stored.lat,lng:stored.lng};previewStatus(error,preview);return;}
    if(!previewAddress){previewStatus('주소를 입력하면 위치를 확인합니다.',null);return;}
    previewStatus('주소 위치 확인 중…',null);
    previewTimer=setTimeout(async()=>{
      const p=await root.DDSM_Address.resolve(nativeGeocoder,previewAddress,{manual:true}).catch(()=>null);
      if(!previewActive||id!==previewSeq)return;
      if(!valid(p)){previewStatus('정확한 위치를 찾지 못했습니다. 배송 지도에서 길게 눌러 핀을 지정하세요.',null);return;}
      preview={lat:p.lat,lng:p.lng};
      previewStatus(error||(!p.verified?'참고 위치입니다. 중앙 핀을 직접 확인한 뒤 저장하세요.':''),preview);
    },500);
  }
  root.DDSM_NaverMap=Object.freeze({
    loadSdk,loadWebSdk:webSdk,open(address,stored){previewActive=true;update(address,stored);},update,
    close(){previewActive=false;++previewSeq;clearTimeout(previewTimer);preview=null;schedule();},
    selection(address){return previewActive&&previewAddress===String(address||'').trim()&&valid(preview)?preview:null;}
  });
  bridge.onmessage=event=>{
    let data;try{data=JSON.parse(event.data);}catch(_){return;}
    if(data.requestId&&pending.has(data.requestId)){const done=pending.get(data.requestId);pending.delete(data.requestId);done(data);return;}
    switch(data.event){
      case 'select':if(active&&data.key===roundKey&&lastMode==='delivery'){rememberProjection(data);callbacks.onSelect?.(data.id,currentRound,data.ids);schedule();}break;
      case 'longPress':if(active&&lastMode==='delivery'&&valid(data)){rememberProjection(data);callbacks.onLongPress?.({lat:data.lat,lng:data.lng});schedule();}break;
      case 'dismiss':if(active&&lastMode==='delivery'){screenPoint=null;callbacks.onDismiss?.();schedule();}break;
      case 'viewport':if(active&&data.key===roundKey&&lastMode==='delivery'){rememberProjection(data);callbacks.onViewport?.();schedule();}break;
      case 'locationState':locationState(data.state);break;
      case 'previewCenter':if(previewActive&&data.key===String(previewSeq)&&valid(data)){preview={lat:data.lat,lng:data.lng};$('addressMapCoordinates').textContent='중앙 위치 · '+data.lat.toFixed(6)+', '+data.lng.toFixed(6);}break;
      case 'mapNotice':callbacks.notify?.(data.message);break;
      case 'mapError':error=data.message;status(error,true);if(previewActive)previewStatus(error,preview);schedule();break;
    }
  };
  root.DDSM_NativeSms=Object.freeze({
    permission(){post('smsPermission');},
    async capabilities(){return (await request('smsCapabilities',{},1500))||{};},
    async send(date,waybill,phone){return (await request('smsSend',{date,waybill,phone},8000))?.status||'unknown';},
    async status(date,waybill){return (await request('smsStatus',{date,waybill},2000))?.status||'unknown';},
    async compose(phone,body,photo='',receipt=''){return (await request('smsCompose',{phone,body,photo,receipt},8000))?.status||'unknown';}
  });

  let photoCaps=null;
  root.DDSM_NativePhoto=Object.freeze({
    async save(filename,photo){
      if(!photoCaps)photoCaps=request('photoCapabilities',{},1500);
      const caps=await photoCaps;
      if(!caps?.save){photoCaps=null;return 'unsupported';}
      return (await request('photoSave',{filename,photo},10000))?.status||'unknown';
    }
  });

  document.documentElement.classList.add('ddsm-native-map');
  document.documentElement.classList.add('ddsm-native-strip');
  request('mapCapabilities',{},1500).then(caps=>{
    overlay=Boolean(caps?.overlay);routeSupported=Boolean(caps?.routePreview);
    document.documentElement.classList.toggle('ddsm-native-strip',!overlay);
    lastLayout='';schedule();
  });
  // The existing HTML controls remain actionable. Only the map rectangle is covered by MapView.
  const style=document.createElement('style');
  style.textContent=`
    .ddsm-native-strip #deliveryMapStage{display:flex;flex-direction:column;gap:4px;overflow:hidden}
    .ddsm-native-strip body[data-page=map] #deliveryMapCanvas{position:relative!important;inset:auto!important;flex:1 1 0;min-height:60px!important;height:0!important;width:100%;order:0}
    .ddsm-native-strip .map-controls{position:relative;inset:auto;order:2;flex:none;flex-direction:row;flex-wrap:wrap;gap:4px;padding:0 5px}
    .ddsm-native-strip .map-controls button{flex:1;min-width:64px;min-height:35px;padding:4px;font-size:11px}
    .ddsm-native-strip .map-controls svg{width:13px;height:13px}
    .ddsm-native-strip .map-route-recommend,.ddsm-native-strip .map-address-warning{position:relative;inset:auto;max-width:none;min-height:31px;padding:5px;margin:0 5px;flex:none;order:3}
    .ddsm-native-strip .map-mini-popup{position:relative!important;inset:auto!important;left:auto!important;top:auto!important;order:1;width:auto;max-height:40vh;overflow:auto;margin:0 5px;flex-shrink:0}
    .ddsm-native-strip #deliveryMapEmpty{order:4;position:relative!important;inset:auto!important;max-height:90px;overflow:auto;padding:5px}
    .ddsm-native-map .address-map-center-pin{display:none}
    html.ddsm-native-overlay,html.ddsm-native-overlay body[data-page=map],
    html.ddsm-native-overlay body[data-page=map] #app,
    html.ddsm-native-overlay body[data-page=map] #deliveryScreen,
    html.ddsm-native-overlay body[data-page=map] .delivery-map-view,
    html.ddsm-native-overlay body[data-page=map] #mapPanel,
    html.ddsm-native-overlay body[data-page=map] #deliveryMapStage,
    html.ddsm-native-overlay body[data-page=map] #deliveryMapCanvas{background:transparent!important;box-shadow:none!important}
    .ddsm-native-overlay #deliveryMapEmpty.map-ready{pointer-events:none}
    #nativeMapPopupClose{display:none}
    .ddsm-native-strip #nativeMapPopupClose{display:block;margin:2px auto;border:0;color:var(--text-primary);background:transparent;min-height:30px;font-weight:700}
  `;
  document.head.append(style);
  const close=document.createElement('button');close.type='button';close.id='nativeMapPopupClose';close.textContent='닫기';
  close.addEventListener('click',()=>callbacks.onDismiss?.());$('mapPopup').append(close);
  const observer=new MutationObserver(schedule);observer.observe(document.body,{subtree:true,attributes:true,attributeFilter:['class','hidden','open','style','data-page']});
  if(root.ResizeObserver){const ro=new ResizeObserver(schedule);for(const id of ['deliveryMapCanvas','deliveryMapStage','addressMapCanvas','editDialog'])ro.observe($(id));}
  root.addEventListener('resize',schedule);root.addEventListener('scroll',schedule,true);
  document.addEventListener('visibilitychange',schedule);
  root.visualViewport?.addEventListener('resize',schedule);root.visualViewport?.addEventListener('scroll',schedule);
  schedule();
})(window);
