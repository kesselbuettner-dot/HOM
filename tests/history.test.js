'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {splitCents}=require('../src/money');
const {consumption,continuousReadings,readingAt,householdAverage,allocInvoice,yearReport}=require('../src/calc');

const year={period_start:'2026-01-01',period_end:'2026-12-31'};

test('Zählerwechsel: Verbrauch läuft über den Tausch hinweg weiter',()=>{
 const rows=[{date:'2026-01-01',value_milli:10000},
  {date:'2026-07-01',value_milli:0,old_final_milli:15000},
  {date:'2026-12-31',value_milli:3000}];
 assert.equal(consumption(rows,'2026-01-01','2026-12-31'),8000);
 assert.equal(consumption(rows,'2026-07-01','2026-12-31'),3000);
 assert.equal(consumption(rows,'2026-01-01','2026-07-01'),5000);
 // Interpolation innerhalb der durchgehenden Reihe
 assert.equal(readingAt(continuousReadings(rows),'2026-07-01'),15000);
});

test('Überlauf: Zähler beginnt wieder bei 0, mehrere Wechsel summieren sich',()=>{
 const rows=[{date:'2026-01-01',value_milli:99000000},
  {date:'2026-04-01',value_milli:0,old_final_milli:99999999},
  {date:'2026-08-01',value_milli:500,old_final_milli:2000000},
  {date:'2026-12-31',value_milli:1500}];
 assert.equal(consumption(rows,'2026-01-01','2026-12-31'),999999+2000000+1000);
});

test('Rückläufiger Stand ohne Wechselmarkierung bleibt ein Fehler mit Hinweis',()=>{
 const hh=[{id:1,name:'EG',area_m2:50,occupants:2,active:1}];
 const meters=[{id:2,name:'EG',kind:'strom',role:'sub',household_id:1,active:1,multiplier:1}];
 const readings=[{meter_id:2,date:'2026-01-01',value_milli:9000},{meter_id:2,date:'2026-12-31',value_milli:100}];
 assert.throws(()=>allocInvoice({id:1,amount_cents:1000,kind:'strom',...year,distribution:'meter'},hh,meters,readings),/Zählerwechsel/);
 readings[1]={meter_id:2,date:'2026-12-31',value_milli:100,old_final_milli:12000};
 assert.equal(allocInvoice({id:1,amount_cents:1000,kind:'strom',...year,distribution:'meter'},hh,meters,readings).shares[1],1000);
});

const households=[{id:1,name:'EG',area_m2:50,occupants:2,active:1},{id:2,name:'OG',area_m2:100,occupants:4,active:1}];
// OG: leer bis 30.6., ab 1.7. vier Personen
const changes=[{household_id:2,valid_from:'1900-01-01',area_m2:100,occupants:0},{household_id:2,valid_from:'2026-07-01',area_m2:100,occupants:4}];

test('Einzug zur Jahresmitte: Personen werden tagesgenau anteilig gezählt',()=>{
 const og={...households[1],changes};
 assert.equal(householdAverage(og,'occupants','2026-01-01','2026-12-31'),4*184/365);
 assert.equal(householdAverage(og,'occupants','2026-01-01','2026-06-30'),0);
 assert.equal(householdAverage(og,'occupants','2026-08-01','2026-08-31'),4);
 const r=yearReport(2026,{households,meters:[],readings:[],payments:[],household_changes:changes,
  invoices:[{id:1,provider:'Kommune',kind:'abwasser',...year,amount_cents:36500,distribution:'persons',household_id:null}]});
 assert.deepEqual(r.invoices[0].shares,splitCents(36500,[[1,2],[2,4*184/365]]));
 assert.match(r.invoices[0].notes.join(' '),/Personenzahl tagesgenau/);
 // Stammdaten im Bericht bleiben die heutigen Werte
 assert.equal(r.households.find(h=>h.id===2).occupants,4);
});

test('Rechnung ganz nach dem Einzug: volle neue Werte, kein Hinweis',()=>{
 const r=yearReport(2026,{households,meters:[],readings:[],payments:[],household_changes:changes,
  invoices:[{id:1,provider:'Kommune',kind:'abwasser',period_start:'2026-08-01',period_end:'2026-08-31',amount_cents:600,distribution:'persons',household_id:null}]});
 assert.deepEqual(r.invoices[0].shares,{'1':200,'2':400});
 assert.equal(r.invoices[0].notes.length,0);
});

test('Ohne Verlauf bleibt die Verteilung wie bisher',()=>{
 const r=yearReport(2026,{households,meters:[],readings:[],payments:[],
  invoices:[{id:1,provider:'A',kind:'strom',...year,amount_cents:1500,distribution:'area',household_id:null}]});
 assert.deepEqual(r.invoices[0].shares,{'1':500,'2':1000});
});

test('Gemeinschaftsverbrauch nutzt den zeitanteiligen Schlüssel',()=>{
 const meters=[{id:1,name:'Haupt',kind:'wasser',unit:'m³',role:'main',active:1,multiplier:1},
  {id:2,name:'EG',kind:'wasser',role:'sub',household_id:1,active:1,multiplier:1},
  {id:3,name:'OG',kind:'wasser',role:'sub',household_id:2,active:1,multiplier:1}];
 const readings=[[1,0,10000],[2,0,2000],[3,0,2000]].flatMap(([m,a,b])=>[{meter_id:m,date:'2026-01-01',value_milli:a},{meter_id:m,date:'2026-12-31',value_milli:b}]);
 const hh=[households[0],{...households[1],changes}];
 const result=allocInvoice({id:1,amount_cents:10000,kind:'wasser',...year,distribution:'meter',common_key:'persons'},hh,meters,readings);
 const og=4*184/365,residual=6000;
 assert.deepEqual(result.shares,splitCents(10000,[[1,2000+residual*2/(2+og)],[2,2000+residual*og/(2+og)]]));
 assert.match(result.notes.join(' '),/Personenzahl tagesgenau/);
});

test('HTTP: Wechsel-Ablesung und Haushaltsverlauf speichern, sichern und löschen',async()=>{
 process.env.HAUSKOSTEN_DATA=fs.mkdtempSync(path.join(os.tmpdir(),'hauskosten-history-'));
 const {server}=require('../server');
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const base=`http://127.0.0.1:${server.address().port}`;
 const request=async(url,method='GET',body)=>{const res=await fetch(base+url,{method,headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined});return {res,data:await res.json()};};
 try{
  let x=await request('/api/households','POST',{name:'EG',area_m2:50,occupants:2,active:'1'});const eg=x.data.id;
  x=await request('/api/households','POST',{name:'OG',area_m2:100,occupants:0,active:'1'});const og=x.data.id;
  x=await request('/api/meters','POST',{code:'Z1',name:'Strom EG',kind:'strom',unit:'kWh',role:'sub',household_id:eg});const meter=x.data.id;
  x=await request('/api/readings','POST',{meter_id:meter,date:'2026-06-01',value:'0',swap:'1'});
  assert.equal(x.res.status,400,'Endstand ist bei einem Wechsel Pflicht');
  x=await request('/api/readings','POST',{meter_id:meter,date:'2026-06-01',value:'0,5'.replace(',','.'),swap:'1',old_final:'1234.5'});
  assert.equal(x.res.status,201);
  let state=(await request('/api/state')).data;
  assert.equal(state.readings[0].old_final_milli,1234500);
  assert.equal(state.readings[0].value_milli,500);

  x=await request('/api/household-changes','POST',{household_id:og,valid_from:'2026-07-01',area_m2:'100',occupants:'4',note:'Einzug'});
  assert.equal(x.res.status,201);
  state=(await request('/api/state')).data;
  const ogChanges=state.household_changes.filter(c=>c.household_id===og).sort((a,b)=>a.valid_from.localeCompare(b.valid_from));
  assert.deepEqual(ogChanges.map(c=>[c.valid_from,c.occupants]),[['1900-01-01',0],['2026-07-01',4]]);
  assert.equal(state.households.find(h=>h.id===og).occupants,new Date().toISOString().slice(0,10)>='2026-07-01'?4:0);

  x=await request('/api/invoices','POST',{provider:'Kommune',kind:'abwasser',period_start:'2026-01-01',period_end:'2026-12-31',amount_eur:'365.00',distribution:'persons',common_key:'area'});
  assert.equal(x.res.status,201);
  const report=(await request('/api/report?year=2026')).data;
  assert.deepEqual(report.invoices[0].shares,splitCents(36500,[[eg,2],[og,4*184/365]]));

  const backup=(await request('/api/backup')).data;
  assert.equal(backup.tables.household_changes.length,2);
  assert.equal((await request('/api/restore','POST',{...backup,confirm:'RESTORE'})).res.status,200);
  assert.equal((await request('/api/state')).data.household_changes.length,2);

  const baseline=ogChanges[0],moveIn=(await request('/api/state')).data.household_changes.find(c=>c.valid_from==='2026-07-01');
  assert.equal((await request('/api/household-changes/'+baseline.id,'DELETE')).res.status,400);
  assert.equal((await request('/api/household-changes/'+moveIn.id,'DELETE')).res.status,200);
  state=(await request('/api/state')).data;
  assert.equal(state.household_changes.length,0,'ohne Änderungen fällt auch der Ausgangsstand weg');
  assert.equal(state.households.find(h=>h.id===og).occupants,0);
 }finally{await new Promise(resolve=>server.close(resolve));}
});
