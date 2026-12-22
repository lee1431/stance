const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(__dirname + '/app.js', 'utf8');
const html = fs.readFileSync(__dirname + '/index.html', 'utf8');
const first = source.indexOf('  const SMS_DELIVERY_MESSAGE=');
const last = source.indexOf('  function bindProof()', first);
assert(first > 0 && last > first);
const block = source.slice(first, last);
const completion = source.slice(source.indexOf('  async function saveProof()'), first);
assert.match(completion, /openDeliverySms\(completedStop,completedPhoto,target.date\)/);
assert.doesNotMatch(completion, /DDSM_NativeSms|sendDeliverySms|\.send\(/);
assert.doesNotMatch(source, /autoSms/i);
assert.doesNotMatch(html, /autoSms/i);
const elements = new Map(), calls = [];
let result = 'submitted';
let pending;
function get(id) {
  assert(html.includes('id="'+id+'"'), 'missing DOM element '+id);
  if (!elements.has(id)) {
    const events = {};
    elements.set(id, {
      value:'',textContent:'',open:false,disabled:false,hidden:false,
      classList:{toggle(){}},addEventListener(name,fn){(events[name]??=[]).push(fn);},
      fire(name){for (const fn of events[name]||[]) fn({preventDefault(){}});},
      showModal(){this.open=true;},close(){this.open=false;this.fire('close');}
    });
  }
  return elements.get(id);
}
const ctx = vm.createContext({
  $:get,driverToken:'driver',proofFilename:()=> 'proof.jpg',
  window:{DDSM_NativeSms:{send(...args){calls.push(args);return pending||Promise.resolve(result);}}},
  navigator:{userAgent:'Android'},location:{href:''},
  recoverMapInteraction(){},dbmbMode:false,downloadProof(){}
});
vm.runInContext(block+'\n globalThis.smsTest={openDeliverySms,sendDeliverySms,bindDeliverySms,smsPhoneNumber};',ctx);
const api=ctx.smsTest;
api.bindDeliverySms();
const stop={id:'parcel',waybill:'1234567890123',recipient:'테스트 수취인',address:'테스트 주소',status:'done'};
function open(phone){api.openDeliverySms({...stop,phone},null,'2026-12-22');}
const tick=()=>new Promise(resolve=>setImmediate(resolve));
async function run(){
  open('010-1234-5678');
  assert.equal(calls.length,0,'opening a completed stop must never send');
  assert.match(get('smsRecipient').textContent,/테스트 수취인/);
  assert.equal(get('smsNativeSend').disabled,false);
  get('smsSkip').fire('click');
  assert.equal(get('deliverySmsDialog').open,false);
  assert.equal(calls.length,0,'skip must not send');
  for(const n of ['02-1234-5678','043-123-4567','1588-1234','0507-1234-5678','070-1234-5678','010-****-5678','0101234567','01012345678 / 01098765432','', '010-1234-5678 내선 2','011-1234-5678']){
    open(n);
    assert.equal(get('smsNativeSend').disabled,true,n);
    assert.equal(get('smsOpen').disabled,true,n);
    await api.sendDeliverySms();
    assert.equal(calls.length,0,n);
    get('smsOpen').fire('click');
    assert.equal(ctx.location.href,'',n);
    get('smsSkip').fire('click');
  }
  for(const n of ['01012345678','010-1234-5678','010 1234 5678','010.1234.5678','+82 10-1234-5678','+821012345678']){
    open(n);
    assert.equal(api.smsPhoneNumber(),'01012345678',n);
    assert.equal(get('smsNativeSend').disabled,false,n);
    get('smsSkip').fire('click');
  }
  open('02-1234-5678');
  get('smsPhone').value='010-9876-5432';
  get('smsPhone').fire('input');
  assert.equal(get('smsNativeSend').disabled,false);
  let resolveSend;
  pending=new Promise(resolve=>{resolveSend=resolve;});
  get('smsNativeSend').fire('click');
  get('smsNativeSend').fire('click');
  assert.equal(calls.length,1,'double-click protection');
  assert.deepEqual(calls[0],['2026-12-22','1234567890123','01098765432']);
  assert.equal(get('smsSkip').disabled,true);
  resolveSend('submitted');await tick();pending=null;
  assert.match(get('smsStatus').textContent,/발송 요청 완료/);
  assert.equal(get('smsNativeSend').disabled,true);
  get('smsNativeSend').fire('click');assert.equal(calls.length,1);
  get('smsSkip').fire('click');
  open('01012345678');
  result='duplicate';await api.sendDeliverySms();
  assert.equal(calls.length,2);
  assert.equal(get('smsNativeSend').disabled,true);
  assert.match(get('smsStatus').textContent,/중복 발송하지 않습니다/);
  get('smsSkip').fire('click');
  open('01012345678');
  get('smsText').value='수정된 내용';get('smsText').fire('input');
  assert.equal(get('smsNativeSend').disabled,true);
  assert.equal(get('smsOpen').disabled,false);
  await api.sendDeliverySms();assert.equal(calls.length,2);
  get('smsOpen').fire('click');
  assert.match(ctx.location.href,/^sms:01012345678\?body=/);
  get('smsSkip').fire('click');
  open('01012345678');
  result='permission';await api.sendDeliverySms();
  assert.equal(calls.length,3);
  assert.match(get('smsStatus').textContent,/권한/);
  assert.equal(get('smsOpen').disabled,false);
  get('smsSkip').fire('click');
  open('01012345678');
  result='unknown';await api.sendDeliverySms();
  assert.equal(calls.length,4);
  assert.equal(get('smsNativeSend').disabled,true);
  assert.equal(get('smsOpen').disabled,true);
  get('smsSkip').fire('click');
  const composed=[];
  let modemStatus='sent';
  ctx.window.DDSM_NativeSms.capabilities=async()=>({compose:true,sendStatus:true});
  ctx.window.DDSM_NativeSms.compose=async(...args)=>{composed.push(args);return args[2]?'opened_photo':'opened_text';};
  ctx.window.DDSM_NativeSms.status=async()=>modemStatus;
  ctx.setTimeout=setTimeout;
  ctx.FileReader=class{
    readAsDataURL(blob){assert.equal(blob.type,'image/jpeg');this.result='data:image/jpeg;base64,/9j/2Q==';this.onload();}
  };
  const image={type:'image/jpeg',size:4};
  api.openDeliverySms({...stop,phone:'01012345678'},image,'2026-12-22');
  await tick();
  assert.match(get('smsOpen').textContent,/사진 첨부/);
  assert.equal(composed.length,0,'opening dialog must not launch composer');
  get('smsOpen').fire('click');get('smsOpen').fire('click');await tick();
  assert.equal(composed.length,1);
  assert.equal(composed[0][0],'01012345678');
  assert.equal(composed[0][2],'/9j/2Q==');
  assert.equal(calls.length,4,'MMS composer must not trigger direct SMS');
  assert.equal(get('smsNativeSend').disabled,true,'avoid direct duplicate after draft launch');
  assert.match(get('smsStatus').textContent,/직접 발송/);
  get('smsTextOnly').fire('click');await tick();
  assert.equal(composed[1][2],'');
  get('smsSkip').fire('click');
  api.openDeliverySms({...stop,phone:'02-1234-5678'},image,'2026-12-22');
  get('smsOpen').fire('click');await tick();assert.equal(composed.length,2);
  get('smsSkip').fire('click');
  api.openDeliverySms({...stop,phone:'01012345678'},{type:'image/png',size:4},'2026-12-22');
  get('smsOpen').fire('click');await tick();assert.equal(composed.length,2);
  assert.match(get('smsStatus').textContent,/사진/);
  get('smsSkip').fire('click');
  open('01012345678');result='submitted';await api.sendDeliverySms();await tick();
  assert.match(get('smsStatus').textContent,/단말 발송 성공/);
  get('smsSkip').fire('click');
  open('01012345678');modemStatus='failed';await api.sendDeliverySms();await tick();
  assert.match(get('smsStatus').textContent,/단말 발송 실패/);
  assert.equal(get('smsNativeSend').disabled,true);
  assert.equal(get('smsOpen').disabled,false,'failed direct send permits manual composer');
  console.log('PASS: per-delivery SMS, mobile-only validation, explicit click, duplicate protection, photo composer and modem status (mock bridge; no real SMS)');
}
run().catch(e=>{console.error(e);process.exitCode=1;});
