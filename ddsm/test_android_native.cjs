const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(__dirname+'/android-native.js','utf8');
// Older APKs and ordinary web clients must never replace the web modules.
const old={DDSM_DeliveryMap:{web:true},DDSM_NaverMap:{web:true}};
vm.runInNewContext(source,{window:old});
assert(old.DDSM_DeliveryMap.web && old.DDSM_NaverMap.web);
assert(!old.DDSM_NativeSms);

function element(){
  const classes=new Set();
  return {classList:{add:x=>classes.add(x),contains:x=>classes.has(x),toggle:(x,v)=>v?classes.add(x):classes.delete(x)},
    style:{},clientWidth:360,clientHeight:600,append(){},addEventListener(){},closest(){return null;},
    getClientRects(){return [1]},getBoundingClientRect(){return {left:0,top:50,right:360,bottom:450,width:360,height:400}}};
}
const els=new Map(), sent=[];
const bridge={postMessage(raw){sent.push(JSON.parse(raw));}};
let dialogOpen=false;
const document={documentElement:{...element(),clientWidth:360,clientHeight:800},body:{...element(),dataset:{page:'map'}},
  head:{append(){}},getElementById(id){if(!els.has(id))els.set(id,element());return els.get(id);},
  querySelectorAll(){return dialogOpen?[{id:'proofDialog'}]:[]},createElement:element,addEventListener(){}};
const win={DDSMNative:bridge,DDSM_Address:{resolve:async()=>null},addEventListener(){}};
const ctx={window:win,document,MutationObserver:class{observe(){}},setTimeout,clearTimeout,
  requestAnimationFrame:fn=>setImmediate(fn)};
vm.runInNewContext(source,ctx);
(async()=>{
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
  bridge.onmessage({data:JSON.stringify({event:'select',key:'2026-12-22|1',id:'two',ids:['one','two']})});
  assert.equal(selected[0],'two');assert.equal(selected[1],1);
  dialogOpen=true;dm.resumeInteraction();await new Promise(setImmediate);
  assert.equal(sent.at(-1).visible,false);
  dialogOpen=false;dm.resumeInteraction();await new Promise(setImmediate);
  assert.equal(sent.at(-1).visible,true);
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
  dm.pause();await new Promise(setImmediate);assert.equal(sent.at(-1).visible,false);
  console.log('Android bridge contract: OK');
})().catch(e=>{console.error(e);process.exitCode=1;});
