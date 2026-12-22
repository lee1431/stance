const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const {webcrypto}=require('node:crypto');
const source=fs.readFileSync(__dirname+'/app.js','utf8');
const html=fs.readFileSync(__dirname+'/index.html','utf8');
const slice=(a,b)=>source.slice(source.indexOf(a),source.indexOf(b,source.indexOf(a)));
const elements=new Map();
const rounds=[{no:1,stops:[]},{no:2,stops:[]}];
const calls=[];
let serial=0,saveCount=0,persistOk=true,mode='missing',deferred=null,respMaster='';
function get(id){
  assert(html.includes('id="'+id+'"'),id);
  if(!elements.has(id))elements.set(id,{
    value:'',textContent:'',disabled:false,open:false,addEventListener(){},
    reset(){for(const name of ['Number','Recipient','Address','Phone'])get('manualWaybill'+name).value='';},
    close(){this.open=false;}
  });
  return elements.get(id);
}
const missing='해당 날짜 원본 데이터에서 운송장을 찾지 못했습니다.';
const context=vm.createContext({
  $:get,crypto:webcrypto,window:{},navigator:{},recentScanTimes:new Map(),scanVibration:false,
  day:()=>({rounds}),round:()=>rounds[0],stops:()=>rounds[0].stops,
  canEditDay:()=>context.date==='2026-12-22',requireToday:()=>context.date==='2026-12-22',
  driverToken:'d_test_token',syncedDate:'2026-12-22',date:'2026-12-22',syncEpoch:1,syncBlocked:false,
  scanWorkerActive:false,pendingScans:[],dbmbLookup:false,dbmbCapture:false,proofBusy:false,
  centerDisplay:()=> '테스트센터',openDriverDialog:id=>{get(id).open=true;},
  clean:(value,max)=>String(value??'').trim().slice(0,max),makeId:()=> 'id'+(++serial),
  render(){},toast(){},persist(){saveCount++;return persistOk;},
  DRIVER_API_BASE:'https://example.invalid/driver/',
  invalidateDriverAuth(){context.driverToken='';},
  fetch:async url=>{
    calls.push(url);
    if(deferred)await deferred;
    if(mode==='network')throw Error('offline');
    const master=respMaster||new URL(url).searchParams.get('barcode').slice(0,13);
    if(mode==='found')return {ok:true,status:200,json:async()=>({ok:true,master_waybill:master,recipient:'원본 수취인',address:'원본 주소',phone:'01022223333'})};
    if(mode==='other404')return {ok:false,status:404,json:async()=>({ok:false,error:'route not found'})};
    if(mode==='conflict')return {ok:false,status:409,json:async()=>({ok:false,error:'중복 원본'})};
    return {ok:false,status:404,json:async()=>({ok:false,error:missing})};
  }
});
vm.runInContext(fs.readFileSync(__dirname+'/waybill.js','utf8'),context);
vm.runInContext(slice('  function addWaybill(', '  // Play an original')+
  slice('  async function lookupWaybill(', '  async function drainScanQueue()')+
  '\n globalThis.api={openManualWaybill,makeSampleWaybill,saveManualWaybill,registerExistingManualItem,lookupWaybill};',context);
const api=context.api,event={preventDefault(){}};
function enter(n,name='직접 수취인',address='충주시 테스트 주소',phone='01012345678'){
  api.openManualWaybill();
  get('manualWaybillNumber').value=n;
  get('manualWaybillRecipient').value=name;
  get('manualWaybillAddress').value=address;
  get('manualWaybillPhone').value=phone;
}
function count(){return rounds[0].stops.length;}
async function run(){
  enter('123');await api.saveManualWaybill(event);assert.equal(count(),0);assert.equal(calls.length,0);
  enter('9990000000001','','');await api.saveManualWaybill(event);assert.equal(count(),0);assert.match(get('manualWaybillStatus').textContent,/수취인과 배송 주소/);
  enter('9990000000001');await api.saveManualWaybill(event);
  assert.equal(count(),1);assert.match(rounds[0].stops[0].id,/^manual-/);assert.equal(rounds[0].stops[0].recipient,'직접 수취인');
  assert.equal(rounds[0].stops[0].phone,'01012345678');assert.equal(rounds[0].stops[0].status,'pending');assert.equal(get('manualWaybillDialog').open,false);
  let prior=calls.length;enter('9990000000001');await api.saveManualWaybill(event);assert.equal(count(),1);assert.equal(calls.length,prior);
  rounds[1].stops.push({id:'other',waybill:'9990000000002'});
  enter('9990000000002');await api.saveManualWaybill(event);assert.equal(count(),1);assert.equal(calls.length,prior);
  for(const bad of ['network','other404','conflict']){
    mode=bad;enter('9990000000003');await api.saveManualWaybill(event);assert.equal(count(),1,bad);assert.equal(get('manualWaybillDialog').open,true);
  }
  mode='found';enter('9990000000003');await api.saveManualWaybill(event);
  assert.equal(count(),2);assert.equal(rounds[0].stops[1].recipient,'원본 수취인');assert.doesNotMatch(rounds[0].stops[1].id,/^manual-/);
  api.openManualWaybill();api.makeSampleWaybill();const sample=get('manualWaybillNumber').value;assert.match(sample,/^999\d{10}$/);
  assert.equal(get('manualWaybillRecipient').value,'테스트 수취인');assert.equal(get('manualWaybillPhone').value,'');
  get('manualWaybillAddress').value='테스트 주소';await api.saveManualWaybill(event);
  assert.equal(count(),2);assert.match(get('manualWaybillStatus').textContent,/샘플번호가 센터 원본/);
  mode='missing';await api.saveManualWaybill(event);
  assert.equal(count(),3);assert.equal(rounds[0].stops[2].waybill,sample);
  const parse=context.window.DDSM_Waybill.parse;
  assert.equal(api.registerExistingManualItem(parse('9990000000001001')).stop.id,rounds[0].stops[0].id);
  assert.equal(rounds[0].stops[0].scannedItems[0],'001');
  assert.match(api.registerExistingManualItem(parse('9990000000001001')).error,/이미 등록/);
  assert.equal(api.registerExistingManualItem(parse('9990000000004001')),null);
  enter('9990000000004');persistOk=false;await api.saveManualWaybill(event);assert.equal(count(),3);persistOk=true;
  enter('9990000000005');let release;deferred=new Promise(r=>{release=r;});
  const p=api.saveManualWaybill(event);context.syncEpoch++;release();await p;deferred=null;
  assert.equal(count(),3);assert.match(get('manualWaybillStatus').textContent,/변경/);
  context.date='2026-12-21';enter('9990000000006');await api.saveManualWaybill(event);assert.equal(count(),3);
  assert.match(source,/!isManualStop\(stop\) && addressChanged/);
  assert.ok(saveCount>0);
  console.log('PASS: manual/sample waybills, source-first lookup, per-day duplicates, no fake fallback on API failures, private edits, existing manual scan, context changes');
}
run().catch(e=>{console.error(e);process.exitCode=1;});
