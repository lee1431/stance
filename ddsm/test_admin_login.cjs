const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path');
const {JSDOM}=require('jsdom');
const read=p=>fs.readFileSync(path.join(__dirname,p),'utf8');
const tick=()=>new Promise(r=>setTimeout(r,25));
let dom=new JSDOM(read('admin/index.html'),{url:'https://llsshh.com/ddsm/admin/?view=settings',runScripts:'outside-only'});
let w=dom.window;const $=id=>w.document.getElementById(id);
let oldApi=true,requests=[],token='s_a_'+'k'.repeat(64);
let recurring={id:1,recipient_name:'고객A',phone:'',address:'충주시 문화동',lat:null,lng:null},updates=0;
let deliveries=[],coordinateWrites=0,lookups=0,statusRows=[];
let imports=null,downloaded=[];
class LatLng{constructor(lat,lng){this.a=lat;this.b=lng;}lat(){return this.a;}lng(){return this.b;}}
class MapMock{constructor(){}setCenter(){}setZoom(){}fitBounds(){}}
class MarkerMock{constructor(o){this.position=o.position;}getPosition(){return this.position;}setMap(){}}
const sdk={Map:MapMock,LatLng,Marker:MarkerMock,Size:class{},Point:class{},Position:{TOP_RIGHT:1},Event:{addListener(){},trigger(){}}};
w.requestAnimationFrame=()=>0;
w.HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
w.HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');this.dispatchEvent(new w.Event('close'));};
w.localStorage.setItem('ddsm:center:admin:v1','x'.repeat(64));
w.DDSM_NaverMap={loadSdk:async()=>{throw Error('mock SDK disabled');}};
function result(ok,status,body){return {ok,status,json:async()=>body};}
w.fetch=async(url,opts)=>{
 const endpoint=url.split('/ddsm/api/')[1];
 requests.push({endpoint,auth:opts.headers.Authorization});
 if(endpoint==='connection/admin-centers'){
   assert.equal(opts.headers.Authorization,undefined);
   if(oldApi)return result(false,404,{ok:false,error:'old API'});
   return result(true,200,{ok:true,centers:[{id:'a',name:'충주센터'},{id:'b',name:'다른센터'}]});
 }
 if(endpoint==='connection/admin-login'){
   assert.equal(opts.headers.Authorization,undefined);
   const body=JSON.parse(opts.body);
   if(body.password!=='test-password')return result(false,403,{ok:false,error:'비밀번호가 일치하지 않습니다.'});
   assert.equal(body.center,'a');
   return result(true,200,{ok:true,center:'a',token,expires_at:Date.now()/1000+3600});
 }
 assert.equal(opts.headers.Authorization,'Bearer '+token);
 if(endpoint==='admin/me')return result(true,200,{ok:true,admin:true});
 if(endpoint.startsWith('admin/delivery-status?'))return result(true,200,{ok:true,rows:statusRows});
 if(endpoint==='connection/code'){assert.equal(JSON.parse(opts.body).phone,'01012345678');return result(true,200,{ok:true,center:'a',code:'12345678',expires_at:Date.now()/1000+600});}
 if(endpoint.startsWith('admin/deliveries?'))return result(true,200,{ok:true,total:deliveries.length,located:deliveries.filter(x=>x.located).length,unlocated:deliveries.filter(x=>!x.located).length,rows:deliveries.map(x=>({...x})),columns:[],
   ...(imports===null?{}:{imports:new URL(url).searchParams.get('date')==='2026-12-23'?imports:[]})});
 if(endpoint==='admin/imports/2/download')return {ok:true,status:200,blob:async()=>new w.Blob(['raw'])};
 if(endpoint.startsWith('admin/deliveries/')&&endpoint.endsWith('/location')){
   const id=Number(endpoint.split('/')[2]),row=deliveries.find(x=>x.id===id),body=JSON.parse(opts.body);
   if(body.address){row.registry_address=body.address;row.destination_id=id;
     if(id===2){row.lat=36.99;row.lng=127.92;row.located=true;}
   }
   if(body.lat!==undefined){coordinateWrites++;row.lat=body.lat;row.lng=body.lng;row.located=true;}
   return result(true,200,{ok:true,destination_id:id});
 }
 if(endpoint.startsWith('admin/customers?'))return result(true,200,{ok:true,recipients:[{...recurring}]});
 if(endpoint.startsWith('admin/business-master?'))return result(true,200,{ok:true,businesses:[],total:0,matched:0});
 if(endpoint==='admin/customers/1/update'){updates++;recurring={...recurring,...JSON.parse(opts.body)};return result(true,200,{ok:true});}
 throw Error('Unexpected endpoint '+endpoint);
};
const fetchMock=w.fetch;
function primaryMenu(expected){
 const links=[...$('mainNav').querySelectorAll('a')];
 assert.deepEqual(links.map(a=>a.textContent),['메인화면','업로드&지도','배송현황','설정']);
 assert.equal(links.filter(a=>a.getAttribute('aria-current')==='page').length,1);
 assert.equal(links.find(a=>a.getAttribute('aria-current')==='page').dataset.nav,expected);
}
async function switchPage(view,group){
 const stored={};for(let i=0;i<w.sessionStorage.length;i++){const key=w.sessionStorage.key(i);stored[key]=w.sessionStorage.getItem(key);}
 dom.window.close();
 dom=new JSDOM(read('admin/index.html'),{url:'https://llsshh.com/ddsm/admin/'+(view?'?view='+view:''),runScripts:'outside-only'});
 w=dom.window;for(const [key,value] of Object.entries(stored))w.sessionStorage.setItem(key,value);
 w.requestAnimationFrame=()=>0;w.fetch=fetchMock;
 w.HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
 w.HTMLDialogElement.prototype.close=function(){this.removeAttribute('open');this.dispatchEvent(new w.Event('close'));};
 w.DDSM_NaverMap={loadSdk:async()=>{throw Error('mock SDK disabled');}};
 w.eval(read('admin/admin.js'));await tick();await tick();
 assert.equal($('dashboard').hidden,false);assert.equal($('mainNav').hidden,false);primaryMenu(group);
}
(async()=>{
 w.eval(read('admin/admin.js'));await tick();
 assert.equal($('adminPasswordRow').hidden,false);
 assert.equal($('adminPassword').required,true);
 assert.equal($('openCenter').disabled,true);
 assert.equal(w.localStorage.getItem('ddsm:center:admin:v1'),null);
 assert.ok(!requests.some(x=>x.endpoint==='connection/centers'));
 assert.match($('centerStatus').textContent,/S10/);
 oldApi=false;$('retryCenter').click();await tick();
 assert.equal($('centerSelect').options.length,2);
 assert.equal($('dashboard').hidden,true);
 assert.equal($('mainNav').hidden,true);
 assert.equal($('centerSelect').disabled,false);
 assert.equal($('adminPasswordRow').hidden,false);
 assert.equal(w.localStorage.getItem('ddsm:center:admin:v1'),null);
 $('adminPassword').value='incorrect';
 $('centerLoginForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await tick();
 assert.match($('centerStatus').textContent,/비밀번호/);
 assert.equal($('dashboard').hidden,true);
 $('adminPassword').value='test-password';
 $('centerLoginForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));await tick();await tick();
 assert.equal($('dashboard').hidden,false);
 assert.equal($('mainNav').hidden,false);primaryMenu('settings');
 assert.equal($('settingsPanel').hidden,false);assert.equal($('uploadMapPanel').hidden,true);assert.equal($('dateToolbar').hidden,true);
 assert.ok(!requests.some(x=>x.endpoint.startsWith('admin/deliveries?')||x.endpoint.startsWith('admin/delivery-status?')||x.endpoint.startsWith('admin/customers?')));
 assert.equal($('centerPanel').hidden,true);
 assert.equal($('adminPassword').value,'');
 assert.equal(JSON.parse(w.sessionStorage.getItem('ddsm:admin:session:v2')).token,token);
 assert.equal(w.localStorage.getItem('ddsm:center:admin:v1'),null);
 assert.ok(requests.some(x=>x.endpoint==='admin/me'));
 $('showDriverCode').click();
 assert.equal($('driverCodeValue').textContent,'--------');
 $('driverCodePhone').value='010-1234-5678';
 $('driverCodePhone').dispatchEvent(new w.Event('input'));
 $('renewDriverCode').click();await tick();
 assert.equal($('driverCodeValue').textContent,'1234 5678');
 $('closeDriverCode').click();
 await switchPage('customers','settings');
 assert.equal($('customersPanel').hidden,false);assert.equal($('settingsPanel').hidden,true);assert.equal($('uploadMapPanel').hidden,true);assert.equal($('dateToolbar').hidden,false);
 const fields=$('recurringBody').querySelectorAll('input');
 assert.equal(fields.length,3);
 fields[0].value='고객A 변경';fields[0].dispatchEvent(new w.Event('input'));
 assert.equal($('recurringContent').hidden,false);
 $('toggleRecurring').click();
 assert.equal($('recurringContent').hidden,true);
 assert.equal($('toggleRecurring').getAttribute('aria-expanded'),'false');
 assert.equal(w.sessionStorage.getItem('ddsm:admin:recurring-collapsed:v1'),'1');
 $('toggleRecurring').click();
 assert.equal($('recurringContent').hidden,false);
 assert.equal($('toggleRecurring').getAttribute('aria-expanded'),'true');
 assert.equal(fields[0].value,'고객A 변경');
 const phoneField=$('recurringBody').querySelector('input[type=tel]'),addressField=$('recurringBody').querySelector('input.recurring-address');
 phoneField.value='01012345678';phoneField.dispatchEvent(new w.Event('input'));
 addressField.value='충주시 금봉로 21';addressField.dispatchEvent(new w.Event('input'));
 const before=requests.filter(x=>x.endpoint.startsWith('admin/deliveries?')).length;
 $('recurringBody').querySelector('button.primary').click();
 await tick();await tick();
 assert.equal(updates,1);
 assert.equal(recurring.recipient_name,'고객A 변경');
 assert.equal(recurring.address,'충주시 금봉로 21');
 assert.equal($('recurringBody').querySelector('input[type=tel]').value,'01012345678');
 assert.equal(requests.filter(x=>x.endpoint.startsWith('admin/deliveries?')).length,before);
 assert.match($('recurringStatus').textContent,/갱신 완료/);
 $('deliveryDate').value='2026-12-23';$('deliveryDate').dispatchEvent(new w.Event('change'));await tick();
 await switchPage('upload','upload');
 assert.equal($('deliveryDate').value,'2026-12-23');assert.equal($('importForm').hidden,false);assert.equal($('uploadMapPanel').hidden,false);assert.equal($('uploadListPanel').hidden,false);assert.equal($('customersPanel').hidden,true);assert.equal($('livePanel').hidden,true);
 assert.equal($('importHistoryPanel').hidden,false);
 assert.match($('importHistoryStatus').textContent,/서버 업데이트/);
 imports=[{id:2,filename:'배달23.XLS',created_at:'2026-12-23 06:00:00',total_rows:1,size_bytes:3,has_original:true},
          {id:1,filename:'이전.XLS',created_at:'2026-12-23 05:00:00',total_rows:1,size_bytes:null,has_original:false}];
 w.URL.createObjectURL=()=> 'blob:original';
 w.URL.revokeObjectURL=()=>{};
 w.HTMLAnchorElement.prototype.click=function(){downloaded.push({url:this.href,name:this.download});};
 $('refreshBtn').click();await tick();await tick();
 assert.equal($('importHistoryTable').hidden,false);
 assert.equal($('importHistoryBody').children.length,2);
 assert.equal($('importHistoryBody').querySelectorAll('button').length,1);
 assert.match($('importHistoryBody').textContent,/원본 미보관/);
 $('importHistoryBody').querySelector('button').click();await tick();
 assert.deepEqual(downloaded,[{url:'blob:original',name:'배달23.XLS'}]);
 assert.ok(requests.some(x=>x.endpoint==='admin/imports/2/download'&&x.auth==='Bearer '+token));
 $('deliveryDate').value='2026-12-24';$('deliveryDate').dispatchEvent(new w.Event('change'));await tick();
 assert.equal($('importHistoryTable').hidden,true);
 assert.equal($('importHistoryBody').children.length,0);
 $('deliveryDate').value='2026-12-23';$('deliveryDate').dispatchEvent(new w.Event('change'));await tick();
 assert.equal($('importHistoryBody').children.length,2);
 w.DDSM_NaverMap={loadSdk:async()=>sdk};
 w.DDSM_Address={resolve:async(_sdk,addresses)=>{lookups++;return addresses[0].includes('금봉로')?{lat:36.99,lng:127.92,verified:true}:{lat:36.98,lng:127.91,verified:false};}};
 deliveries=[1,2,3].map(id=>({id,business_name:'테스트 '+id,waybill:String(id),source_address:'',registry_address:'',destination_id:null,lat:null,lng:null,located:false,name_only:true}));
 $('refreshBtn').click();await tick();await tick();
 $('filterSelect').value='missing';$('filterSelect').dispatchEvent(new w.Event('change'));
 async function saveAddress(id,address){
   const row=$('rawBody').querySelector('tr[data-id="'+id+'"]');
   assert.ok(row);
   row.querySelectorAll('button')[1].click();
   $('newAddress').value=address;
   $('addressForm').dispatchEvent(new w.Event('submit',{bubbles:true,cancelable:true}));
   await tick();await tick();await tick();
   assert.equal($('addressDialog').open,false);
 }
 await saveAddress(1,'충주시 금봉로 21');
 assert.equal(coordinateWrites,1);assert.equal(lookups,1);
 assert.equal($('rawBody').querySelector('tr[data-id="1"]'),null);
 await saveAddress(2,'충주시 금봉로 22');
 assert.equal(coordinateWrites,1);assert.equal(lookups,1);
 assert.equal($('rawBody').querySelector('tr[data-id="2"]'),null);
 await saveAddress(3,'충주시 문화동');
 assert.equal(coordinateWrites,1);assert.equal(lookups,2);
 assert.ok($('rawBody').querySelector('tr[data-id="3"]'));
 assert.match($('importStatus').textContent,/위치 미확인/);
 const statusRow=(i,user,status)=>({user_id:user,driver:'기사 '+user,round:1,stop_id:'s'+i,waybill:'s'+i,recipient:'테스트',status});
 statusRows=[statusRow(1,1,'done'),statusRow(2,1,'pending'),statusRow(3,2,'done')];
 const homeStart=requests.length;
 await switchPage('','home');
 assert.equal($('importHistoryPanel').hidden,true);
 assert.equal($('homePanel').hidden,false);assert.equal($('uploadMapPanel').hidden,true);assert.equal($('importForm').hidden,true);assert.equal($('livePanel').hidden,true);
 assert.equal($('homeTotal').textContent,'3');assert.equal($('homeDone').textContent,'2');assert.equal($('homePending').textContent,'1');assert.equal($('homeRate').textContent,'67%');
 assert.equal($('homeDrivers').children.length,2);assert.equal($('homeProgress').value,67);
 assert.ok(!requests.slice(homeStart).some(x=>x.endpoint.startsWith('admin/deliveries?')||x.endpoint.startsWith('admin/customers?')));
 await switchPage('live','delivery');
 assert.equal($('livePanel').hidden,false);assert.equal($('liveListDetails').open,true);assert.equal($('photoPanel').hidden,true);assert.equal($('deliveryStatusBody').children.length,3);
 await switchPage('businesses','settings');
 assert.equal($('businessPanel').hidden,false);assert.equal($('dateToolbar').hidden,true);assert.equal($('settingsPanel').hidden,true);
 // A separate photo page uses the same admin session, but never calls
 // the raw delivery or geocoding endpoints.
 const gallery=new JSDOM(read('admin/index.html'),{url:'https://llsshh.com/ddsm/admin/?view=photos',runScripts:'outside-only'});
 const g=gallery.window, by=id=>g.document.getElementById(id), seen=[], revoked=[];
 g.sessionStorage.setItem('ddsm:admin:session:v2',JSON.stringify({token,center:'a',expires_at:Date.now()/1000+3600}));
 g.HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
 g.HTMLDialogElement.prototype.close=function(){if(this.hasAttribute('open')){this.removeAttribute('open');this.dispatchEvent(new g.Event('close'));}};
 let serial=0;g.URL.createObjectURL=()=> 'blob:mock-'+(++serial);g.URL.revokeObjectURL=url=>revoked.push(url);
 let firstDate;
 const photoRow=(id,driver,status,has_photo,has_receipt=false,address='테스트로 1')=>({user_id:driver,driver:'0100000000'+driver,round:1,stop_id:id,waybill:id,recipient:'고객 '+id,address,status,has_photo,has_receipt,completed_at:'2026-12-24 05:00:00'});
 g.fetch=async(url,opts)=>{
   const endpoint=new URL(url).pathname.split('/ddsm/api/')[1], q=new URL(url).searchParams;
   seen.push({endpoint,date:q.get('date'),kind:q.get('kind'),stop:q.get('stop_id')});
   if(endpoint==='connection/admin-centers')return result(true,200,{ok:true,centers:[{id:'a',name:'충주센터'}]});
   assert.equal(opts.headers.Authorization,'Bearer '+token);
   if(endpoint==='admin/me')return result(true,200,{ok:true,admin:true});
   if(endpoint==='admin/delivery-status'){
     firstDate??=q.get('date');
     return result(true,200,{ok:true,rows:q.get('date')===firstDate?[photoRow('p1',1,'done',true,true),photoRow('p2',2,'done',true,false,' 테스트로  1 '),photoRow('p3',2,'done',false,true),photoRow('other',2,'done',true,true,'테스트로 2'),photoRow('empty',2,'done',true,false,''),photoRow('pending',1,'pending',true,true),photoRow('missing',1,'done',false)]:[]});
   }
   if(endpoint==='admin/delivery-proof'){
     assert.equal(q.get('date'),firstDate);
     const allowed={p1:['delivery','receipt'],p2:['delivery'],p3:['receipt'],other:['delivery','receipt'],empty:['delivery']};
     assert.ok(allowed[q.get('stop_id')]?.includes(q.get('kind')),'Unexpected proof: '+q);
     return {ok:true,headers:{get:()=> 'image/jpeg'},blob:async()=>new g.Blob(['photo'],{type:'image/jpeg'})};
   }
   throw Error('Unexpected gallery request '+endpoint);
 };
 try{
   g.eval(read('admin/admin.js'));await tick();await tick();
   assert.equal(by('photoPanel').hidden,false);
   assert.equal(by('mainNav').querySelector('[aria-current=page]').dataset.nav,'delivery');
   assert.equal(by('uploadMapPanel').hidden,true);assert.equal(by('importForm').hidden,true);
   assert.equal(by('photoGrid').querySelectorAll('.photo-card img').length,5);
   assert.equal(by('photoGrid').querySelectorAll('.receipt-indicator').length,3);
   assert.deepEqual(Array.from(by('photoGrid').querySelectorAll('.photo-address'), el=>el.textContent),['테스트로 1','테스트로 1','테스트로 1','테스트로 2','주소 미확인']);
   assert.equal(by('photoDriver').options.length,3);
   const statusRequests=seen.filter(r=>r.endpoint==='admin/delivery-status').length;
   async function searchPhotos(query){by('photoSearch').value=query;by('photoSearch').dispatchEvent(new g.Event('input'));await new Promise(r=>setTimeout(r,230));}
   await searchPhotos('테스트로1');
   assert.equal(by('photoGrid').querySelectorAll('.photo-card').length,3);
   assert.match(by('photoStatus').textContent,/검색 결과 3건/);
   await searchPhotos('고객 P2');
   assert.equal(by('photoGrid').querySelectorAll('.photo-card').length,1);
   assert.match(by('photoGrid').textContent,/고객 p2/);
   await searchPhotos(' 테스트로  2 ');
   assert.equal(by('photoGrid').querySelectorAll('.photo-card').length,1);
   assert.match(by('photoGrid').textContent,/고객 other/);
   await searchPhotos('일치하지 않는 주소');
   assert.equal(by('photoGrid').children.length,0);
   assert.match(by('photoStatus').textContent,/일치하는 사진 없음/);
   await searchPhotos('');
   assert.equal(by('photoGrid').querySelectorAll('.photo-card').length,5);
   assert.equal(seen.filter(r=>r.endpoint==='admin/delivery-status').length,statusRequests);
   by('photoSize').value='300';by('photoSize').dispatchEvent(new g.Event('input'));
   assert.equal(by('photoGrid').style.getPropertyValue('--photo-size'),'300px');
   by('photoDriver').value='1';by('photoDriver').dispatchEvent(new g.Event('change'));await tick();
   assert.equal(by('photoGrid').querySelectorAll('.photo-card').length,1);
   assert.equal(by('photoGrid').querySelector('.photo-address').textContent,'테스트로 1');
   await searchPhotos('고객 p2');
   assert.equal(by('photoGrid').children.length,0);
   await searchPhotos('고객 p1');
   assert.equal(by('photoGrid').querySelectorAll('.photo-card').length,1);
   const beforeOpen=seen.length;
   by('photoGrid').querySelector('button').click();await tick();await tick();
   assert.equal(by('adminProofImage').hidden,false);
   assert.match(by('adminProofAddress').textContent,/테스트로 1.*4장/);
   assert.equal(by('proofStrip').querySelectorAll('img').length,4);
   assert.deepEqual(seen.slice(beforeOpen).filter(r=>r.endpoint==='admin/delivery-proof').map(r=>r.stop+':'+r.kind).sort(),['p1:delivery','p1:receipt','p2:delivery','p3:receipt']);
   const firstUrl=by('adminProofImage').src;
   by('proofStrip').querySelectorAll('button')[1].click();
   assert.equal(by('adminProofImage').alt,'영수증');
   assert.notEqual(by('adminProofImage').src,firstUrl);
   assert.equal(by('adminProofDownload').disabled,false);
   assert.match(by('adminProofInfo').textContent,/영수증.*2 \/ 4장/);
   by('proofStrip').querySelectorAll('button')[0].click();
   assert.equal(by('adminProofImage').src,firstUrl);
   by('proofZoomIn').click();assert.equal(by('proofZoomLevel').textContent,'125%');
   by('proofZoomOut').click();assert.equal(by('proofZoomLevel').textContent,'100%');
   by('deliveryDate').value=firstDate==='2026-12-23'?'2026-12-22':'2026-12-23';by('deliveryDate').dispatchEvent(new g.Event('change'));await tick();
   assert.equal(by('photoGrid').children.length,0);
   assert.equal(by('adminProofDialog').open,false);
   assert.ok(revoked.length>=10);
   assert.equal(by('proofStrip').children.length,0);
   assert.ok(!seen.some(r=>r.endpoint.startsWith('admin/deliveries')));
 }finally{gallery.window.close();}
 console.log('Admin login, recurring edit, address geocode and photo gallery tests passed');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>dom.window.close());
