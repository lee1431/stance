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
assert.match(dialog,/<h2 id="deliverySmsTitle" tabindex="-1" autofocus>/);
assert.match(dialog,/<input id="smsPhone" type="tel"/);
assert.doesNotMatch(dialog,/<input id="smsPhone"[^>]*(?:autofocus|readonly|inputmode="none")/);
assert.deepEqual([...dialog.matchAll(/<button id="([^"]+)"/g)].map(m=>m[1]),['smsOpen','smsSkip']);
const stop={id:'parcel',waybill:'1234567890123',recipient:'테스트 수취인',address:'테스트 주소',status:'done'};
const image={type:'image/jpeg',size:4,encoded:'DELIVERY'};
const receipt={type:'image/jpeg',size:500*1024,encoded:'RECEIPT'};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function harness(capabilities){
  const elements=new Map(),composed=[];
  let resolveCompose=null,composeResult=null,resolvePayment=null,focused=null;
  const account={bank:'테스트은행',account:'001-2345-6789-01',holder:'테스트예금주'};
  let payment={ok:true,account,cod_amount:5500},paymentStatus=200,lookupData=null;
  function get(id){
    assert(html.includes('id="'+id+'"'),'missing DOM element '+id);
    if(!elements.has(id)){
      const events={};
      elements.set(id,{value:'',textContent:'',open:false,disabled:false,hidden:false,
        addEventListener(name,fn){(events[name]??=[]).push(fn);},
        fire(name){for(const fn of events[name]||[])fn({preventDefault(){}});},
        focus(){focused=id;},showModal(){this.open=true;focused='smsPhone';},close(){this.open=false;this.fire('close');}});
    }
    return elements.get(id);
  }
  const native=capabilities===null?undefined:{
    capabilities:async()=>capabilities,
    compose(...args){composed.push(args);return resolveCompose?resolveCompose():Promise.resolve(composeResult||(args[3]?'opened_photos':args[2]?'opened_photo':'opened_text'));},
    send(){throw Error('direct SMS must never be called');}
  };
  const ctx=vm.createContext({$:get,driverToken:'driver',window:{DDSM_NativeSms:native},navigator:{userAgent:'Android'},location:{href:''},
    DRIVER_API_BASE:'https://example.invalid/',URLSearchParams,fetch:async()=>({ok:paymentStatus===200,status:paymentStatus,json:async()=>resolvePayment?resolvePayment():payment}),
    recoverMapInteraction(){},dbmbMode:false,
    lookupWaybill:async()=>lookupData,
    FileReader:class{readAsDataURL(blob){this.result='data:image/jpeg;base64,'+blob.encoded;this.onload();}}
  });
  vm.runInContext(block+'\n globalThis.smsTest={openDeliverySms,bindDeliverySms,smsPhoneNumber};',ctx);
  ctx.smsTest.bindDeliverySms();
  return {get,ctx,composed,open:(phone,p=image,r=null)=>ctx.smsTest.openDeliverySms({...stop,phone},p,'2026-12-22',r),
    focused:()=>focused,close:()=>get('smsSkip').fire('click'),click:()=>get('smsOpen').fire('click'),
    defer(fn){resolveCompose=fn;},result(v){composeResult=v;},phone:ctx.smsTest.smsPhoneNumber,
    payment(v,status=200){payment=v;paymentStatus=status;},source(v){lookupData=v;ctx.window.DDSM_Waybill={};},deferPayment(fn){resolvePayment=fn;},account};
}
async function run(){
  const h=harness({compose:true,multiPhoto:true,safeNumber:true});
  h.open('010-1234-5678',image,receipt);
  assert.equal(h.focused(),'deliverySmsTitle','opening focuses a non-editable heading');
  h.get('smsPhone').focus();
  await tick();
  assert.equal(h.focused(),'smsPhone','async payment/capability results must not steal user focus');
  assert.equal(h.composed.length,0);
  assert.match(h.get('smsAttachments').textContent,/첨부 2장/);
  assert.match(h.get('smsRecipient').textContent,/테스트 수취인/);
  h.close();assert.equal(h.get('deliverySmsDialog').open,false);assert.equal(h.composed.length,0);
  for(const n of ['02-1234-5678','043-123-4567','1588-1234','050-123-4567','070-1234-5678','010-****-5678','0101234567','01012345678 / 01098765432','','010-1234-5678 내선 2','011-1234-5678']){
    h.open(n,image,receipt);assert.equal(h.get('smsOpen').disabled,true,n);
    h.click();await tick();assert.equal(h.composed.length,0,n);h.close();
  }
  for(const n of ['01012345678','010-1234-5678','010 1234 5678','010.1234.5678','+82 10-1234-5678','+821012345678']){
    h.open(n);await tick();assert.equal(h.phone(),'01012345678',n);assert.equal(h.get('smsOpen').disabled,false,n);h.close();
  }
  const safe=harness({compose:true,multiPhoto:true,safeNumber:true});
  for(const [n,normalized] of [['050-12345-6789','050123456789'],['0507-1234-5678','050712345678'],['05012345678','05012345678']]){
    safe.open(n);await tick();assert.equal(safe.phone(),normalized);assert.equal(safe.get('smsOpen').disabled,false);
    safe.click();await tick();assert.equal(safe.composed.at(-1)[0],normalized);safe.close();
  }
  const sourcePhone=harness({compose:true,multiPhoto:true,safeNumber:true});
  sourcePhone.source({recipient:'테스트 수취인',phone:'050-12345-6789'});
  sourcePhone.open('');await tick();assert.equal(sourcePhone.phone(),'050123456789');sourcePhone.close();
  sourcePhone.source({recipient:'다른 고객',phone:'050-12345-6789'});
  sourcePhone.open('');await tick();assert.equal(sourcePhone.phone(),'');sourcePhone.close();
  const oldSafe=harness({compose:true,multiPhoto:true});
  oldSafe.open('050-12345-6789');await tick();assert.equal(oldSafe.get('smsOpen').disabled,true);
  assert.match(oldSafe.get('smsPhoneHint').textContent,/업데이트/);oldSafe.click();await tick();assert.equal(oldSafe.composed.length,0);oldSafe.close();
  safe.payment({ok:true,account:safe.account,cod_amount:null,recipient_phone:'050-12345-6789'});
  safe.open('');await tick();assert.equal(safe.phone(),'050123456789');assert.equal(safe.get('smsOpen').disabled,false);safe.close();
  safe.open('010-1234-5678');await tick();assert.equal(safe.phone(),'01012345678');safe.close();
  let releasePhone;
  safe.deferPayment(()=>new Promise(r=>{releasePhone=r;}));
  safe.open('');await tick();safe.get('smsPhone').value='010-9876-5432';safe.get('smsPhone').fire('input');
  releasePhone({ok:true,recipient_phone:'050-12345-6789'});await tick();assert.equal(safe.phone(),'01098765432');safe.close();safe.deferPayment(null);
  h.open('02-1234-5678',image,receipt);await tick();h.get('smsPhone').value='010-9876-5432';h.get('smsPhone').fire('input');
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
  h.open('01012345678',image);await tick();assert.match(h.get('smsAttachments').textContent,/첨부 1장/);
  h.click();await tick();assert.equal(h.composed[1][3],'','receipt from prior stop must not leak');
  h.close();
  h.open('01012345678',image,{...receipt,size:601*1024});await tick();h.click();await tick();
  assert.equal(h.composed.length,2,'invalid receipt must not silently send delivery only');
  assert.match(h.get('smsStatus').textContent,/영수증/);h.close();
  h.open('01012345678',image,receipt);await tick();h.result('opened_photo');h.click();await tick();
  assert.match(h.get('smsStatus').textContent,/첨부 결과 미확인/);h.close();
  const old=harness({compose:true});old.open('01012345678',image,receipt);await tick();
  assert.equal(old.get('smsOpen').disabled,true);assert.match(old.get('smsAttachments').textContent,/최신/);
  old.click();await tick();assert.equal(old.composed.length,0);old.close();
  old.open('01012345678',image);await tick();old.click();await tick();assert.equal(old.composed[0][2],'DELIVERY');old.close();
  const web=harness(null);web.open('01012345678',image,receipt);await tick();assert.match(web.get('smsAttachments').textContent,/직접 첨부/);
  web.click();assert.match(web.ctx.location.href,/^sms:01012345678\?body=/);
  const pay=harness({compose:true,multiPhoto:true});
  pay.open('01012345678',image,receipt);await tick();
  assert.equal(pay.get('smsType').value,'delivery','payment is still opt-in');
  assert.equal(pay.get('smsAmount').value,'5500');
  assert.equal(pay.get('smsBank').value,pay.account.bank);
  assert.equal(pay.get('smsAccount').value,pay.account.account,'preserve leading zeros and hyphens in account field');
  pay.get('smsType').value='payment';pay.get('smsType').fire('change');
  assert.match(pay.get('smsText').value,/5,500원/);
  assert.match(pay.get('smsText').value,/테스트예금주/);
  assert.ok(pay.get('smsText').value.includes('계좌번호: '+pay.account.account),'keep the exact account in the SMS preview');
  assert.equal(pay.get('smsOpen').disabled,false);
  pay.click();await tick();assert.match(pay.composed[0][1],/5,500원/);
  assert.ok(pay.composed[0][1].includes('계좌번호: '+pay.account.account),'keep the exact account in the native SMS composer');pay.close();
  pay.payment({ok:true,account:pay.account,cod_amount:null});
  pay.open('01012345678');await tick();pay.get('smsType').value='payment';pay.get('smsType').fire('change');
  assert.equal(pay.get('smsAmount').value,'');assert.equal(pay.get('smsOpen').disabled,true);
  pay.get('smsAmount').value='6000';pay.get('smsAmount').fire('input');
  assert.equal(pay.get('smsOpen').disabled,false);pay.close();
  pay.payment({ok:true,account:null,cod_amount:5500});
  pay.open('01012345678');await tick();pay.get('smsType').value='payment';pay.get('smsType').fire('change');
  assert.equal(pay.get('smsOpen').disabled,true);pay.close();
  let completePayment;
  pay.deferPayment(()=>new Promise(r=>{completePayment=r;}));
  pay.open('01012345678');pay.get('smsType').value='payment';pay.get('smsType').fire('change');
  await tick();assert.equal(pay.get('smsOpen').disabled,true);
  pay.get('smsAmount').value='7000';pay.get('smsAmount').fire('input');
  completePayment({ok:true,account:pay.account,cod_amount:5500});await tick();
  assert.equal(pay.get('smsAmount').value,'7000','late lookup cannot override driver amount');
  assert.match(pay.get('smsText').value,/7,000원/);pay.close();
  pay.deferPayment(()=>new Promise(r=>{completePayment=r;}));
  pay.open('01012345678');await tick();pay.close();
  pay.deferPayment(null);pay.payment({ok:true,account:null,cod_amount:null});
  pay.open('01012345678');await tick();
  completePayment({ok:true,account:pay.account,cod_amount:9999});await tick();
  assert.equal(pay.get('smsBank').value,'');assert.equal(pay.get('smsAmount').value,'');pay.close();
  pay.payment(null,404);pay.open('01012345678');await tick();
  pay.get('smsType').value='payment';pay.get('smsType').fire('change');
  assert.equal(pay.get('smsBank').readOnly,false,'uninstalled API preserves manual payment');
  for(const [id,value] of [['smsBank','테스트은행'],['smsAccount','123-456789-01'],['smsHolder','예금주'],['smsAmount','3000']]){
    pay.get(id).value=value;pay.get(id).fire('input');
  }
  assert.equal(pay.get('smsOpen').disabled,false);pay.close();
  // The selected center's two templates retain their literal layout and replace payment variables.
  const center=harness({compose:true,multiPhoto:true});
  const templates={delivery:'우리센터 배송 완료\n감사합니다!',payment:'배송 완료\n착불 {착불금액}원\n{은행명} {계좌번호}\n{예금주}에게 부탁드립니다.'};
  center.payment({ok:true,account:center.account,cod_amount:5500,templates});
  center.open('01012345678');assert.equal(center.get('smsOpen').disabled,true,'wait for center template before composing');
  await tick();assert.equal(center.get('smsText').value,templates.delivery);
  center.click();await tick();assert.equal(center.composed[0][1],templates.delivery);
  center.get('smsType').value='payment';center.get('smsType').fire('change');
  assert.equal(center.get('smsText').value,'배송 완료\n착불 5,500원\n테스트은행 '+center.account.account+'\n테스트예금주에게 부탁드립니다.');
  center.get('smsAmount').value='8000';center.get('smsAmount').fire('input');assert.match(center.get('smsText').value,/착불 8,000원/);
  center.click();await tick();assert.equal(center.composed[1][1],center.get('smsText').value);center.close();
  // New session without a stored template uses defaults and cannot inherit another session.
  center.payment({ok:true,account:center.account,cod_amount:5500});
  center.open('01012345678');await tick();assert.notEqual(center.get('smsText').value,templates.delivery);center.close();
  // An old response must not override the currently opened center/stop's template.
  let resolveOldTemplate;
  center.deferPayment(()=>new Promise(r=>{resolveOldTemplate=r;}));
  center.open('01012345678');await tick();center.close();center.deferPayment(null);
  center.payment({ok:true,account:center.account,cod_amount:5500,templates:{...templates,delivery:'새 센터 문구'}});
  center.open('01012345678');await tick();resolveOldTemplate({ok:true,templates});await tick();
  assert.equal(center.get('smsText').value,'새 센터 문구');center.close();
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
  // Device copy must start only after a successful server response in the APK.
  async function completionCase({serverOK=true,copyChecked=true,source='camera',copyFails=false,withReceipt=false}={}){
    const calls=[],elements=new Map();
    const get=id=>{if(!elements.has(id))elements.set(id,{checked:copyChecked,disabled:false,textContent:'',close(){calls.push('close');}});return elements.get(id);};
    const day='2026-12-23',parcel={id:'parcel',status:'done'};
    const context=vm.createContext({$:get,window:{DDSM_NativePhoto:{}},requireToday:()=>true,
      proofBusy:false,proofBlob:image,proofTarget:{date:day,token:'driver',epoch:1,round:1,id:'parcel'},
      receiptPending:false,receiptBlob:withReceipt?receipt:null,proofSource:source,receiptSource:withReceipt?'camera':'',
      date:day,driverToken:'driver',syncEpoch:1,syncedDate:day,syncBlocked:false,syncBusy:false,syncPending:false,
      serverRevision:1,data:{days:{}},localStorage:{setItem(){}},activeStorageKey:()=>'',DRIVER_API_BASE:'https://example.invalid/',
      FormData:class{append(){}},fetch:async()=>{calls.push('server');return {ok:serverOK,status:serverOK?200:500,json:async()=>serverOK?{ok:true,revision:2,day:{rounds:[{stops:[parcel]}]}}:{error:'server failed'}};},
      proofFilename:(_day,_id,kind='delivery')=>kind+'.jpg',
      downloadProof:async(_blob,filename)=>{calls.push(filename);if(copyFails)throw Error('gallery failed');return 'saved';},
      clearProof(){},render(){},toast(message){calls.push(message);},openDeliverySms(){calls.push('sms');},updateProofSave(){}});
    vm.runInContext(completion+'\n globalThis.save=saveProof;',context);
    await context.save();
    return calls;
  }
  const copied=await completionCase({withReceipt:true});
  assert.deepEqual(copied.slice(0,3),['server','delivery.jpg','receipt.jpg']);
  assert(copied.some(s=>s.includes('갤러리 저장 완료'))&&copied.includes('sms'));
  assert.deepEqual(await completionCase({serverOK:false}),['server']);
  assert(!(await completionCase({copyChecked:false})).includes('delivery.jpg'));
  assert(!(await completionCase({source:'upload'})).includes('delivery.jpg'));
  const localFailure=await completionCase({copyFails:true});
  assert(localFailure.some(s=>s.includes('gallery failed'))&&localFailure.includes('sms'));
  // The admin form must submit the literal account string (including a leading zero and every hyphen).
  const adminSource=fs.readFileSync(__dirname+'/admin/admin.js','utf8');
  const adminHtml=fs.readFileSync(__dirname+'/admin/index.html','utf8');
  assert.match(adminHtml,/<input id="paymentAccount"[^>]*type="text"[^>]*inputmode="text"/);
  const adminStart=adminSource.indexOf('  async function savePaymentSettings('),adminEnd=adminSource.indexOf('  function mapNotice(',adminStart);
  assert(adminStart>=0&&adminEnd>adminStart);
  const accountInput='001-2345-6789-01',adminValues={paymentBank:{value:'테스트은행'},paymentAccount:{value:accountInput},paymentHolder:{value:'테스트예금주'},savePaymentSettings:{disabled:false},closePaymentSettings:{disabled:false}};
  let savedAccount=null;
  const adminContext=vm.createContext({$:id=>adminValues[id],currentCenter:{name:'테스트센터'},authToken:'token',paymentSettingsBusy:false,paymentSettingsSeq:1,say(){},paymentSettingsEnabled(){},api:async(_path,request)=>{savedAccount=request.body.account;}});
  vm.runInContext(adminSource.slice(adminStart,adminEnd)+'\n globalThis.save=savePaymentSettings;',adminContext);
  await adminContext.save({preventDefault(){}});
  assert.equal(savedAccount,accountInput);
  adminValues.paymentAccount.value=' '+accountInput;
  savedAccount=null;
  await adminContext.save({preventDefault(){}});
  assert.equal(savedAccount,null,'do not silently normalize an invalid account');
  // Console settings load and save each template literally.
  const templateStart=adminSource.indexOf('  let smsTemplatesSeq='),templateEnd=adminSource.indexOf('  function mapNotice(',templateStart);
  assert(templateStart>=0&&templateEnd>templateStart);
  const fields=new Map();
  const el=id=>{if(!fields.has(id))fields.set(id,{value:'',textContent:'',disabled:false,open:false,showModal(){this.open=true;}});return fields.get(id);};
  const defaults={delivery:'기본 안내',payment:'{착불금액} {은행명} {계좌번호} {예금주}'};
  let putBody=null;
  const templateContext=vm.createContext({$:el,currentCenter:{name:'테스트센터'},authToken:'token',
    say:(id,message)=>{el(id).textContent=message;},get:async path=>{assert.equal(path,'admin/sms-templates');return {templates,defaults};},
    api:async(path,opts)=>{assert.equal(path,'admin/sms-templates');assert.equal(opts.method,'PUT');putBody=opts.body;return {templates:opts.body};}});
  vm.runInContext(adminSource.slice(templateStart,templateEnd)+'\n globalThis.settings={showSmsTemplates,saveSmsTemplates,resetSmsTemplates};',templateContext);
  await templateContext.settings.showSmsTemplates();
  assert.equal(el('smsTemplateDelivery').value,templates.delivery);
  assert.equal(el('smsTemplatePayment').value,templates.payment);
  el('smsTemplateDelivery').value='수정된 문구\n줄바꿈 유지';
  await templateContext.settings.saveSmsTemplates({preventDefault(){}});
  assert.equal(putBody.delivery,'수정된 문구\n줄바꿈 유지');
  assert.equal(putBody.payment,templates.payment);
  templateContext.settings.resetSmsTemplates();
  assert.equal(el('smsTemplateDelivery').value,defaults.delivery);
  assert.equal(el('smsTemplatePayment').value,defaults.payment);
  assert.equal(putBody.delivery,'수정된 문구\n줄바꿈 유지','reset is not saved until explicit save');
  console.log('PASS: one composer button, skip, valid mobile, optional receipt, no stale attachment, two-photo native handshake, center payment defaults, manual COD, late response and legacy fallback (mock only)');
}
run().catch(e=>{console.error(e);process.exitCode=1;});
