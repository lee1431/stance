const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const source=fs.readFileSync(__dirname+'/app.js','utf8'),html=fs.readFileSync(__dirname+'/index.html','utf8');
const first=source.indexOf('  const SMS_DELIVERY_MESSAGE='),last=source.indexOf('  function bindProof()',first);
assert(first>0&&last>first);
const block=source.slice(first,last);
const completion=source.slice(source.indexOf('  async function saveProof()'),first);
assert.match(completion,/completedPhoto=proofBlob,completedReceipt=receiptBlob/);
assert.match(completion,/openDeliverySms\(completedStop,completedPhoto,target.date,completedReceipt\)/);
assert.doesNotMatch(completion,/DDSM_NativeSms|sendDeliverySms|\.send\(/);
assert.doesNotMatch(block,/\.send\(|sendDeliverySms/);
const dialog=html.slice(html.indexOf('<dialog id="deliverySmsDialog"'),html.indexOf('<dialog id="manualWaybillDialog"'));
assert.deepEqual([...dialog.matchAll(/<button id="([^"]+)"/g)].map(m=>m[1]),['smsOpen','smsSkip']);
const stop={id:'parcel',waybill:'1234567890123',recipient:'테스트 수취인',address:'테스트 주소',status:'done'};
const image={type:'image/jpeg',size:4,encoded:'DELIVERY'};
const receipt={type:'image/jpeg',size:500*1024,encoded:'RECEIPT'};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function harness(capabilities){
  const elements=new Map(),composed=[];
  let resolveCompose=null,composeResult=null;
  function get(id){
    assert(html.includes('id="'+id+'"'),'missing DOM element '+id);
    if(!elements.has(id)){
      const events={};
      elements.set(id,{value:'',textContent:'',open:false,disabled:false,hidden:false,
        addEventListener(name,fn){(events[name]??=[]).push(fn);},
        fire(name){for(const fn of events[name]||[])fn({preventDefault(){}});},
        showModal(){this.open=true;},close(){this.open=false;this.fire('close');}});
    }
    return elements.get(id);
  }
  const native=capabilities===null?undefined:{
    capabilities:async()=>capabilities,
    compose(...args){composed.push(args);return resolveCompose?resolveCompose():Promise.resolve(composeResult||(args[3]?'opened_photos':args[2]?'opened_photo':'opened_text'));},
    send(){throw Error('direct SMS must never be called');}
  };
  const ctx=vm.createContext({$:get,driverToken:'driver',window:{DDSM_NativeSms:native},navigator:{userAgent:'Android'},location:{href:''},
    recoverMapInteraction(){},dbmbMode:false,
    FileReader:class{readAsDataURL(blob){this.result='data:image/jpeg;base64,'+blob.encoded;this.onload();}}
  });
  vm.runInContext(block+'\n globalThis.smsTest={openDeliverySms,bindDeliverySms,smsPhoneNumber};',ctx);
  ctx.smsTest.bindDeliverySms();
  return {get,ctx,composed,open:(phone,p=image,r=null)=>ctx.smsTest.openDeliverySms({...stop,phone},p,'2026-12-22',r),
    close:()=>get('smsSkip').fire('click'),click:()=>get('smsOpen').fire('click'),
    defer(fn){resolveCompose=fn;},result(v){composeResult=v;},phone:ctx.smsTest.smsPhoneNumber};
}
async function run(){
  const h=harness({compose:true,multiPhoto:true});
  h.open('010-1234-5678',image,receipt);await tick();
  assert.equal(h.composed.length,0);
  assert.match(h.get('smsAttachments').textContent,/첨부 2장/);
  assert.match(h.get('smsRecipient').textContent,/테스트 수취인/);
  h.close();assert.equal(h.get('deliverySmsDialog').open,false);assert.equal(h.composed.length,0);
  for(const n of ['02-1234-5678','043-123-4567','1588-1234','0507-1234-5678','070-1234-5678','010-****-5678','0101234567','01012345678 / 01098765432','','010-1234-5678 내선 2','011-1234-5678']){
    h.open(n,image,receipt);assert.equal(h.get('smsOpen').disabled,true,n);
    h.click();await tick();assert.equal(h.composed.length,0,n);h.close();
  }
  for(const n of ['01012345678','010-1234-5678','010 1234 5678','010.1234.5678','+82 10-1234-5678','+821012345678']){
    h.open(n);assert.equal(h.phone(),'01012345678',n);assert.equal(h.get('smsOpen').disabled,false,n);h.close();
  }
  h.open('02-1234-5678',image,receipt);h.get('smsPhone').value='010-9876-5432';h.get('smsPhone').fire('input');
  h.get('smsText').value='수정한 배송 안내';h.get('smsText').fire('input');
  assert.equal(h.get('smsOpen').disabled,false);
  let release;h.defer(()=>new Promise(r=>{release=r;}));
  h.click();h.click();await tick();
  assert.equal(h.composed.length,1,'double click must not open a second draft');
  assert.deepEqual(h.composed[0],['01098765432','수정한 배송 안내','DELIVERY','RECEIPT']);
  assert.equal(h.get('smsSkip').disabled,true);
  release('opened_photos');await tick();h.defer(null);
  assert.match(h.get('smsStatus').textContent,/사진 2장/);
  h.close();
  h.open('01012345678',image);assert.match(h.get('smsAttachments').textContent,/첨부 1장/);
  h.click();await tick();assert.equal(h.composed[1][3],'','receipt from prior stop must not leak');
  h.close();
  h.open('01012345678',image,{...receipt,size:601*1024});h.click();await tick();
  assert.equal(h.composed.length,2,'invalid receipt must not silently send delivery only');
  assert.match(h.get('smsStatus').textContent,/영수증/);h.close();
  h.open('01012345678',image,receipt);h.result('opened_photo');h.click();await tick();
  assert.match(h.get('smsStatus').textContent,/첨부 결과 미확인/);h.close();
  const old=harness({compose:true});old.open('01012345678',image,receipt);await tick();
  assert.equal(old.get('smsOpen').disabled,true);assert.match(old.get('smsAttachments').textContent,/최신/);
  old.click();await tick();assert.equal(old.composed.length,0);old.close();
  old.open('01012345678',image);old.click();await tick();assert.equal(old.composed[0][2],'DELIVERY');old.close();
  const web=harness(null);web.open('01012345678',image,receipt);assert.match(web.get('smsAttachments').textContent,/직접 첨부/);
  web.click();assert.match(web.ctx.location.href,/^sms:01012345678\?body=/);
  // Historical proof reopens only after the saved receipt lookup, and does not
  // mistake arbitrary server errors for an absent optional receipt.
  assert.match(source,/openDeliverySms\(stop,photo,dayKey,receipt\)/);
  const a=source.indexOf('  async function fetchSavedReceipt('),b=source.indexOf('  let proofTarget=',a);
  let response;let query;
  const ctx=vm.createContext({URLSearchParams,DRIVER_API_BASE:'https://example.invalid/',fetch:async(url,opts)=>{query={url,opts};return response;}});
  vm.runInContext(source.slice(a,b)+'\n globalThis.lookup=fetchSavedReceipt;',ctx);
  response={ok:false,status:404,json:async()=>({ok:false,error:'저장된 영수증 사진이 없습니다.'})};
  assert.equal(await ctx.lookup('parcel','2026-12-22','token'),null);
  assert.match(query.url,/kind=receipt/);assert.equal(query.opts.headers.Authorization,'Bearer token');
  response={ok:true,headers:{get:()=> 'image/jpeg'},blob:async()=>receipt};
  assert.equal(await ctx.lookup('parcel','2026-12-22','token'),receipt);
  response={ok:false,status:404,json:async()=>({ok:false,error:'route not found'})};
  await assert.rejects(ctx.lookup('parcel','2026-12-22','token'),/route not found/);
  console.log('PASS: one composer button, skip, valid mobile, optional receipt, no stale attachment, two-photo native handshake and safe older-app fallback (mock only)');
}
run().catch(e=>{console.error(e);process.exitCode=1;});
