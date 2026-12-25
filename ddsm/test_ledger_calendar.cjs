const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {JSDOM,VirtualConsole} = require('jsdom');
const read = p => fs.readFileSync(path.join(__dirname,p),'utf8');
const dom = new JSDOM(read('index.html'),{url:'https://llsshh.com/ddsm/',runScripts:'outside-only',pretendToBeVisual:true,virtualConsole:new VirtualConsole()});
const w=dom.window,d=w.document,$=id=>d.getElementById(id);
const tick=()=>new Promise(resolve=>setTimeout(resolve,30));
const companies=[
  {id:1,name:'최근 업체',balance:4000,opening:0,charges:4000,received:0,recent_count:2,last_record_date:'2026-12-10'},
  {id:2,name:'이전 업체',balance:5000,opening:5000,charges:0,received:0,recent_count:0,last_record_date:'2026-08-10'},
  {id:3,name:'미기록 업체',balance:0,opening:0,charges:0,received:0,recent_count:0,last_record_date:null}
];
const frequent_companies=[
  {name:'새 자동 업체',company_id:null,address:'공단로 10',aliases:['새 업체'],visit_count:7,last_visit_date:'2026-12-10'},
  {name:'최근 업체',company_id:1,address:'공단로 20',aliases:[],visit_count:4,last_visit_date:'2026-12-03'}
];
let updatedServer=true;
w.localStorage.setItem('ddsm:center:driver:v1','d_demo_'+'a'.repeat(43));
w.sessionStorage.setItem('ddsm:session:page:v1','ledger');
w.scrollTo=()=>{};
w.HTMLDialogElement.prototype.showModal=function(){this.setAttribute('open','');};
w.HTMLDialogElement.prototype.close=function(){if(this.open){this.removeAttribute('open');this.dispatchEvent(new w.Event('close'));}};
w.DDSM_NaverMap={close:()=>{}};
w.DDSM_DeliveryMap={pause:()=>{},clearDraft:()=>{}};
w.HTMLMediaElement.prototype.pause=()=>{};
w.BarcodeDetector=class {async detect(){return [];}};
w.fetch=async url=>{
  if(url.includes('work-day'))return {ok:true,status:200,json:async()=>({ok:true,revision:1,day:{selected:1,rounds:[{no:1,stops:[]}]}})};
  if(url.includes('/ledger?')){
    const params=new URL(url).searchParams,month=params.get('date').slice(0,7),cid=params.get('company');
    const record_dates=month==='2026-12'?[{date:'2026-12-10',count:2},{date:'2026-12-03',count:1}]:month==='2026-11'?[{date:'2026-11-17',count:1}]:[];
    const entries=cid==='1'&&month==='2026-12'?[{id:'a',entry_date:'2026-12-10',kind:'charge',amount:2000},{id:'b',entry_date:'2026-12-03',kind:'charge',amount:2000}]:[];
    return {ok:true,status:200,json:async()=>({ok:true,companies,entries,stops:[],...(updatedServer?{record_dates,recent_cutoff:'2026-09-16',frequent_companies}:{})})};
  }
  throw Error('Unexpected fetch: '+url);
};
w.eval(read('waybill.js'));w.eval(read('center-link.js'));w.eval(read('app.js'));
(async()=>{
  await tick();await tick();
  assert.equal(d.body.dataset.page,'ledger');
  $('ledgerDate').value='2026-12-16';$('ledgerDate').dispatchEvent(new w.Event('change'));await tick();
  const cards=()=>d.querySelectorAll('.ledger-company-card');
  assert.equal(cards().length,1);
  assert.match($('ledgerSummary').textContent,/9,000/);
  const frequent=d.querySelector('[data-ledger-filter="frequent"]');
  assert.equal(frequent.textContent,'자주 가는 업체');
  frequent.click();
  assert.equal(cards().length,2);
  assert.match(cards()[0].textContent,/새 자동 업체.*착불 방문 7회/);
  assert.equal($('ledgerCompanySort').textContent,'착불 방문 많은 순');
  assert.ok($('ledgerOlderToggle').hidden);
  $('ledgerSearch').value='새 업체';$('ledgerSearch').dispatchEvent(new w.Event('input'));
  assert.equal(cards().length,1);
  $('ledgerSearch').value='';$('ledgerSearch').dispatchEvent(new w.Event('input'));
  cards()[1].click();await tick();
  assert.equal($('ledgerDetailView').hidden,false);
  assert.equal($('ledgerTitle').textContent,'최근 업체');
  $('ledgerBack').click();await tick();
  assert.equal(cards().length,2);
  d.querySelector('[data-ledger-filter="unpaid"]').click();
  assert.equal(cards().length,1);
  d.querySelector('[data-ledger-filter="all"]').click();
  assert.equal(cards().length,1);
  $('ledgerOlderToggle').click();assert.equal(cards().length,3);
  $('ledgerOlderToggle').click();assert.equal(cards().length,1);
  $('ledgerCalendarOpen').click();
  assert.ok($('ledgerCalendar').open);
  assert.equal(d.querySelectorAll('.has-record').length,2);
  assert.equal(d.querySelector('[aria-label="2026-12-10 · 거래 2건"] small').textContent,'2');
  $('ledgerCalendarPrev').click();await tick();
  assert.ok(d.querySelector('[aria-label="2026-11-17 · 거래 1건"]'));
  $('ledgerCalendarNext').click();
  d.querySelector('[aria-label="2026-12-03 · 거래 1건"]').click();
  $('ledgerCalendarConfirm').click();await tick();
  assert.equal($('ledgerDate').value,'2026-12-03');
  cards()[0].click();await tick();
  assert.equal($('ledgerDetailView').hidden,false);
  assert.match(d.querySelector('.ledger-day[open] .ledger-day-info strong').textContent,/12월 03일/);
  $('ledgerCalendarOpen').click();
  d.querySelector('[aria-label="2026-12-10 · 거래 2건"]').click();
  $('ledgerCalendarConfirm').click();await tick();
  assert.match(d.querySelector('.ledger-day[open] .ledger-day-info strong').textContent,/12월 10일/);
  updatedServer=false;
  $('ledgerBack').click();await tick();
  assert.equal(cards().length,3);
  assert.match($('ledgerStatus').textContent,/서버 업데이트/);
  frequent.click();
  assert.equal(cards().length,0);
  assert.match($('ledgerCompanyList').textContent,/서버 업데이트/);
  d.querySelector('[data-ledger-filter="all"]').click();
  $('ledgerCalendarOpen').click();
  assert.match($('ledgerCalendarStatus').textContent,/서버 업데이트/);
  $('ledgerCalendarClose').click();
  console.log('DDSM ledger calendar test OK');
  dom.window.close();
})().catch(e=>{console.error(e);dom.window.close();process.exitCode=1;});
