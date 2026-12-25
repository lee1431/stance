/* DDSM center console. Never cache recipient data in browser storage. */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const API_BASE = 'https://mrdindoin.ddns.net/ddsm/api/';
  const dateString = () => {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
  };
  let authToken = '', rows = [], columns = [], map = null, maps = null, markers = [], selected = null;
  let updateSeq = 0, mapLoading = null, editorOpen = false, fitOnce = false;
  let currentPage = 0, visibleFiltered = [];
  let addressRow = null, autoLocationWrite = null;
  const chunkSize = 250;
  const valid = p => Number.isFinite(p.lat) && Number.isFinite(p.lng)
    && p.lat >= -90 && p.lat <= 90 && p.lng >= -180 && p.lng <= 180;
  const say = (id, message) => { $(id).textContent = message; };
  async function api(path, options={}) {
    const opts = { credentials: 'omit', cache: 'no-store', ...options };
    opts.headers = { ...(opts.headers || {}), ...(authToken ? {Authorization:'Bearer '+authToken} : {}) };
    if (opts.body instanceof FormData) delete opts.headers['Content-Type'];
    else if (opts.body && typeof opts.body !== 'string') {
      opts.body = JSON.stringify(opts.body);
      opts.headers['Content-Type'] = 'application/json';
    }
    const response = await fetch(API_BASE + path, opts);
    const json = await response.json().catch(() => null);
    if (!response.ok || !json || !json.ok) {
      const error=new Error(json?.error || 'API 응답 오류 (' + response.status + ')');error.status=response.status;throw error;
    }
    return json;
  }
  const get = path => api(path);
  const post = (path, body) => api(path, { method:'POST', body });
  const ADMIN_KEY='ddsm:center:admin:v1', SESSION_KEY='ddsm:admin:session:v2';
  let availableCenters=[],currentCenter=null,authBusy=false;
  function forgetLegacyKey(){try{localStorage.removeItem(ADMIN_KEY);}catch(_){}}
  function storedSession(){try{return JSON.parse(sessionStorage.getItem(SESSION_KEY)||'null');}catch(_){return null;}}
  function forgetSession(){try{sessionStorage.removeItem(SESSION_KEY);}catch(_){}}
  function saveSession(result){try{sessionStorage.setItem(SESSION_KEY,JSON.stringify({token:result.token,center:result.center,expires_at:result.expires_at}));}catch(_){}}
  function fillCenters(){
    const picker=$('centerSelect');picker.replaceChildren();
    for(const center of availableCenters){const option=document.createElement('option');option.value=center.id;option.textContent=center.name;picker.append(option);}
    if(!availableCenters.length)throw Error('등록된 센터가 없습니다.');
    picker.disabled=false;$('openCenter').disabled=false;
    $('adminPasswordRow').hidden=false;$('adminPassword').required=true;
    say('centerStatus','센터를 선택하고 관리자 비밀번호를 입력하세요.');
  }
  async function enterCenter(center){
    await get('admin/me');currentCenter=center;
    $('centerPanel').hidden=true;$('dashboard').hidden=false;$('changeCenter').hidden=false;$('mainNav').hidden=false;
    say('authBadge',center.name);
    if(businessesView){await loadBusinesses();return;}
    if(settingsView)return;
    await loadDay();
  }
  async function validateSession(){
    if(authBusy)return;authBusy=true;
    $('openCenter').disabled=true;$('centerSelect').disabled=true;
    say('centerStatus','센터 목록을 불러오는 중');
    try{
      const params=new URLSearchParams(location.hash.slice(1));
      if(params.has('admin'))history.replaceState(null,'',location.pathname+location.search);
      authToken='';forgetLegacyKey();
      $('adminPasswordRow').hidden=false;$('adminPassword').required=true;
      try{
        const result=await get('connection/admin-centers');availableCenters=result.centers;
      }catch(e){
        throw Error('센터 목록 조회 실패 · S10의 신규 관리자 로그인 API와 연결 상태를 확인하세요. ('+e.message+')');
      }
      fillCenters();
      const saved=storedSession();
      if(saved&&saved.expires_at>Date.now()/1000){
        const center=availableCenters.find(c=>c.id===saved.center);
        if(center&&typeof saved.token==='string'&&saved.token.startsWith('s_'+center.id+'_')){
          $('centerSelect').value=center.id;authToken=saved.token;
          try{await enterCenter(center);return;}catch(_){forgetSession();authToken='';say('centerStatus','관리자 세션이 만료되었습니다. 다시 로그인하세요.');}
        }
      }
      forgetSession();authToken='';
    }catch(e){authToken='';say('centerStatus',e.message||'센터 연결 실패');}
    finally{authBusy=false;}
  }
  async function openCenter(event){
    event?.preventDefault();
    if(authBusy)return;
    const center=availableCenters.find(c=>c.id===$('centerSelect').value);
    if(!center)return;
    authBusy=true;$('openCenter').disabled=true;$('centerSelect').disabled=true;$('adminPassword').disabled=true;
    try{
      const password=$('adminPassword').value;
      if(!password)throw Error('관리자 비밀번호를 입력하세요.');
      authToken='';
      const result=await post('connection/admin-login',{center:center.id,password});
      if(result.center!==center.id||typeof result.token!=='string'||!result.token.startsWith('s_'+center.id+'_')||!Number.isFinite(result.expires_at))throw Error('관리자 인증 응답 오류');
      authToken=result.token;saveSession(result);forgetLegacyKey();
      $('adminPassword').value='';
      await enterCenter(center);
    }catch(e){forgetSession();authToken='';say('centerStatus',e.message);}
    finally{authBusy=false;$('openCenter').disabled=false;$('centerSelect').disabled=false;$('adminPassword').disabled=false;}
  }
  async function leaveCenter(){
    if(authBusy)return;authBusy=true;
    $('changeCenter').disabled=true;
    try{if(authToken.startsWith('s_'))await post('connection/admin-logout',{});}
    catch(e){if(e.status!==401&&e.status!==403){say('authBadge','로그아웃 실패 · 다시 시도');$('changeCenter').disabled=false;authBusy=false;return;}}
    forgetSession();forgetLegacyKey();authToken='';
    $('photoSearch').value='';clearGallery();clearAdminProof();location.reload();
  }
  let activeCode='',codeExpiry=0,codeTimer=null,codeRequest=0;
  function clearDriverCode(){
    codeRequest++;clearInterval(codeTimer);codeTimer=null;activeCode='';codeExpiry=0;
    $('driverCodeValue').textContent='--------';$('copyDriverCode').disabled=true;
  }
  function updateCodeExpiry(){
    const remaining=Math.max(0,Math.ceil(codeExpiry-Date.now()/1000));
    if(!remaining){activeCode='';$('driverCodeValue').textContent='--------';$('copyDriverCode').disabled=true;say('driverCodeExpiry','코드 만료 · 새 코드를 발급하세요.');clearInterval(codeTimer);codeTimer=null;return;}
    say('driverCodeExpiry','남은 시간 '+Math.floor(remaining/60)+':'+String(remaining%60).padStart(2,'0'));
  }
  async function issueDriverCode(renew=false){
    if(!currentCenter)return;
    const phone=$('driverCodePhone').value.replace(/[\s-]/g,'');
    if(!/^01[016789][0-9]{7,8}$/.test(phone)){say('driverCodeExpiry','기사 휴대전화 번호를 확인하세요.');return;}
    clearDriverCode();const requestId=codeRequest,center=currentCenter.id;
    $('renewDriverCode').disabled=true;say('driverCodeExpiry','코드 발급 중…');
    try{
      const result=await post('connection/code',{renew,phone});
      if(requestId!==codeRequest||!$('driverCodeDialog').open||currentCenter?.id!==center)return;
      if(!/^[0-9]{8}$/.test(result.code||'')||!Number.isFinite(result.expires_at)||result.center!==center)throw Error('코드 발급 응답 오류');
      activeCode=result.code;codeExpiry=result.expires_at;
      $('driverCodeValue').textContent=activeCode.slice(0,4)+' '+activeCode.slice(4);
      $('copyDriverCode').disabled=false;updateCodeExpiry();
      if(activeCode)codeTimer=setInterval(updateCodeExpiry,1000);
    }catch(e){if(requestId===codeRequest)say('driverCodeExpiry','코드 발급 실패 · '+(e.message||'센터 서버를 확인하세요.'));}
    finally{if(requestId===codeRequest)$('renewDriverCode').disabled=false;}
  }
  function showDriverCode(){
    if(!currentCenter)return;
    $('driverCodePhone').value='';clearDriverCode();$('renewDriverCode').disabled=false;say('driverCodeExpiry','기사 번호를 입력하고 코드를 발급하세요.');
    say('driverCodeCenter',currentCenter.name);$('driverCodeDialog').showModal();
  }
  async function copyDriverCode(){
    if(!activeCode||Date.now()/1000>=codeExpiry){updateCodeExpiry();return;}
    try{await navigator.clipboard.writeText(activeCode);say('driverCodeStatus','기사 연결 코드 복사 완료');}
    catch(_){say('driverCodeStatus','코드를 직접 읽어서 전달하세요.');}
  }
  let paymentSettingsSeq=0,paymentSettingsBusy=false;
  const paymentFields=['paymentBank','paymentAccount','paymentHolder'];
  function clearPaymentSettings(){
    ++paymentSettingsSeq;paymentSettingsBusy=false;
    for(const id of paymentFields)$(id).value='';
    $('savePaymentSettings').disabled=true;
  }
  function paymentSettingsEnabled(enabled){
    for(const id of paymentFields)$(id).disabled=!enabled;
    $('savePaymentSettings').disabled=!enabled;
  }
  async function showPaymentSettings(){
    if(!currentCenter||!authToken)return;
    clearPaymentSettings();const seq=paymentSettingsSeq,token=authToken;
    say('paymentSettingsCenter',currentCenter.name+' · 소속 기사 공통');
    say('paymentSettingsStatus','계좌 정보 불러오는 중…');
    paymentSettingsEnabled(false);$('paymentSettingsDialog').showModal();
    try{
      const result=await get('admin/payment-settings');
      if(seq!==paymentSettingsSeq||token!==authToken||!$('paymentSettingsDialog').open)return;
      for(const [id,key] of paymentFields.map((id,i)=>[id,['bank','account','holder'][i]]))$(id).value=result.account?.[key]||'';
      say('paymentSettingsStatus',result.account?'등록된 계좌입니다. 변경 시 이 센터 기사에게 공통 반영됩니다.':'등록된 계좌가 없습니다. 정확한 정보를 입력하고 저장하세요.');
      paymentSettingsEnabled(true);
    }catch(e){if(seq===paymentSettingsSeq)say('paymentSettingsStatus','조회 실패 · 센터 API 업데이트가 필요할 수 있습니다. '+e.message);}
  }
  async function savePaymentSettings(event){
    event.preventDefault();
    if(!currentCenter||!authToken||paymentSettingsBusy||$('savePaymentSettings').disabled)return;
    const seq=paymentSettingsSeq,token=authToken;
    const value={bank:$('paymentBank').value.trim(),account:$('paymentAccount').value,holder:$('paymentHolder').value.trim()};
    if(!Object.values(value).every(Boolean))return;
    // Account IDs are literal strings, not numbers. Reject invalid input instead of reformatting it.
    if(!/^[0-9]+(?:-[0-9]+)*$/.test(value.account)||value.account.replace(/-/g,'').length<6||value.account.replace(/-/g,'').length>30){
      say('paymentSettingsStatus','계좌번호는 숫자와 하이픈으로 정확히 입력하세요.');return;
    }
    paymentSettingsBusy=true;paymentSettingsEnabled(false);$('closePaymentSettings').disabled=true;
    say('paymentSettingsStatus','센터 공통 계좌 저장 중…');
    try{
      await api('admin/payment-settings',{method:'PUT',body:value});
      if(seq===paymentSettingsSeq&&token===authToken)say('paymentSettingsStatus','저장 완료 · 이 센터 기사들의 안내 문자에 적용됩니다.');
    }catch(e){if(seq===paymentSettingsSeq)say('paymentSettingsStatus',e.message||'저장 실패');}
    finally{
      if(seq===paymentSettingsSeq){paymentSettingsBusy=false;paymentSettingsEnabled(true);$('closePaymentSettings').disabled=false;}
    }
  }
  let smsTemplatesSeq=0,smsTemplatesBusy=false,smsTemplatesDefaults=null;
  const smsTemplateFields=['smsTemplateDelivery','smsTemplatePayment'];
  function smsTemplatesEnabled(enabled){
    for(const id of smsTemplateFields)$(id).disabled=!enabled;
    $('saveSmsTemplates').disabled=!enabled;
    $('resetSmsTemplates').disabled=!enabled||!smsTemplatesDefaults;
  }
  function clearSmsTemplates(){
    ++smsTemplatesSeq;smsTemplatesBusy=false;smsTemplatesDefaults=null;
    for(const id of smsTemplateFields)$(id).value='';
    smsTemplatesEnabled(false);$('closeSmsTemplates').disabled=false;
  }
  function fillSmsTemplates(templates){
    $('smsTemplateDelivery').value=templates.delivery;
    $('smsTemplatePayment').value=templates.payment;
  }
  function validSmsTemplates(value){
    return value&&['delivery','payment'].every(key=>typeof value[key]==='string'&&value[key].trim());
  }
  async function showSmsTemplates(){
    if(!currentCenter||!authToken)return;
    clearSmsTemplates();const seq=smsTemplatesSeq,token=authToken;
    const current=()=>seq===smsTemplatesSeq&&token===authToken&&$('smsTemplatesDialog').open;
    say('smsTemplatesCenter',currentCenter.name+' · 소속 기사 공통');
    say('smsTemplatesStatus','센터 문구 불러오는 중…');
    $('smsTemplatesDialog').showModal();
    try{
      const result=await get('admin/sms-templates');
      if(!current())return;
      if(!validSmsTemplates(result.templates)||!validSmsTemplates(result.defaults))throw Error('문구 응답 형식 오류');
      smsTemplatesDefaults=result.defaults;fillSmsTemplates(result.templates);smsTemplatesEnabled(true);
      say('smsTemplatesStatus','편집 후 저장하면 이 센터에만 반영됩니다.');
    }catch(e){if(current())say('smsTemplatesStatus','문구 조회 실패 · 센터 API 업데이트 또는 연결 상태를 확인하세요. '+e.message);}
  }
  async function saveSmsTemplates(event){
    event.preventDefault();
    if(!currentCenter||!authToken||smsTemplatesBusy||$('saveSmsTemplates').disabled)return;
    const seq=smsTemplatesSeq,token=authToken;
    const current=()=>seq===smsTemplatesSeq&&token===authToken&&$('smsTemplatesDialog').open;
    const templates={delivery:$('smsTemplateDelivery').value,payment:$('smsTemplatePayment').value};
    if(!validSmsTemplates(templates)||Object.values(templates).some(value=>value.length>2000)){
      say('smsTemplatesStatus','두 문구를 2,000자 이하로 입력하세요.');return;
    }
    const required=['{착불금액}','{은행명}','{계좌번호}','{예금주}'];
    if(!required.every(key=>templates.payment.includes(key))){say('smsTemplatesStatus','착불 문자에는 네 가지 자동입력 항목을 모두 포함하세요.');return;}
    smsTemplatesBusy=true;smsTemplatesEnabled(false);$('closeSmsTemplates').disabled=true;
    say('smsTemplatesStatus','문구 저장 중…');
    try{
      const result=await api('admin/sms-templates',{method:'PUT',body:templates});
      if(!current())return;
      if(!validSmsTemplates(result.templates))throw Error('저장 응답 형식 오류');
      fillSmsTemplates(result.templates);say('smsTemplatesStatus','저장 완료 · 이 센터 기사들의 다음 문자 창에 반영됩니다.');
    }catch(e){if(current())say('smsTemplatesStatus',e.message||'문구 저장 실패');}
    finally{if(current()){smsTemplatesBusy=false;smsTemplatesEnabled(true);$('closeSmsTemplates').disabled=false;}}
  }
  function resetSmsTemplates(){
    if(smsTemplatesBusy||!smsTemplatesDefaults)return;
    fillSmsTemplates(smsTemplatesDefaults);say('smsTemplatesStatus','기본문구로 복원했습니다. 문구 저장을 눌러 적용하세요.');
  }
  function mapNotice(message, small=false) {
    const el = $('mapPlaceholder');
    el.textContent = message;
    el.hidden = false;
    el.classList.toggle('hint',small);
  }
  async function ensureMap() {
    if (mapLoading) return mapLoading;
    mapLoading = window.DDSM_NaverMap.loadSdk().then(n => {
      maps = n;
      map = new n.Map($('mapCanvas'),{
        center:new n.LatLng(36.991,127.925), zoom:12,
        zoomControl:true, zoomControlOptions:{position:n.Position.TOP_RIGHT},
        scaleControl:false, mapDataControl:false
      });
      mapNotice('위치가 저장된 배송지가 없습니다. 지도를 이동할 수 있습니다.',true);
      return map;
    }).catch(err => {
      mapLoading=null;
      mapNotice('네이버 지도 연결 실패: '+(err.message||err));
      throw err;
    });
    return mapLoading;
  }
  function clearMarkers() {
    markers.forEach(item=>item.marker.setMap(null));
    markers=[];
  }
  let recurringMap=null,recurringMaps=null,recurringDraft=null,recurringSeq=0,manualLocationBusy=false;
  const recurringEdits=new Map();
  function recurringField(row,key,label,limit){
    const input=document.createElement('input');input.type=key==='phone'?'tel':'text';
    input.value=recurringEdits.get(row.id)?.[key]??row[key]??'';input.maxLength=limit;
    input.setAttribute('aria-label',label+' · '+row.recipient_name);
    input.placeholder=label;
    if(key==='address')input.className='recurring-address';
    input.addEventListener('input',()=>{
      const edit=recurringEdits.get(row.id)||{recipient_name:row.recipient_name,phone:row.phone||'',address:row.address||''};
      edit[key]=input.value;recurringEdits.set(row.id,edit);
    });
    const cell=document.createElement('td');cell.append(input);return {cell,input};
  }
  async function beforeManualLocation(){
    // Stop the automatic geocode batch before writing a manual correction.
    ++updateSeq;
    if(autoLocationWrite)await autoLocationWrite.done.catch(()=>{});
  }
  async function refreshSaved(message){
    const results=await Promise.allSettled(customersView?[loadRecurring()]:[loadDayWithoutGeocode()]);
    const failed=results.filter(r=>r.status==='rejected'||r.value===false);
    say(customersView?'recurringStatus':'importStatus',message+(failed.length?' · 목록 갱신 실패: '+(failed[0].reason?.message||'목록 조회 실패'):customersView?' · 목록 갱신 완료':' · 목록 및 지도 갱신 완료'));
    return !failed.length;
  }
  async function persistRecurring(row,fields,point=null){
    if(manualLocationBusy)return false;
    manualLocationBusy=true;
    try{
      await beforeManualLocation();
      await post('admin/customers/'+row.id+'/update',{...fields,...(point||{}),date:$('deliveryDate').value});
      recurringEdits.delete(row.id);
      const refreshed=await refreshSaved('정기배송 고객 저장 완료');
      if(!refreshed)say('recurringStatus','저장 완료 · 목록 새로고침이 필요합니다.');
      return true;
    }finally{manualLocationBusy=false;}
  }
  async function openRecurringMap(row,fields){
    const seq=++recurringSeq;recurringDraft={row,fields};
    $('recurringMapAddress').value=fields.address;
    say('recurringMapName',fields.recipient_name);
    say('recurringMapStatus','지도를 불러오는 중…');
    $('recurringMapSave').disabled=true;
    $('recurringMapDialog').showModal();
    try{
      recurringMaps=await window.DDSM_NaverMap.loadSdk();
      if(seq!==recurringSeq||!$('recurringMapDialog').open)return;
      const n=recurringMaps;
      const initial=valid(row)?new n.LatLng(row.lat,row.lng):(map?map.getCenter():new n.LatLng(36.991,127.925));
      if(!recurringMap)recurringMap=new n.Map($('recurringMapCanvas'),{center:initial,zoom:valid(row)?17:12,zoomControl:true,scaleControl:false,mapDataControl:false});
      else{recurringMap.setCenter(initial);recurringMap.setZoom(valid(row)?17:12);}
      n.Event.trigger(recurringMap,'resize');
      $('recurringMapSave').disabled=false;
      say('recurringMapStatus','지도를 움직여 중앙 핀을 정확한 배송지에 맞추세요.');
    }catch(e){say('recurringMapStatus','지도 연결 실패: '+e.message);}
  }
  async function searchRecurringMap(){
    if(!recurringDraft||!recurringMap)return;
    const address=$('recurringMapAddress').value.trim(),seq=recurringSeq;
    if(address.length<4){say('recurringMapStatus','정확한 주소를 입력하세요.');return;}
    say('recurringMapStatus','주소 검색 중…');
    $('recurringMapSearch').disabled=true;$('recurringMapSave').disabled=true;
    try{
      const p=await window.DDSM_Address.resolve(recurringMaps,[address],{manual:true});
      if(seq!==recurringSeq)return;
      if(!p){say('recurringMapStatus','주소를 찾지 못했습니다. 지도에서 직접 지정하세요.');return;}
      recurringMap.setCenter(new recurringMaps.LatLng(p.lat,p.lng));recurringMap.setZoom(17);
      say('recurringMapStatus','지도 중앙 핀을 실제 배송지에 맞춘 뒤 저장하세요.');
    }catch(e){if(seq===recurringSeq)say('recurringMapStatus',e.message);}
    finally{$('recurringMapSearch').disabled=false;if(seq===recurringSeq)$('recurringMapSave').disabled=false;}
  }
  async function saveRecurringMap(){
    if(!recurringDraft||!recurringMap||$('recurringMapSave').disabled||manualLocationBusy)return;
    const {row,fields}=recurringDraft,center=recurringMap.getCenter();
    $('recurringMapSave').disabled=true;$('recurringMapCancel').disabled=true;$('recurringMapSearch').disabled=true;
    try{
      if(await persistRecurring(row,{...fields,address:$('recurringMapAddress').value.trim()},{lat:center.lat(),lng:center.lng()}))$('recurringMapDialog').close();
    }catch(e){say('recurringMapStatus','저장 실패: '+e.message);}
    finally{$('recurringMapSave').disabled=false;$('recurringMapCancel').disabled=false;$('recurringMapSearch').disabled=false;}
  }
  async function createCustomer(event){
    event.preventDefault();
    const btn=$('customerCreateBtn');
    btn.disabled=true;
    try{
      await beforeManualLocation();
      await post('admin/customers',{recipient_name:$('customerName').value.trim(),address:$('customerAddress').value.trim(),phone:$('customerPhone').value.trim(),date:$('deliveryDate').value});
      $('customerCreateForm').reset();
      $('recurringSearch').value='';
      await refreshSaved('고객 등록 완료');
    }catch(e){say('recurringStatus','등록 실패: '+e.message);}
    finally{btn.disabled=false;}
  }
  async function loadRecurring() {
    try {
      const result=await get('admin/customers?q='+encodeURIComponent($('recurringSearch').value.trim()));
      const root=$('recurringBody');root.replaceChildren();
      result.recipients.forEach(row=>{
        const tr=document.createElement('tr');
        const name=recurringField(row,'recipient_name','업체명',160);
        const phone=recurringField(row,'phone','전화번호',40);
        const address=recurringField(row,'address','주소',250);
        const fields=()=>({recipient_name:name.input.value.trim(),phone:phone.input.value.trim(),address:address.input.value.trim()});
        tr.append(name.cell,address.cell,phone.cell);
        const location=document.createElement('td'),pin=document.createElement('button');
        pin.type='button';pin.textContent=valid(row)?'위치 수정':'위치 지정';
        pin.className=valid(row)?'mapped':'missing';pin.addEventListener('click',()=>void openRecurringMap(row,fields()));
        location.append(pin);tr.append(location);
        const td=document.createElement('td'),actions=document.createElement('div'),save=document.createElement('button'),remove=document.createElement('button');
        actions.className='recurring-actions';save.type=remove.type='button';save.className='primary';save.textContent='저장';remove.textContent='등록 해제';
        save.addEventListener('click',async()=>{
          if(manualLocationBusy)return;save.disabled=true;remove.disabled=true;
          try{await persistRecurring(row,fields());}
          catch(e){say('recurringStatus','저장 실패: '+e.message);}
          finally{save.disabled=false;remove.disabled=false;}
        });
        remove.addEventListener('click',async()=>{
          if(manualLocationBusy||!confirm('이 고객의 자동 참조 등록을 해제할까요?'))return;
          try{await post('admin/customers/'+row.id+'/remove',{});recurringEdits.delete(row.id);await loadRecurring();}
          catch(e){say('recurringStatus',e.message);}
        });
        actions.append(save,remove);td.append(actions);tr.append(td);root.append(tr);
      });
      say('recurringStatus','등록 고객 '+result.recipients.length+'건 · 각 항목 수정 후 저장 (최대 500건 표시)');
    } catch(e){say('recurringStatus','조회 실패: '+e.message);return false;}
    return true;
  }
  function renderUnlocated() {
    const missing=rows.filter(row=>!row.located);
    $('unlocatedPanel').hidden=missing.length===0;
    const target=$('unlocatedChips');target.replaceChildren();
    const LIMIT=100;
    const groups=new Map();
    missing.forEach(row=>{
      const name=String(row.business_name||'').trim();
      const phone=String(row.recipient_phone||'').replace(/\D/g,'');
      const key=row.name_only&&name ? JSON.stringify([name,phone]) : String(row.id);
      const group=groups.get(key)||{row,count:0};group.count++;groups.set(key,group);
    });
    const grouped=[...groups.values()];
    grouped.slice(0,LIMIT).forEach(({row,count})=>{
      const button=document.createElement('button');
      button.type='button';
      button.className='unlocated-chip';
      button.textContent=(row.business_name||'상호 미입력') + (row.name_only?' · 주소 없음':' · 주소 확인') + (count>1?' · '+count+'건':'');
      button.title='배송지 위치 지정: '+(row.business_name||row.waybill||'미입력');
      button.addEventListener('click',()=>selectRow(row.id));
      target.append(button);
    });
    if(grouped.length>LIMIT){
      const more=document.createElement('span');
      more.textContent='외 '+(grouped.length-LIMIT)+'건 · 미확인 목록 전체 보기에서 확인';
      more.className='unlocated-more';
      target.append(more);
    }
  }
  function fit() {
    if (!map || !markers.length) return;
    maps.Event.trigger(map,'resize');
    if(markers.length===1) {
      map.setCenter(markers[0].marker.getPosition());map.setZoom(16);return;
    }
    const bounds=new maps.LatLngBounds();
    markers.forEach(x=>bounds.extend(x.marker.getPosition()));
    map.fitBounds(bounds,{top:65,bottom:60,left:60,right:60});
  }
  function rowName(row) {return row.business_name||row.waybill||'상호 미입력';}
  function drawMap() {
    if (!map) return;
    clearMarkers();
    // One marker per unique destination, with shipment count in tooltip.
    const locations=new Map();
    const statusByBill=new Map();
    if(liveDate===$('deliveryDate').value)for(const r of liveRows){const key=String(r.waybill||'').replace(/[\s-]/g,'');if(!key)continue;if(!statusByBill.has(key))statusByBill.set(key,[]);statusByBill.get(key).push(r);}
    for (const row of rows) {
      if(!row.located || !valid(row))continue;
      const id=String(row.destination_id || row.id);
      if(!locations.has(id))locations.set(id,{row,count:0,statuses:[]});
      const group=locations.get(id);group.count++;const matched=statusByBill.get(String(row.waybill||'').replace(/[\s-]/g,''));group.statuses.push(matched?.length&&matched.every(r=>r.status==='done')?'done':'pending');
    }
    let order=0;
    for (const group of locations.values()) {
      const row=group.row;
      const count=++order;
      const marker=new maps.Marker({
        map, position:new maps.LatLng(row.lat,row.lng),
        icon:{
          content:'<div class="admin-map-marker" style="background:'+liveColor(group.statuses.map(status=>({status})))+';color:'+(group.statuses.every(status=>status==='done')?'#24533E':'#fff')+'">' + count + '</div>',
          size:new maps.Size(30,32),
          anchor:new maps.Point(15,29)
        },
        title:rowName(row)+' · '+group.count+'건',
        clickable:true
      });
      maps.Event.addListener(marker,'click',()=>selectRow(row.id));
      markers.push({marker,id:row.id});
    }
    const placeholder=$('mapPlaceholder');
    if(markers.length)placeholder.hidden=true;
    else mapNotice(rows.length
        ? '아직 지도 위치가 확인되지 않았습니다. 주소 좌표 찾기를 실행하세요.'
        : '당일 배송지가 없습니다. 엑셀을 업로드하세요.',true);
    say('mapCount',String(rows.filter(x=>x.located).length));
    say('missingCount',String(rows.filter(x=>!x.located).length));
    if(!fitOnce&&markers.length){fitOnce=true;requestAnimationFrame(fit);}
  }
  let deliveryStatusSeq=0,adminProofSeq=0,adminProofUrl='',adminProofFile='',proofZoom=100;
  let proofEntries=[],proofIndex=0,proofController=null,proofDay='';
  function setProofZoom(value){proofZoom=Math.max(50,Math.min(300,value));$('adminProofImage').style.width=proofZoom+'%';$('proofZoomLevel').textContent=proofZoom+'%';}
  function clearAdminProof(){
    ++adminProofSeq;if(proofController)proofController.abort();proofController=null;
    for(const entry of proofEntries)if(entry.url)URL.revokeObjectURL(entry.url);
    proofEntries=[];adminProofUrl='';adminProofFile='';
    $('proofStrip').replaceChildren();$('proofStrip').hidden=true;
    setProofZoom(100);$('proofViewport').scrollTop=0;$('proofViewport').scrollLeft=0;
    $('adminProofImage').hidden=true;$('adminProofImage').removeAttribute('src');$('adminProofDownload').disabled=true;
  }
  function proofAddress(value){return String(value||'').normalize('NFC').trim().replace(/\s+/g,' ');}
  function proofLabel(kind){return kind==='receipt'?'영수증':'배송 사진';}
  function displayProof(index,resetZoom=true){
    const entry=proofEntries[index];if(!entry)return;
    proofIndex=index;adminProofUrl=entry.url||'';
    adminProofFile='DDSM-'+proofDay+'-'+String(entry.row.user_id)+'-'+String(entry.row.stop_id).replace(/[^A-Za-z0-9_-]/g,'')+(entry.kind==='receipt'?'-receipt':'')+'.jpg';
    if(resetZoom){setProofZoom(100);$('proofViewport').scrollTop=0;$('proofViewport').scrollLeft=0;}
    const label=proofLabel(entry.kind);
    for(let i=0;i<proofEntries.length;i++)proofEntries[i].button.setAttribute('aria-pressed',String(i===index));
    $('adminProofImage').alt=label;
    if(entry.url){$('adminProofImage').src=entry.url;$('adminProofImage').hidden=false;}
    else{$('adminProofImage').removeAttribute('src');$('adminProofImage').hidden=true;}
    $('adminProofDownload').disabled=!entry.url;
    say('adminProofInfo',(entry.row.recipient||entry.row.waybill||'배송지')+' · '+label+' · '+(index+1)+' / '+proofEntries.length+'장'+(entry.error?' · '+entry.error:entry.url?'':' · 사진 조회 중…'));
  }
  async function viewAdminProof(row,dayKey,kind='delivery'){
    const token=authToken;clearAdminProof();const seq=adminProofSeq;
    proofDay=dayKey;proofController=new AbortController();const signal=proofController.signal;
    const address=proofAddress(row.address);
    const source=photosView&&dayKey===$('deliveryDate').value?galleryRows:dayKey===liveDate?liveRows:[];
    const related=address?source.filter(r=>r.status==='done'&&proofAddress(r.address)===address):[];
    // Include the clicked shipment first; only group exact, nonempty stored addresses on this date.
    const seen=new Set();
    for(const r of [row,...related]){
      const key=String(r.user_id)+'|'+r.stop_id;if(seen.has(key))continue;seen.add(key);
      for(const type of ['delivery','receipt']){
        if(!(type==='delivery'?r.has_photo:r.has_receipt)&&!(r===row&&type===kind))continue;
        proofEntries.push({row:r,kind:type,url:'',error:'',button:null});
      }
    }
    say('adminProofTitle','주소별 배송 사진');
    say('adminProofAddress',(address||'주소 미확인')+' · '+dayKey+' · '+proofEntries.length+'장');
    const strip=$('proofStrip');strip.hidden=false;
    const entries=proofEntries;
    for(const [i,entry] of entries.entries()){
      const button=liveElement('button','proof-choice');button.type='button';
      const thumb=liveElement('span','proof-choice-thumb','조회 중…');
      button.append(thumb,liveElement('strong','',proofLabel(entry.kind)),liveElement('small','',entry.row.recipient||entry.row.waybill||'배송지'),liveElement('small','',(entry.row.waybill||'')+' · '+(entry.row.driver||'')));
      button.addEventListener('click',()=>displayProof(i));entry.button=button;entry.thumb=thumb;strip.append(button);
    }
    const initial=entries.findIndex(entry=>entry.row===row&&entry.kind===kind);
    displayProof(Math.max(0,initial));
    if(!$('adminProofDialog').open)$('adminProofDialog').showModal();
    async function fetchProof(entry){
      try{
        const query=new URLSearchParams({date:dayKey,user_id:String(entry.row.user_id),stop_id:entry.row.stop_id,kind:entry.kind});
        const res=await fetch(API_BASE+'admin/delivery-proof?'+query,{credentials:'omit',cache:'no-store',headers:{Authorization:'Bearer '+token},signal});
        if(!res.ok)throw Error((await res.json().catch(()=>null))?.error||'사진 조회 실패');
        if(!/^image\/jpeg/i.test(res.headers.get('Content-Type')||''))throw Error('사진 응답 형식 오류');
        const blob=await res.blob();if(seq!==adminProofSeq||token!==authToken||signal.aborted)return;
        entry.url=URL.createObjectURL(blob);const img=document.createElement('img');img.alt=proofLabel(entry.kind);img.src=entry.url;entry.thumb.replaceChildren(img);
      }catch(e){if(seq!==adminProofSeq||signal.aborted)return;entry.error=e.message;entry.thumb.textContent='조회 실패';}
      if(seq===adminProofSeq&&entries[proofIndex]===entry)displayProof(proofIndex,false);
    }
    // Fetch the selected image first, then the remaining images in bounded batches.
    const ordered=[entries[Math.max(0,initial)],...entries.filter((_,i)=>i!==Math.max(0,initial))];
    for(let i=0;i<ordered.length;i+=4){if(signal.aborted||seq!==adminProofSeq)return;await Promise.all(ordered.slice(i,i+4).map(fetchProof));}
  }
  let liveRows=[],liveDate='',liveDriver='',liveFilter='all',liveBusy=false,liveMap=null,liveMapSdk=null,livePins=[],liveMapSeq=0,liveFitKey='',liveDetailSeq=0;
  // Preserve the existing deep links while grouping them into four primary destinations.
  const requestedView=new URLSearchParams(location.search).get('view');
  const adminView=['upload','photos','live','settings','customers','businesses'].includes(requestedView)?requestedView:'home';
  const homeView=adminView==='home',uploadView=adminView==='upload',photosView=adminView==='photos',liveView=adminView==='live';
  const settingsView=adminView==='settings',customersView=adminView==='customers',businessesView=adminView==='businesses';
  const navGroup=photosView||liveView?'delivery':settingsView||customersView||businessesView?'settings':adminView;
  const DATE_KEY='ddsm:admin:date:v1';
  function setupAdminPage(){
    document.body.classList.add(adminView+'-view');
    for(const section of document.querySelectorAll('[data-admin-page]'))section.hidden=!section.dataset.adminPage.split(' ').includes(adminView);
    for(const link of document.querySelectorAll('[data-nav]'))if(link.dataset.nav===navGroup)link.setAttribute('aria-current','page');
    for(const link of document.querySelectorAll('[data-subnav]'))if(link.dataset.subnav===adminView)link.setAttribute('aria-current','page');
    const titles={home:'센터 관리콘솔',upload:'업로드 & 지도',photos:'배송현황',live:'배송현황',settings:'설정',customers:'설정',businesses:'설정'};
    document.querySelector('h1').textContent=titles[adminView];
    $('importForm').hidden=!uploadView;$('importStatus').hidden=!uploadView;
    if(customersView)say('deliveryDateLabel','적용 날짜');
    if(liveView)$('liveListDetails').open=true;
    let date=dateString();
    try{const saved=sessionStorage.getItem(DATE_KEY);if(/^\d{4}-\d{2}-\d{2}$/.test(saved||''))date=saved;}catch(_){}
    $('deliveryDate').value=date;
    if(!$('deliveryDate').value)$('deliveryDate').value=dateString();
  }
  let gallerySeq=0,galleryRows=[],galleryOffset=0,galleryController=null,galleryUrls=[],gallerySearchTimer=null;
  function clearGallery(){
    clearTimeout(gallerySearchTimer);gallerySearchTimer=null;
    ++gallerySeq;if(galleryController)galleryController.abort();galleryController=null;
    for(const url of galleryUrls)URL.revokeObjectURL(url);galleryUrls=[];
    $('photoGrid').replaceChildren();$('morePhotos').hidden=true;galleryOffset=0;
  }
  function selectedPhotos(){
    const normalize=value=>proofAddress(value).toLowerCase().replace(/\s+/g,'');
    const driver=$('photoDriver').value,query=normalize($('photoSearch').value);
    return galleryRows.filter(row=>{
      if(driver&&String(row.user_id)!==driver)return false;
      return !query||[row.address,row.recipient].some(value=>normalize(value).includes(query));
    });
  }
  function onPhotoSearch(event){
    if(event.isComposing||$('photoDriver').disabled)return;
    clearGallery();say('photoStatus','사진 검색 중…');
    gallerySearchTimer=setTimeout(()=>void appendPhotos(),180);
  }
  async function loadPhotos(){
    clearGallery();$('adminProofDialog').close();clearAdminProof();galleryRows=[];
    const dayKey=$('deliveryDate').value,seq=gallerySeq,token=authToken;
    if(!token||!dayKey){$('photoDriver').disabled=false;say('photoStatus','조회 날짜를 선택하세요.');return;}
    $('photoDriver').disabled=true;
    say('photoStatus','완료 사진 조회 중…');
    try{
      const result=await get('admin/delivery-status?date='+encodeURIComponent(dayKey));
      if(seq!==gallerySeq||token!==authToken||dayKey!==$('deliveryDate').value)return;
      galleryRows=(result.rows||[]).filter(r=>r.status==='done'&&(r.has_photo||r.has_receipt)).sort((a,b)=>String(b.completed_at||'').localeCompare(String(a.completed_at||'')));
      const picker=$('photoDriver'),previous=picker.value;picker.replaceChildren(new Option('전체 기사',''));
      const drivers=new Map(galleryRows.map(r=>[String(r.user_id),r.driver]));
      for(const [id,name] of drivers)picker.add(new Option(name||('기사 '+id),id));
      if(drivers.has(previous))picker.value=previous;
      void appendPhotos();
    }catch(e){if(seq===gallerySeq)say('photoStatus','완료 사진 조회 실패: '+e.message);}
    finally{if(seq===gallerySeq)$('photoDriver').disabled=false;}
  }
  async function appendPhotos(){
    const rows=selectedPhotos(),dayKey=$('deliveryDate').value,token=authToken,seq=gallerySeq;
    if(!token)return;
    if(!galleryController)galleryController=new AbortController();
    const signal=galleryController.signal;
    const page=rows.slice(galleryOffset,galleryOffset+18);galleryOffset+=page.length;
    $('morePhotos').hidden=true;
    const searching=!!proofAddress($('photoSearch').value);
    say('photoStatus',dayKey+' · '+(searching?'검색 결과 ':'사진 기록 ')+rows.length+'건'+(rows.length?' · '+galleryOffset+'건 표시':searching?' (일치하는 사진 없음)':' (사진 없음)'));
    const tasks=page.map(row=>{
      const button=liveElement('button','photo-card');button.type='button';
      const thumb=liveElement('div','photo-thumb','사진 불러오는 중…');
      const caption=liveElement('span','photo-caption');
      caption.append(liveElement('strong','',row.recipient||row.waybill||'배송 사진'),liveElement('small','photo-address',proofAddress(row.address)||'주소 미확인'),liveElement('small','',row.driver+' · '+row.round+'회차 · '+(row.waybill||'')),liveElement('small','',row.completed_at||''));
      if(row.has_receipt)caption.append(liveElement('small','receipt-indicator','영수증 있음'));
      const kind=row.has_photo?'delivery':'receipt';
      button.append(thumb,caption);button.addEventListener('click',()=>void viewAdminProof(row,dayKey,kind));
      $('photoGrid').append(button);
      return async()=>{
        try{
          const query=new URLSearchParams({date:dayKey,user_id:String(row.user_id),stop_id:row.stop_id,kind});
          const res=await fetch(API_BASE+'admin/delivery-proof?'+query,{credentials:'omit',cache:'no-store',headers:{Authorization:'Bearer '+token},signal});
          if(!res.ok||!/^image\/jpeg/i.test(res.headers.get('Content-Type')||''))throw Error('사진 조회 실패');
          const blob=await res.blob();
          if(seq!==gallerySeq||token!==authToken||signal.aborted)return;
          const url=URL.createObjectURL(blob);galleryUrls.push(url);
          const img=document.createElement('img');img.alt=(row.recipient||row.waybill)+' '+proofLabel(kind);img.src=url;thumb.replaceChildren(img);
        }catch(e){if(seq===gallerySeq&&!signal.aborted)thumb.textContent='사진 조회 실패 · 눌러 다시 확인';}
      };
    });
    // Bound concurrent photo requests on the phone-hosted server.
    for(let i=0;i<tasks.length;i+=4){if(signal.aborted||seq!==gallerySeq)return;await Promise.all(tasks.slice(i,i+4).map(run=>run()));}
    if(seq===gallerySeq)$('morePhotos').hidden=galleryOffset>=rows.length;
  }
  let businessSeq=0,businessOffset=0,businessTimer;
  async function loadBusinesses(append=false){
    const seq=++businessSeq;
    if(!append){businessOffset=0;$('businessCards').replaceChildren();}
    $('moreBusinesses').hidden=true;say('businessStatus','업체 목록 조회 중…');
    try{
      const result=await get('admin/business-master?q='+encodeURIComponent($('businessSearch').value.trim())+'&offset='+businessOffset);
      if(seq!==businessSeq)return;
      const fragment=document.createDocumentFragment();
      for(const row of result.businesses){
        const button=document.createElement('button');button.type='button';button.className='business-card';
        const name=document.createElement('strong');name.textContent=row.business_name||'업체명 미확인';
        const address=document.createElement('span');address.textContent=row.source_address||'주소 미확인';if(!row.source_address)address.className='business-missing';
        button.append(name,address);
        button.addEventListener('click',()=>{
          say('businessDialogTitle',row.business_name||'업체명 미확인');
          say('businessDialogAddress',row.source_address||'주소 미확인');
          say('businessDialogDates','최초 등장: '+row.first_seen+' · 최근 등장: '+row.last_seen);
          $('businessDialog').showModal();
        });
        fragment.append(button);
      }
      $('businessCards').append(fragment);businessOffset+=result.businesses.length;
      say('businessStatus','누적 '+result.total+'개 · 검색 '+result.matched+'개 · 표시 '+businessOffset+'개');
      $('moreBusinesses').hidden=businessOffset>=result.matched;
    }catch(e){if(seq===businessSeq)say('businessStatus','업체 목록 조회 실패: '+e.message);}
  }
  function liveElement(tag,cls,value){const el=document.createElement(tag);if(cls)el.className=cls;if(value!==undefined)el.textContent=String(value);return el;}
  function liveButton(label,action){const b=liveElement('button','',label);b.type='button';b.addEventListener('click',action);return b;}
  function filteredLive(){return liveRows.filter(r=>(!liveDriver||String(r.user_id)===liveDriver)&&(liveFilter==='all'||r.status===liveFilter));}
  function liveColor(group){return group.every(r=>r.status==='done')?'#A7DCC0':group.some(r=>r.status==='done')?'#D97706':'#2563EB';}
  async function drawLiveMap(){
    const seq=++liveMapSeq, shown=filteredLive().filter(valid), root=$('liveMapCanvas');
    if(!liveView||!authToken||!root)return;
    try{
      const sdk=liveMapSdk||await window.DDSM_NaverMap.loadSdk();if(seq!==liveMapSeq||!authToken)return;
      liveMapSdk=sdk;
      if(!liveMap)liveMap=new sdk.Map(root,{center:new sdk.LatLng(36.991,127.925),zoom:12});
      livePins.forEach(p=>p.setMap(null));livePins=[];
      const groups=new Map();
      for(const row of shown){const key=row.lat.toFixed(5)+','+row.lng.toFixed(5);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(row);}
      const bounds=new sdk.LatLngBounds();
      for(const group of groups.values()){
        const row=group[0],position=new sdk.LatLng(row.lat,row.lng);bounds.extend(position);
        const pin=new sdk.Marker({map:liveMap,position,title:group.length+'건',icon:{content:'<div class="admin-map-marker" style="background:'+liveColor(group)+';color:'+(group.every(r=>r.status==='done')?'#24533E':'#fff')+'">'+(group.length>1?group.length+'건':String(row.position??'•'))+'</div>',size:new sdk.Size(30,32),anchor:new sdk.Point(15,29)}});
        sdk.Event.addListener(pin,'click',()=>{const pick=group.length===1?group[0]:null;if(pick)void showLiveDetail(pick);else showLiveGroup(group);});
        livePins.push(pin);
      }
      const key=liveDate+'|'+liveDriver+'|'+liveFilter;
      if(shown.length&&liveFitKey!==key){liveFitKey=key;if(groups.size===1){liveMap.setCenter(new sdk.LatLng(shown[0].lat,shown[0].lng));liveMap.setZoom(16);}else liveMap.fitBounds(bounds);}
      say('liveMapInfo','지도 '+shown.length+'건 · 위치 미확인 '+(filteredLive().length-shown.length)+'건');
    }catch(e){if(seq===liveMapSeq)say('liveMapInfo','지도 표시 실패: '+e.message);}
  }
  function showLiveGroup(group){
    const dialog=$('liveDetailDialog'),root=$('liveDetailFields');++liveDetailSeq;root.replaceChildren();say('liveDetailTitle','같은 위치 배송지 '+group.length+'건');say('liveDetailStatus','배송지를 선택하세요.');
    $('liveDetailPhoto').hidden=true;$('liveDetailReceipt').hidden=true;
    group.forEach(r=>root.append(liveButton((r.round+'회차 '+(r.position??'')+'번 · '+(r.recipient||r.waybill)+' · '+(r.status==='done'?'완료':'미완료')),()=>void showLiveDetail(r))));
    if(!dialog.open)dialog.showModal();
  }
  async function showLiveDetail(row){
    const seq=++liveDetailSeq,token=authToken,dayKey=liveDate,dialog=$('liveDetailDialog'),root=$('liveDetailFields');root.replaceChildren();
    say('liveDetailTitle',row.recipient||row.waybill);say('liveDetailStatus','원본 엑셀 내역 조회 중…');
    const fields=[['운송장',row.waybill],['기사',row.driver],['배송 순번',row.round+'회차 '+(row.position??'—')+'번'],['상태',row.status==='done'?'완료':'미완료'],['완료 시각',row.completed_at],['주소',row.address],['연락처',row.phone],['메모',row.memo],['스캔 물품',row.scanned_items?.join(', ')]];
    function appendFields(title,entries){const box=liveElement('section','live-fields');box.append(liveElement('h3','',title));const dl=liveElement('dl','');for(const [key,value] of entries){dl.append(liveElement('dt','',key),liveElement('dd','',value==null||value===''?'—':value));}box.append(dl);root.append(box);}
    appendFields('현재 배송 정보',fields);
    const photo=$('liveDetailPhoto');photo.hidden=!row.has_photo;photo.onclick=()=>void viewAdminProof(row,dayKey);
    const receipt=$('liveDetailReceipt');receipt.hidden=!row.has_receipt;receipt.onclick=()=>void viewAdminProof(row,dayKey,'receipt');
    if(!dialog.open)dialog.showModal();
    try{
      const query=new URLSearchParams({date:dayKey,user_id:String(row.user_id),stop_id:row.stop_id});
      const result=await get('admin/delivery-detail?'+query);
      if(seq!==liveDetailSeq||token!==authToken||!dialog.open)return;
      const records=result.records||[];
      records.forEach(record=>appendFields((record.file||'원본')+' · '+record.sheet+' '+record.row+'행',Object.entries(record.fields||{})));
      say('liveDetailStatus',records.length?'저장된 원본 항목 '+records.length+'행 · 과거 4항목 업로드는 원본 재업로드 필요':'일치하는 원본 송장이 없습니다.');
    }catch(e){if(seq===liveDetailSeq)say('liveDetailStatus','원본 조회 실패: '+e.message);}
  }
  function renderLive(){
    const groups=new Map();for(const row of liveRows){const id=String(row.user_id);if(!groups.has(id))groups.set(id,{driver:row.driver,rows:[]});groups.get(id).rows.push(row);}
    if(liveDriver&&!groups.has(liveDriver))liveDriver='';
    const drivers=$('liveDrivers');drivers.replaceChildren();
    const all=liveButton('전체 기사 · '+liveRows.length+'건',()=>{liveDriver='';renderLive();});all.setAttribute('aria-pressed',String(!liveDriver));drivers.append(all);
    for(const [id,group] of groups){
      const done=group.rows.filter(r=>r.status==='done').length;
      const b=liveButton('',()=>{liveDriver=id;renderLive();});b.className='live-driver';b.setAttribute('aria-pressed',String(liveDriver===id));
      b.append(liveElement('strong','',group.driver||('기사 '+id)),liveElement('span','',done+' / '+group.rows.length+'건 완료 · 남은 '+(group.rows.length-done)+'건'));drivers.append(b);
    }
    const shown=filteredLive().sort((a,b)=>String(a.driver).localeCompare(String(b.driver))||a.round-b.round||(a.position||0)-(b.position||0));
    const root=$('deliveryStatusBody'),fragment=document.createDocumentFragment();
    for(const row of shown){
      const tr=liveElement('tr',row.status==='done'?'live-done':'live-pending');
      for(const value of [(row.position??'—')+'번',row.waybill,row.recipient,row.driver,row.round+'회차',row.address||'—',row.status==='done'?'완료':'미완료',row.completed_at||'—'])tr.append(liveElement('td','',value));
      const td=liveElement('td','');td.append(liveButton('상세',()=>void showLiveDetail(row)));if(row.has_photo)td.append(liveButton('사진 보기',()=>void viewAdminProof(row,liveDate)));if(row.has_receipt)td.append(liveButton('영수증',()=>void viewAdminProof(row,liveDate,'receipt')));tr.append(td);fragment.append(tr);
    }
    if(!shown.length){const tr=liveElement('tr','');const td=liveElement('td','','표시할 배송지가 없습니다.');td.colSpan=9;tr.append(td);fragment.append(tr);}
    root.replaceChildren(fragment);if(liveView)void drawLiveMap();
  }
  function renderHomeOverview(ready){
    const total=liveRows.length,done=liveRows.filter(r=>r.status==='done').length,rate=total?Math.round(done*100/total):0;
    say('homeTotal',ready?String(total):'—');say('homeDone',ready?String(done):'—');say('homePending',ready?String(total-done):'—');
    say('homeRate',ready?rate+'%':'—');$('homeProgress').value=ready?rate:0;
    const root=$('homeDrivers');root.replaceChildren();
    if(!ready){say('homeDriverCount','');return;}
    const groups=new Map();
    for(const row of liveRows){
      const key=String(row.user_id);
      if(!groups.has(key))groups.set(key,{name:row.driver||('기사 '+key),total:0,done:0});
      const group=groups.get(key);group.total++;if(row.status==='done')group.done++;
    }
    say('homeDriverCount',groups.size+'명');
    if(!groups.size){root.append(liveElement('p','home-empty','등록된 배송 내역이 없습니다.'));return;}
    for(const group of groups.values()){
      const card=liveElement('div','home-driver-card'),head=liveElement('div','home-driver-row');
      head.append(liveElement('strong','',group.name),liveElement('span','',group.done+' / '+group.total+'건'));
      const progress=document.createElement('progress');progress.max=group.total;progress.value=group.done;progress.setAttribute('aria-label',group.name+' 배송 완료 건수');
      card.append(head,progress);root.append(card);
    }
  }
  async function loadDeliveryStatus(){
    const dayKey=$('deliveryDate').value,seq=++deliveryStatusSeq,token=authToken;
    if(!token)return;
    if(liveDate!==dayKey){liveRows=[];liveDate=dayKey;liveDriver='';liveFitKey='';if(liveView)renderLive();if(homeView){renderHomeOverview(false);say('homeStatus','배송현황 조회 중…');}}
    liveBusy=true;
    try{
      const result=await get('admin/delivery-status?date='+encodeURIComponent(dayKey));
      if(seq!==deliveryStatusSeq||token!==authToken||dayKey!==$('deliveryDate').value)return;
      liveRows=result.rows||[];const done=liveRows.filter(r=>r.status==='done').length;
      say('deliveryStatusInfo','등록 '+liveRows.length+'건 · 완료 '+done+'건 · 미완료 '+(liveRows.length-done)+'건 · '+new Date().toLocaleTimeString('ko-KR')+' 갱신');
      if(liveView)renderLive();
      if(homeView){renderHomeOverview(true);say('homeStatus',dayKey+' · '+new Date().toLocaleTimeString('ko-KR')+' 갱신');}
      if(uploadView&&map)drawMap();
    }catch(e){if(seq===deliveryStatusSeq){if(e.status===401||e.status===403){liveRows=[];if(liveView)renderLive();++liveDetailSeq;$('liveDetailDialog').close();$('adminProofDialog').close();}say('deliveryStatusInfo','배송현황 조회 실패: '+e.message);if(homeView){renderHomeOverview(false);say('homeStatus','배송현황 조회 실패: '+e.message);}}}
    finally{if(seq===deliveryStatusSeq)liveBusy=false;}
  }
  function clearImportHistory(message){
    $('importHistoryBody').replaceChildren();
    $('importHistoryTable').hidden=true;
    say('importHistoryStatus',message);
  }
  function formatImportSize(bytes){
    if(!Number.isFinite(bytes)||bytes<1)return '—';
    if(bytes<1024)return bytes+' B';
    if(bytes<1024*1024)return (bytes/1024).toFixed(1)+' KB';
    return (bytes/(1024*1024)).toFixed(2)+' MB';
  }
  function formatImportTime(value){
    // SQLite CURRENT_TIMESTAMP is UTC. Display it in the local timezone.
    const time=new Date(String(value||'').replace(' ','T')+'Z');
    return Number.isNaN(time.getTime())?'—':time.toLocaleString('ko-KR');
  }
  async function downloadImportOriginal(item,button){
    const token=authToken,date=$('deliveryDate').value;
    if(!token)return;
    button.disabled=true;button.textContent='다운로드 중…';
    try{
      const response=await fetch(API_BASE+'admin/imports/'+encodeURIComponent(item.id)+'/download',{
        headers:{Authorization:'Bearer '+token},credentials:'omit',cache:'no-store'
      });
      if(!response.ok){
        const error=await response.json().catch(()=>null);
        throw Error(error?.error||'원본 다운로드 실패 ('+response.status+')');
      }
      const blob=await response.blob();
      if(token!==authToken||date!==$('deliveryDate').value)return;
      if(blob.size!==item.size_bytes)throw Error('파일 크기가 일치하지 않습니다. 다시 시도하세요.');
      const url=URL.createObjectURL(blob);
      try{
        const a=document.createElement('a');
        a.href=url;a.download=item.filename;
        document.body.append(a);a.click();a.remove();
      }finally{setTimeout(()=>URL.revokeObjectURL(url),60000);}
      say('importHistoryStatus',item.filename+' · 원본 다운로드 요청 완료');
    }catch(e){
      if(token===authToken&&date===$('deliveryDate').value)say('importHistoryStatus','다운로드 실패: '+e.message);
    }finally{button.disabled=false;button.textContent='원본 다운로드';}
  }
  function renderImportHistory(info){
    clearImportHistory('해당 날짜의 업로드 기록이 없습니다.');
    if(!Array.isArray(info.imports)){
      say('importHistoryStatus','원본 보관 기능은 서버 업데이트 후 사용할 수 있습니다.');return;
    }
    if(!info.imports.length)return;
    const tbody=$('importHistoryBody');
    for(const item of info.imports){
      const tr=document.createElement('tr'),action=document.createElement('td');
      tr.append(textCell(item.filename),textCell(formatImportTime(item.created_at)),
        textCell(item.total_rows+'건'),textCell(formatImportSize(item.size_bytes)));
      if(item.has_original){
        const button=document.createElement('button');button.type='button';button.className='row-edit';
        button.textContent='원본 다운로드';
        button.addEventListener('click',()=>void downloadImportOriginal(item,button));
        action.append(button);
      }else{action.textContent='원본 미보관';action.className='unarchived-original';}
      tr.append(action);tbody.append(tr);
    }
    $('importHistoryTable').hidden=false;
    say('importHistoryStatus','업로드 '+info.imports.length+'회 · 원본 '+info.imports.filter(item=>item.has_original).length+'개 보관');
  }
  async function loadDay() {
    if(photosView){await loadPhotos();return;}
    if(customersView){await loadRecurring();return;}
    if(homeView||liveView){await loadDeliveryStatus();return;}
    if(!uploadView)return;
    void loadDeliveryStatus();
    const date=$('deliveryDate').value;
    const token=++updateSeq;
    say('importStatus','당일 원본 데이터 조회 중…');
    clearImportHistory('업로드 이력 조회 중…');
    try {
      const info=await get('admin/deliveries?date='+encodeURIComponent(date));
      if(token!==updateSeq)return;
      rows=info.rows;
      columns=info.columns;
      say('totalCount',String(info.total));
      say('mapCount',String(info.located));
      say('missingCount',String(info.unlocated));
      say('lastImport',info.last_import?.filename||'—');
      renderImportHistory(info);
      say('importStatus',date+' · 원본 '+info.total+'건 · 위치 미확인 '+info.unlocated+'건');
      fitOnce=false;
      selected=null;
      closeEditor();
      renderTable();
      renderUnlocated();
      try { await ensureMap();drawMap();} catch (_) {}
      if(token!==updateSeq)return;
      // Use a bounded number of address queries; avoids unexpectedly exhausting map quota.
      if(rows.length&&rows.some(x=>!x.located&&(x.registry_address||x.source_address))) autoGeocode(60);
    } catch(e){if(token===updateSeq){say('importStatus','조회 실패: '+e.message);clearImportHistory('업로드 이력 조회 실패: '+e.message);}}
  }
  async function importExcel(event) {
    event.preventDefault();
    if(!$('excelFile').files[0])return;
    const file=$('excelFile').files[0],date=$('deliveryDate').value;
    if(file.size>8*1024*1024){say('importStatus','8MB 이하 파일만 지원합니다.');return;}
    const body=new FormData();
    body.append('date',date);body.append('file',file,file.name);
    const button=$('importBtn');button.disabled=true;
    say('importStatus','원본 엑셀을 분석하고 모든 행을 저장하는 중…');
    try {
      const result=await post('admin/import',body);
      geocodeTried.clear();
      await loadDay();
      say('importStatus',file.name+' · '+result.imported+'행 반영 · 신규 '+result.added+'건 / 갱신 '+result.updated+'건'+(result.original_saved?' · 원본 보관 완료':' · 원본 미보관 (서버 업데이트 필요)'));
    }catch(e){say('importStatus','업로드 실패: '+e.message);}
    finally{button.disabled=false;}
  }
  const textCell=(text)=>{const td=document.createElement('td');td.textContent=String(text??'');return td;};
  function displayedRows() {
    const filter=$('filterSelect').value;
    const q=$('searchInput').value.trim().toLocaleLowerCase();
    return rows.filter(r=>{
      if(filter==='missing'&&r.located)return false;
      if(filter==='name-only'&&!r.name_only)return false;
      if(filter==='mapped'&&!r.located)return false;
      if(!q)return true;
      return [r.waybill,r.business_name,r.registry_address,r.source_address,
        r.cod_amount,r.recipient_phone].some(x=>String(x||'').toLocaleLowerCase().includes(q));
    });
  }
  function appendPage() {
    const tbody=$('rawBody');
    for(const row of visibleFiltered.slice(currentPage*chunkSize,(currentPage+1)*chunkSize)){
      const tr=document.createElement('tr');tr.dataset.id=String(row.id);
      const action=document.createElement('td');
      const actions=document.createElement('div');actions.className='row-actions';
      const button=document.createElement('button');button.type='button';
      button.className='row-edit';button.textContent=row.located?'위치 수정':'위치 지정';
      button.addEventListener('click',()=>selectRow(row.id));
      const addressButton=document.createElement('button');addressButton.type='button';
      addressButton.textContent='주소 입력';
      addressButton.addEventListener('click',()=>openAddressDialog(row.id));
      actions.append(button,addressButton);action.append(actions);tr.append(action);
      const state=textCell(row.located?'● 지도 표시':'○ 위치 미확인');
      state.className=row.located?'mapped':'missing';tr.append(state);
      tr.append(textCell(row.waybill));
      tr.append(textCell(row.business_name||'수취인 미입력'));
      tr.append(textCell(row.registry_address||row.source_address||'주소 없음'));
      tr.append(textCell(row.cod_amount||'미확인'));
      tr.append(textCell(row.recipient_phone||'연락처 없음'));
      tbody.append(tr);
    }
    currentPage++;
    const shown=Math.min(currentPage*chunkSize,visibleFiltered.length);
    $('tableInfo').textContent='전체 '+rows.length+'건 · 검색 '+visibleFiltered.length+'건 · 표시 '+shown+'건';
    const more=$('showMoreBtn');
    if(more)more.hidden=shown>=visibleFiltered.length;
  }
  function renderTable() {
    const head=$('rawHeader'),body=$('rawBody');head.replaceChildren();body.replaceChildren();
    const tr=document.createElement('tr');
    ['작업','지도 상태','운송장','수취인명','주소','착불유무','연락처'].forEach(c=>{
      const th=document.createElement('th');th.textContent=c;tr.append(th);
    });head.append(tr);
    visibleFiltered=displayedRows();currentPage=0;appendPage();
  }
  function focusSelectedRow(id) {
    document.querySelectorAll('.row-selected').forEach(el=>el.classList.remove('row-selected'));
    const match=[...$('rawBody').children].find(tr=>tr.dataset.id===String(id));
    if(match){match.classList.add('row-selected');match.scrollIntoView({block:'nearest',behavior:'smooth'});}
  }
  function openAddressDialog(id) {
    const row = rows.find(item => item.id === id);
    if (!row) return;
    addressRow = row;
    say('addressRowInfo', rowName(row) + ' · 운송장 ' + (row.waybill || '미등록'));
    $('newAddress').value = row.registry_address || (row.name_only?'':row.source_address) || '';
    $('rememberAddress').checked=Boolean(row.name_only);
    say('addressError', '');
    $('addressDialog').showModal();
    $('newAddress').select();
  }
  async function saveAddress(event) {
    event.preventDefault();
    const dialog = $('addressDialog');
    const button = $('saveAddressBtn');
    const input = $('newAddress');
    const row = addressRow;
    if (!row || button.disabled || manualLocationBusy) return;
    const address = input.value.trim();
    if (!address) {
      say('addressError', '배송 주소를 입력하세요.');
      input.focus();
      return;
    }
    const cancel = $('cancelAddressBtn');
    manualLocationBusy=true;
    button.disabled = cancel.disabled = input.readOnly = true;
    say('addressError', '');
    try {
      // Save the address first. Existing manually verified coordinates take priority.
      const targetDate=$('deliveryDate').value;
      const remember=$('rememberAddress').checked;
      await beforeManualLocation();
      say('addressError','주소 저장 및 지도 위치 확인 중…');
      const saved=await post('admin/deliveries/' + row.id + '/location', {address,remember_recipient:remember});
      closeEditor();
      let message='주소 저장 완료 · 위치 미확인: 위치 지정을 눌러 확인하세요.';
      let current=null;
      try{
        // Query the original day even if the operator changes the date while saving.
        const response=await get('admin/deliveries?date='+encodeURIComponent(targetDate));
        current=response.rows.find(item=>item.id===row.id);
        if(current?.located&&valid(current)){
          message='주소 저장 완료 · 기존 지도 위치 연결 완료';
        }else if(current&&current.destination_id===saved.destination_id){
          const canonical=current.registry_address||address;
          await ensureMap();
          const point=await lookupCoordinates([canonical]);
          if(point?.verified&&valid(point)){
            // Recheck the master after the network lookup; never replace a pin
            // saved by another operator in the meantime.
            const latest=await get('admin/deliveries?date='+encodeURIComponent(targetDate));
            const check=latest.rows.find(item=>item.id===row.id);
            if(check?.located&&valid(check)){
              message='주소 저장 완료 · 기존 지도 위치 연결 완료';
            }else if(check&&check.destination_id===saved.destination_id&&
                     (check.registry_address||address)===canonical){
              await post('admin/deliveries/'+row.id+'/location',{
                destination_id:saved.destination_id,lat:point.lat,lng:point.lng
              });
              message='주소 및 지도 위치 저장 완료';
            }
          }
        }
      }catch(_){message='주소 저장 완료 · 좌표 조회 실패: 위치 지정을 눌러 확인하세요.';}
      dialog.close();
      await refreshSaved(message);
    } catch (error) {
      say('addressError', '주소 저장 실패: ' + error.message);
    } finally {
      manualLocationBusy=false;
      button.disabled = cancel.disabled = input.readOnly = false;
    }
  }
  function selectRow(id) {
    const row=rows.find(r=>r.id===id);if(!row)return;
    selected=row;editorOpen=true;
    $('locationEditor').hidden=false;
    $('mapCrosshair').hidden=false;
    $('mapPinSaveBar').hidden=false;
    say('editName','배송지 · '+rowName(row));
    say('editInfo','운송장 '+(row.waybill||'미등록')+' · 원본 '+row.sheet_name+' '+row.source_row+'행');
    $('editAddress').value=row.registry_address||(row.name_only?'':row.source_address)||'';
    $('rememberLocation').checked=Boolean(row.name_only);
    const plan=addressPlan(row);
    say('locationHint','주소 판별: '+plan.label+' · 검색 후보: '+(plan.queries.join(' / ')||'없음')+'. 지도를 확인하고 중앙 마커를 조정한 뒤 저장하세요.');
    focusSelectedRow(id);
    if(map&&valid(row)){
      map.setCenter(new maps.LatLng(row.lat,row.lng));map.setZoom(17);
    }
    searchSaved(row.business_name);
    $('locationEditor').scrollIntoView({block:'nearest',behavior:'smooth'});
  }
  function closeEditor() {
    selected=null;editorOpen=false;
    $('locationEditor').hidden=true;$('mapCrosshair').hidden=true;
    $('mapPinSaveBar').hidden=true;
    $('savedDestinationPanel').hidden=true;
    document.querySelectorAll('.row-selected').forEach(el=>el.classList.remove('row-selected'));
  }
  async function searchSaved(name){
    $('savedDestinationPanel').hidden=true;
    if(!name||name.length<2)return;
    try {
      const data=await get('admin/destinations?q='+encodeURIComponent(name));
      if(!selected||selected.business_name!==name||!data.destinations.length)return;
      const list=$('savedDestinationSelect');list.replaceChildren();
      data.destinations.forEach(d=>{
        const option=document.createElement('option');option.value=String(d.id);
        option.textContent=(d.business_name||'상호 없음')+' · '+d.address;
        list.append(option);
      });
      $('savedDestinationPanel').hidden=false;
    }catch(_){}
  }
  async function linkSaved() {
    if(!selected||manualLocationBusy)return;
    const destinationId=Number($('savedDestinationSelect').value);
    if(!Number.isSafeInteger(destinationId))return;
    manualLocationBusy=true;$('linkDestinationBtn').disabled=true;
    try {
      const row=selected,remember=$('rememberLocation').checked;
      await beforeManualLocation();
      await post('admin/deliveries/'+row.id+'/location',{destination_id:destinationId,remember_recipient:remember});
      closeEditor();await refreshSaved('기존 배송지 연결 완료');
    }catch(e){say('locationHint','연결 실패: '+e.message);}
    finally{manualLocationBusy=false;$('linkDestinationBtn').disabled=false;}
  }
  function addressValues(row, override = null) {
    const primary = override === null ? (row?.registry_address || row?.source_address || '') : override;
    const entries = [primary];
    // A manually corrected address must not be mixed with outdated spreadsheet alternatives.
    if (override !== null || (row?.registry_address && row.registry_address !== row.source_address)) return entries;
    for (const [header, value] of Object.entries(row?.raw || {})) {
      if (/(?:도로명.*주소|지번.*주소)/.test(header.replace(/\s+/g, '')) && String(value || '').trim()) {
        entries.push(String(value));
      }
    }
    return [...new Set(entries.filter(Boolean))];
  }
  const addressPlan = row => window.DDSM_Address.analyze(addressValues(row));
  async function lookupCoordinates(values, manual = false) {
    return window.DDSM_Address.resolve(maps, values, {manual});
  }
  async function searchAddress(){
    const address=$('editAddress').value.trim();
    if(address.length<4){say('locationHint','정확한 주소를 입력하세요.');return;}
    const selectedId=selected?.id;
    try{
      await ensureMap();
      say('locationHint','네이버 주소를 검색하는 중…');
      const coords=await lookupCoordinates(addressValues(null,address),true);
      if(!editorOpen||selected?.id!==selectedId)return;
      if(!coords) {
        say('locationHint','주소를 찾지 못했습니다. 지도를 직접 움직여 지정하세요.');
        return;
      }
      map.setCenter(new maps.LatLng(coords.lat,coords.lng));
      map.setZoom(17);
      say('locationHint',coords.verified
        ? '주소가 일치합니다. 동·호수는 원본에 보존되며 지도 중앙을 확인한 뒤 저장하세요.'
        : '주소를 정확히 검증하지 못한 참고 위치입니다. 실제 배송지를 지도에서 확인하고 중앙을 조정한 뒤 저장하세요.');
    }catch(e){say('locationHint',e.message);}
  }
  async function saveCenter() {
    if(!selected||!map||manualLocationBusy)return;
    const address=$('editAddress').value.trim();
    if(!address && !selected.business_name.trim()) {say('locationHint','주소 또는 상호명이 필요합니다.');return;}
    const center=map.getCenter(),row=selected,remember=$('rememberLocation').checked;
    manualLocationBusy=true;$('saveCenterBtn').disabled=$('mapPinSaveBtn').disabled=true;
    try{
      await beforeManualLocation();
      await post('admin/deliveries/'+row.id+'/location',{
        address, business_name:row.business_name,
        lat:center.lat(), lng:center.lng(), remember_recipient:remember
      });
      closeEditor();await refreshSaved('배송 위치 저장 완료');
    }catch(e){say('locationHint','위치 저장 실패: '+e.message);}
    finally{manualLocationBusy=false;$('saveCenterBtn').disabled=$('mapPinSaveBtn').disabled=false;}
  }
  let geocodeRunning=false;
  const geocodeTried=new Set();
  async function autoGeocode(limit=60){
    if(geocodeRunning||manualLocationBusy)return;
    geocodeRunning=true;
    try {
      await ensureMap();
      const targetDate=$('deliveryDate').value;
      const daySequence=updateSeq;
      let stored=0,attempted=0;
      const unresolved=rows.filter(x=>!x.located&&addressValues(x).some(value=>value.trim().length>=4)
        && !geocodeTried.has(targetDate+'|'+x.id+'|'+addressValues(x)[0]));
      // Cache lookups per address so recurring shipments do not waste API quota.
      const addressCache=new Map();
      for(const row of unresolved.slice(0,limit)){
        if(daySequence!==updateSeq || targetDate!==$('deliveryDate').value)break;
        if(addressRow?.id===row.id||selected?.id===row.id||manualLocationBusy)continue;
        attempted++;
        const values=addressValues(row);
        const address=values[0]?.trim()||'';
        const cacheKey=values.join('\u001f');
        let coords=addressCache.get(cacheKey);
        if(coords===undefined){
          coords=await lookupCoordinates(values);
          addressCache.set(cacheKey,coords);
        }
        const current = rows.find(item => item.id === row.id);
        if(daySequence!==updateSeq || targetDate!==$('deliveryDate').value)break;
        if(!current || addressRow?.id===row.id || selected?.id===row.id || manualLocationBusy || addressValues(current)[0]!==values[0])continue;
        geocodeTried.add(targetDate+'|'+row.id+'|'+values[0]);
        if(coords){
          const done = post('admin/deliveries/'+row.id+'/location',{
            address,business_name:row.business_name,lat:coords.lat,lng:coords.lng
          });
          autoLocationWrite = { id: row.id, done };
          try {
            await done;
            stored++;
          } catch(_){} finally { autoLocationWrite = null; }
        }
        if(attempted%10===0)say('importStatus','주소 좌표 자동 조회 '+attempted+'건 · 저장 '+stored+'건');
      }
      if(daySequence===updateSeq && targetDate===$('deliveryDate').value && !addressRow){
        if(stored)await loadDayWithoutGeocode();
        say('importStatus','주소 좌표 확인 완료 · 조회 '+attempted+'건 / 저장 '+stored+'건. 미확인은 목록에서 관리하세요.');
      }
    }catch(e){say('importStatus','주소 좌표 찾기 실패: '+e.message);}
    finally{geocodeRunning=false;}
  }
  async function loadDayWithoutGeocode(){
    const date=$('deliveryDate').value;
    const token=++updateSeq;
    const response=await get('admin/deliveries?date='+encodeURIComponent(date));
    if(token!==updateSeq)return;
    rows=response.rows;columns=response.columns;
    say('totalCount',String(response.total));
    say('mapCount',String(response.located));
    say('missingCount',String(response.unlocated));
    say('lastImport',response.last_import?.filename||'—');
    renderImportHistory(response);
    const scroll=$('rawTable').parentElement,top=scroll.scrollTop,left=scroll.scrollLeft;
    renderTable();renderUnlocated();drawMap();
    scroll.scrollTop=top;scroll.scrollLeft=left;
    return true;
  }
  function setRecurringCollapsed(collapsed){
    $('recurringContent').hidden=collapsed;
    $('toggleRecurring').textContent=collapsed?'펼치기 ▾':'접기 ▴';
    $('toggleRecurring').setAttribute('aria-expanded',String(!collapsed));
    try{sessionStorage.setItem('ddsm:admin:recurring-collapsed:v1',collapsed?'1':'0');}catch(_){}
  }
  function bind(){
    let collapsed=false;
    try{collapsed=sessionStorage.getItem('ddsm:admin:recurring-collapsed:v1')==='1';}catch(_){}
    setRecurringCollapsed(customersView?false:collapsed);
    setupAdminPage();
    $('customerCreateForm').addEventListener('submit',createCustomer);
    $('toggleRecurring').addEventListener('click',()=>setRecurringCollapsed(!$('recurringContent').hidden));
    $('centerLoginForm').addEventListener('submit',openCenter);
    $('retryCenter').addEventListener('click',validateSession);
    $('changeCenter').addEventListener('click',leaveCenter);
    $('showDriverCode').addEventListener('click',showDriverCode);
    $('showPaymentSettings').addEventListener('click',showPaymentSettings);
    $('paymentSettingsForm').addEventListener('submit',savePaymentSettings);
    $('closePaymentSettings').addEventListener('click',()=>$('paymentSettingsDialog').close());
    $('paymentSettingsDialog').addEventListener('cancel',e=>{if(paymentSettingsBusy)e.preventDefault();});
    $('paymentSettingsDialog').addEventListener('close',clearPaymentSettings);
    $('showSmsTemplates').addEventListener('click',showSmsTemplates);
    $('smsTemplatesForm').addEventListener('submit',saveSmsTemplates);
    $('resetSmsTemplates').addEventListener('click',resetSmsTemplates);
    $('closeSmsTemplates').addEventListener('click',()=>$('smsTemplatesDialog').close());
    $('smsTemplatesDialog').addEventListener('cancel',e=>{if(smsTemplatesBusy)e.preventDefault();});
    $('smsTemplatesDialog').addEventListener('close',clearSmsTemplates);
    $('renewDriverCode').addEventListener('click',()=>void issueDriverCode(true));
    $('driverCodePhone').addEventListener('input',()=>{clearDriverCode();$('renewDriverCode').disabled=false;say('driverCodeExpiry','기사 번호에 맞는 코드를 발급하세요.');});
    $('copyDriverCode').addEventListener('click',copyDriverCode);
    $('closeDriverCode').addEventListener('click',()=>$('driverCodeDialog').close());
    $('driverCodeDialog').addEventListener('close',clearDriverCode);
    $('deliveryDate').addEventListener('change',()=>{try{sessionStorage.setItem(DATE_KEY,$('deliveryDate').value);}catch(_){}void loadDay();});
    $('refreshBtn').addEventListener('click',loadDay);
    $('refreshDeliveryStatus').addEventListener('click',loadDeliveryStatus);
    $('liveStatusFilter').addEventListener('change',e=>{liveFilter=e.target.value;renderLive();});
    $('liveDetailClose').addEventListener('click',()=>$('liveDetailDialog').close());
    $('liveDetailDialog').addEventListener('close',()=>{++liveDetailSeq;$('liveDetailFields').replaceChildren();$('liveDetailPhoto').onclick=null;$('liveDetailReceipt').onclick=null;});
    $('photoSearch').addEventListener('input',onPhotoSearch);
    $('photoSearch').addEventListener('compositionend',onPhotoSearch);
    $('photoDriver').addEventListener('change',()=>{if($('photoDriver').disabled)return;clearGallery();void appendPhotos();});
    $('morePhotos').addEventListener('click',()=>void appendPhotos());
    $('photoSize').addEventListener('input',()=>{$('photoGrid').style.setProperty('--photo-size',$('photoSize').value+'px');});
    $('proofZoomOut').addEventListener('click',()=>setProofZoom(proofZoom-25));
    $('proofZoomIn').addEventListener('click',()=>setProofZoom(proofZoom+25));
    $('proofZoomReset').addEventListener('click',()=>setProofZoom(100));
    $('refreshBusinesses').addEventListener('click',()=>loadBusinesses());
    $('businessSearch').addEventListener('input',()=>{clearTimeout(businessTimer);++businessSeq;$('moreBusinesses').hidden=true;businessTimer=setTimeout(()=>loadBusinesses(),250);});
    $('moreBusinesses').addEventListener('click',()=>loadBusinesses(true));
    $('businessDialogClose').addEventListener('click',()=>$('businessDialog').close());
    const refreshLiveStatus=()=>{if((homeView||liveView||uploadView)&&authToken&&!document.hidden&&!liveBusy&&!$('dashboard').hidden)void loadDeliveryStatus();};
    setInterval(refreshLiveStatus,60000);
    document.addEventListener('visibilitychange',refreshLiveStatus);
    $('adminProofClose').addEventListener('click',()=>$('adminProofDialog').close());
    $('adminProofDialog').addEventListener('close',clearAdminProof);
    $('adminProofDownload').addEventListener('click',()=>{if(adminProofUrl){const a=document.createElement('a');a.href=adminProofUrl;a.download=adminProofFile;document.body.append(a);a.click();a.remove();}});
    $('refreshRecurring').addEventListener('click',loadRecurring);
    $('recurringMapSearch').addEventListener('click',searchRecurringMap);
    $('recurringMapSave').addEventListener('click',saveRecurringMap);
    $('recurringMapCancel').addEventListener('click',()=>$('recurringMapDialog').close());
    $('recurringMapDialog').addEventListener('cancel',e=>{if(manualLocationBusy)e.preventDefault();});
    $('recurringMapDialog').addEventListener('close',()=>{++recurringSeq;recurringDraft=null;});
    $('recurringSearch').addEventListener('change',loadRecurring);
    $('excelFile').addEventListener('change',()=>say('fileName',$('excelFile').files[0]?.name||'선택된 파일 없음'));
    $('importForm').addEventListener('submit',importExcel);
    $('searchInput').addEventListener('input',renderTable);
    $('filterSelect').addEventListener('change',renderTable);
    $('filterMissingBtn').addEventListener('click',()=>{
      $('filterSelect').value='missing';
      renderTable();
      $('rawTable').scrollIntoView({block:'start',behavior:'smooth'});
    });
    $('fitBtn').addEventListener('click',fit);
    $('geocodeBtn').addEventListener('click',()=>autoGeocode(200));
    $('addressForm').addEventListener('submit',saveAddress);
    $('cancelAddressBtn').addEventListener('click',()=>$('addressDialog').close());
    $('addressDialog').addEventListener('cancel',event=>{
      if ($('saveAddressBtn').disabled) event.preventDefault();
    });
    $('addressDialog').addEventListener('close',()=>{addressRow=null;});
    $('cancelLocationBtn').addEventListener('click',closeEditor);
    $('saveCenterBtn').addEventListener('click',saveCenter);
    $('mapPinSaveBtn').addEventListener('click',saveCenter);
    $('searchAddressBtn').addEventListener('click',searchAddress);
    $('linkDestinationBtn').addEventListener('click',linkSaved);
    $('showMoreBtn')?.addEventListener('click',appendPage);
  }
  bind();validateSession();
})();
