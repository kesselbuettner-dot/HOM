'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {createGarlic,analyzeDocument}=require('../src/garlic');
const {createMailRules,defaults}=require('../src/mail-rules');
const {createWorkflow}=require('../src/post');

const config={HOM_GARLIC_URL:'http://localhost',HOM_GARLIC_API_KEY:'test',HOM_GARLIC_TIMEOUT_MS:'90000'};
const reply=value=>Response.json({choices:[{message:{content:typeof value==='string'?value:JSON.stringify(value)}}]});

test('Ein altes 90-Sekunden-Limit auf dem NAS gilt nicht mehr für Dokumente und Mails',async t=>{
  const limits=[];
  t.mock.method(AbortSignal,'timeout',ms=>{limits.push(ms);return new AbortController().signal;});
  const garlic=createGarlic(config,async()=>reply({}));
  await garlic.analyze({id:1,content:'x'},{});
  await garlic.classifyMail({subject:'x'});
  assert.deepEqual(limits,[290000,180000]);
});

test('Weggelassene Felder zählen als leer, fehlende Pflichtangaben werden nicht erfunden',async()=>{
  const answer={type:'information',confidence:'high',action_required:false,summary:'Hinweis zur Müllabfuhr',
    relevance:{important:true,category:'everyday',reason:'Alltag'}};
  let current='Hier das Ergebnis:\n'+JSON.stringify(answer)+'\nFertig.';
  const garlic=createGarlic(config,async()=>reply(current));
  const result=await analyzeDocument(garlic,{id:1,content:'Die   Müllabfuhr\n\n\nkommt dienstags.'},{},'2026-12-19');
  assert.deepEqual(result.issues,[]);
  assert.deepEqual(result.actions,[]);
  assert.equal(result.data.sender,null);
  current={summary:'ohne Art'};
  await assert.rejects(analyzeDocument(garlic,{id:1,content:'Text'},{},'2026-12-19'),{code:'invalid_response'});
});

test('Der Systemprompt beginnt für jeden Abschnitt gleich und OCR-Leerraum wird nicht mitgeschickt',async()=>{
  const bodies=[];
  const garlic=createGarlic(config,async(_url,options)=>{bodies.push(JSON.parse(options.body));
    return reply({type:'information',confidence:'high',action_required:false,summary:'Teil'});});
  await analyzeDocument(garlic,{id:1,content:'Wort     und\n\n\n\nZeile '.repeat(600)},{},'2026-12-19');
  assert.ok(bodies.length>1);
  const [a,b]=bodies.map(body=>body.messages[0].content);
  assert.equal(a.slice(0,a.lastIndexOf('\n')),b.slice(0,b.lastIndexOf('\n')));
  assert.doesNotMatch(JSON.parse(bodies[0].messages[1].content).content,/ {2}|\n\n/);
});

test('Wartende Mails kommen nach jedem Dokumentabschnitt an die Reihe, auch bei bevorzugten Dokumenten',async()=>{
  const order=[],pending=[];
  const garlic=createGarlic(config,()=>new Promise(resolve=>pending.push(resolve)));
  const track=(name,promise)=>promise.then(()=>order.push(name));
  const all=[track('d1',garlic.analyze({id:1,content:''},{},null,2)),track('d2',garlic.analyze({id:2,content:''},{},null,2)),
    track('d3',garlic.analyze({id:3,content:''},{},null,2)),track('m1',garlic.classifyMail({})),track('m2',garlic.classifyMail({}))];
  for(let i=0;i<5;i++){await new Promise(setImmediate);pending.shift()(reply({}));await new Promise(r=>setTimeout(r,5));}
  await Promise.all(all);
  assert.deepEqual(order,['d1','m1','d2','m2','d3']);
});

function mailbox(count,{account='tempo',length=0}={}){
  const db=new DatabaseSync(':memory:');
  const state={now:Date.parse('2026-12-01T12:00:00Z')},messages=[];
  const add=uid=>messages.push({uid,emailId:'m'+uid,size:100,flags:new Set(),labels:new Set(),internalDate:new Date(state.now-40*86400000),envelope:{subject:'Angebote'}});
  for(let uid=1;uid<=count;uid++)add(uid);
  const client={capabilities:new Set(['MOVE']),async getMailboxLock(){return {release(){}};},
    async search(query){return query.gmraw?[]:messages.map(m=>m.uid);},async fetchAll(ids){return messages.filter(m=>ids.includes(m.uid));},
    async fetchOne(id,query){return {...messages.find(m=>m.uid===id),...(query.source?{source:Buffer.from(String(id))}:{})};}};
  const service=createMailRules({db,account,clock:()=>state.now,protectedCorrespondence:()=>false,
    parse:async source=>({subject:'Mail '+source,text:'Sonderangebot Nummer '+source+' für Gartenmöbel. '+'Wort '.repeat(length),headers:new Map(),attachments:[]})});
  const policy=defaults();policy.enabled=true;service.save(policy);
  return {db,state,add,service,sync:garlic=>service.sync(client,[{specialUse:'\\Trash',path:'Trash'}],garlic)};
}
const timeout=()=>Object.assign(new Error('Timeout'),{code:'garlic_timeout'});

test('Neue Mails kommen vor gescheiterten, und gescheiterte warten immer länger',async()=>{
  const box=mailbox(1);
  const seen=[];
  const garlic={async classifyMail(input){seen.push(input.subject);if(input.subject==='Mail 1')throw timeout();return {kind:'keep'};}};
  await assert.rejects(box.sync(garlic),{code:'garlic_timeout'});
  box.state.now+=11*60000;box.add(2);
  await box.sync(garlic);
  assert.deepEqual(seen,['Mail 1','Mail 2','Mail 1'],'die neue Mail zuerst');
  box.state.now+=11*60000;await box.sync(garlic);
  assert.equal(seen.length,3,'nach dem zweiten Fehlschlag gilt eine Stunde Pause');
  box.state.now+=60*60000;await assert.rejects(box.sync(garlic),{code:'garlic_timeout'});
  box.state.now+=2*60*60000;await box.sync(garlic);
  assert.equal(seen.length,4,'danach ein Tag Pause');
  box.db.close();
});

test('Nach einem gescheiterten Stapel wird einzeln geprüft, lange Mails gehen nur als Auszug an die KI',async()=>{
  const box=mailbox(6,{length:3000});
  let batches=0;const sizes=[];
  await box.sync({async classifyMails(){batches++;throw Object.assign(new Error('JSON'),{code:'invalid_response'});},
    async classifyMail(input){sizes.push(input.evidenceOptions.join('').length);
      assert.deepEqual(Object.keys(input.rules),['advertising','newsletter','social']);return {kind:'keep'};}});
  assert.equal(batches,1);
  assert.equal(sizes.length,6);
  assert.ok(Math.max(...sizes)<2600);
  box.db.close();
});

test('Ein Dokument pausiert nach drei Zeitlimits einen Tag, statt die Warteschlange zu blockieren',async()=>{
  const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT)');
  const doc={id:1,title:'Test',modified:'1',created:'2026-11-28',content:'Ein langer Text.',correspondent:null,document_type:null};
  const workflow=createWorkflow({db,atomic:fn=>fn(),approved:()=>true,config:{HOM_POST_ENABLED:'1'},
    paperless:{workflowScope:()=>'fixture',workflowPage:async()=>({documents:[doc],next:null}),workflowDocument:async()=>({...doc}),applyDocumentTitle:async d=>d},
    garlic:{ready:true,model:'fixture',async analyze(){throw Object.assign(new Error('Garlic hat das Zeitlimit überschritten.'),{code:'garlic_timeout'});}}});
  const row=()=>db.prepare('SELECT review,attempts,retry_at FROM post_documents').get();
  for(let i=1;i<=3;i++){
    db.prepare('UPDATE post_documents SET retry_at=0').run();
    await workflow.sync();
    assert.equal(row().review,i<3?'queued':'failed');
  }
  assert.ok(row().retry_at>Date.now()+23*3600000);
  db.close();
});
