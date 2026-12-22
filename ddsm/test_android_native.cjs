const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(__dirname+'/android-native.js','utf8');
// Older APKs and ordinary web clients must never replace the web modules.
const old={DDSM_DeliveryMap:{web:true},DDSM_NaverMap:{web:true}};
vm.runInNewContext(source,{window:old});
assert(old.DDSM_DeliveryMap.web && old.DDSM_NaverMap.web);
assert(!old.DDSM_NativeSms);
assert(!old.DDSM_NativePhoto);

function element(rect={left:0,top:50,right:360,bottom:450,width:360,height:400}){
  const classes=new Set();
  return {classList:{add:x=>classes.add(x),remove:x=>classes.delete(x),contains:x=>classes.has(x),toggle:(x,v)=>v?classes.add(x):classes.delete(x)},
    isConnected:true,style:{},setAttribute(){},scrollIntoView(){},clientWidth:360,clientHeight:600,append(){},addEventListener(){},closest(){return null;},
    getClientRects(){return [1]},getBoundingClientRect(){return rect}};
}
const els=new Map(), sent=[];
const bridge={postMessage(raw){sent.push(JSON.parse(raw));}};
let dialogOpen=false,dialogId='proofDialog';
const document={documentElement:{...element(),clientWidth:360,clientHeight:800},body:{...element(),dataset:{page:'map'}},
  head:{append(){}},getElementById(id){if(!els.has(id))els.set(id,element());return els.get(id);},
  querySelectorAll(){return dialogOpen?[{id:dialogId}]:[]},createElement:element,addEventListener(){}};
const win={DDSMNative:bridge,DDSM_Address:{resolve:async()=>null},addEventListener(){}};
const ctx={window:win,document,MutationObserver:class{observe(){}},setTimeout,clearTimeout,
  requestAnimationFrame:fn=>setImmediate(fn)};
vm.runInNewContext(source,ctx);
(async()=>{
  const cap=sent.find(x=>x.type==='mapCapabilities');
  // Legacy APK starts in strip mode, until its capability response enables overlay.
  assert(document.documentElement.classList.contains('ddsm-native-strip'));
  bridge.onmessage({data:JSON.stringify({requestId:cap.requestId,overlay:true,routePreview:true})});
  await Promise.resolve();
  for(const id of ['mapPopup','pinPopup','mapAddressWarning'])document.getElementById(id).classList.add('hidden');
  els.set('mapLocate',element({left:260,top:60,right:350,bottom:100,width:90,height:40}));
  let selected=null;
  const dm=win.DDSM_DeliveryMap;
  dm.render('2026-12-22',[
    {id:'one',position:1,lat:36.99,lng:127.9,status:'done'},
    {id:'two',position:2,lat:36.990001,lng:127.9,status:'pending'},
    {id:'three',position:3,lat:37,lng:127.91,status:'pending'}
  ],{onSelect:(...args)=>{selected=args;}},1);
  await new Promise(setImmediate);
  const render=sent.find(x=>x.type==='mapRender');
  assert.equal(render.groups.length,2);
  assert.equal(render.groups[0].label,'1~2');
  assert.equal(render.groups[0].id,'two');
  assert.equal(render.groups[0].status,'mixed');
  assert.equal(sent.at(-1).visible,true);
  assert.equal(sent.at(-1).overlay,true);
  assert(sent.at(-1).controls.some(r=>r.x===260&&r.y===60&&r.width===90));
  assert(document.documentElement.classList.contains('ddsm-native-overlay'));
  bridge.onmessage({data:JSON.stringify({event:'select',key:'2026-12-22|1',id:'two',ids:['one','two'],rx:0.25,ry:0.75})});
  assert.equal(selected[0],'two');assert.equal(selected[1],1);
  const xy=dm.project({lat:36.990001,lng:127.9});assert.equal(xy.x,90);assert.equal(xy.y,300);
  document.getElementById('mapPopup').classList.toggle('hidden',false);
  dm.resumeInteraction();await new Promise(setImmediate);
  assert(sent.at(-1).controls.some(r=>r.width===360&&r.height===400));
  document.getElementById('mapPopup').classList.add('hidden');
  dialogOpen=true;dm.resumeInteraction();await new Promise(setImmediate);
  assert.equal(sent.at(-1).visible,false);
  dialogOpen=false;dm.resumeInteraction();await new Promise(setImmediate);
  assert.equal(sent.at(-1).visible,true);
  dialogOpen=true;dialogId='routeDialog';
  const route=element({left:10,top:90,right:350,bottom:350,width:340,height:260});
  const trigger=element();trigger.textContent='추천 순번 지도 보기';
  assert(dm.showRoutePreview(route,{origin:{lat:36.9,lng:127.9},ordered:[{lat:37,lng:127.91,recipient:'수취인'}]},trigger));
  await new Promise(setImmediate);
  assert.equal(sent.find(x=>x.type==='mapRoute').points.length,2);
  assert.equal(sent.at(-1).mode,'route');assert.equal(sent.at(-1).overlay,false);
  dialogOpen=false;dm.resumeInteraction();await new Promise(setImmediate);
  assert.equal(sent.at(-1).mode,'delivery');assert.equal(trigger.disabled,false);
  const sms=win.DDSM_NativeSms.send('2026-12-22','1234567890123','01000000000');
  const req=sent.at(-1);assert.equal(req.type,'smsSend');
  bridge.onmessage({data:JSON.stringify({requestId:req.requestId,status:'submitted'})});
  assert.equal(await sms,'submitted');
  const caps=win.DDSM_NativeSms.capabilities();
  let call=sent.at(-1);assert.equal(call.type,'smsCapabilities');
  bridge.onmessage({data:JSON.stringify({requestId:call.requestId,compose:true,multiPhoto:true,sendStatus:true})});
  assert.equal((await caps).multiPhoto,true);
  const state=win.DDSM_NativeSms.status('2026-12-22','1234567890123');
  call=sent.at(-1);assert.equal(call.type,'smsStatus');
  bridge.onmessage({data:JSON.stringify({requestId:call.requestId,status:'sent'})});
  assert.equal(await state,'sent');
  const draft=win.DDSM_NativeSms.compose('01000000000','문자 내용','/9j/2Q==','receipt-base64');
  call=sent.at(-1);assert.equal(call.type,'smsCompose');assert.equal(call.phone,'01000000000');assert.equal(call.body,'문자 내용');assert.equal(call.photo,'/9j/2Q==');assert.equal(call.receipt,'receipt-base64');
  bridge.onmessage({data:JSON.stringify({requestId:call.requestId,status:'opened_photos'})});
  assert.equal(await draft,'opened_photos');
  const photo=win.DDSM_NativePhoto.save('DDSM-2026-12-23-parcel.jpg','/9j/2Q==');
  call=sent.at(-1);assert.equal(call.type,'photoCapabilities');
  bridge.onmessage({data:JSON.stringify({requestId:call.requestId,save:true})});
  await new Promise(setImmediate);
  call=sent.at(-1);assert.equal(call.type,'photoSave');assert.equal(call.filename,'DDSM-2026-12-23-parcel.jpg');assert.equal(call.photo,'/9j/2Q==');
  bridge.onmessage({data:JSON.stringify({requestId:call.requestId,status:'saved'})});
  assert.equal(await photo,'saved');
  const receipt=win.DDSM_NativePhoto.save('DDSM-2026-12-23-parcel-receipt.jpg','receipt-base64');
  await new Promise(setImmediate);
  call=sent.at(-1);assert.equal(call.type,'photoSave');
  bridge.onmessage({data:JSON.stringify({requestId:call.requestId,status:'error'})});
  assert.equal(await receipt,'error');
  dm.pause();await new Promise(setImmediate);assert.equal(sent.at(-1).visible,false);
  console.log('Android bridge contract: OK');
})().catch(e=>{console.error(e);process.exitCode=1;});
