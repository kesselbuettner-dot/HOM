'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {createWorkflow}=require('../src/post');
const {createDocumentRouting}=require('../src/document-routing');
const {validate}=require('../src/garlic');

// Paperless mit Papierkorb: DELETE verschiebt, restore holt zurück.
function fixture(t,{trash=true,answer,restoreError=()=>null}={}){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE households(id INTEGER PRIMARY KEY,name TEXT,active INTEGER);
    INSERT INTO households VALUES(1,'Nord',1);
    CREATE TABLE auth_users(id INTEGER PRIMARY KEY,display_name TEXT,active INTEGER,role TEXT);
    CREATE TABLE invoices(id INTEGER PRIMARY KEY,provider TEXT,invoice_number TEXT,household_id INTEGER,paperless_document_id INTEGER);`);
  const routing=createDocumentRouting(db);
  routing.save({mail_tag:2,scanner_tag:31,mappings:[],rules:[]});
  const docs=new Map(),bin=new Map(),calls=[];
  const atomic=fn=>{db.exec('BEGIN');try{const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}};
  const missing=()=>Object.assign(new Error('Dokument im Archiv nicht gefunden.'),{status:404});
  const linked=new Set();
  const workflow=createWorkflow({db,documentRouting:routing,atomic,approved:()=>true,hasHomLink:id=>linked.has(id),
    config:{HOM_POST_ENABLED:'1'},
    paperless:{workflowScope:()=>'archive',workflowPage:async()=>({documents:[...docs.values()],next:false}),
      workflowDocument:async id=>{if(!docs.has(id))throw missing();return {...docs.get(id)};},applyInvoiceMetadata:async d=>d,applyDocumentTitle:async d=>d,
      irrelevantTrashEnabled:trash,
      async trashDocument(id){calls.push(['trash',id]);if(!docs.has(id))throw missing();bin.set(id,docs.get(id));docs.delete(id);},
      async restoreDocument(id){calls.push(['restore',id]);if(restoreError())throw Object.assign(new Error(restoreError()),{status:502});if(!bin.has(id))throw Object.assign(new Error('weg'),{status:400});docs.set(id,bin.get(id));bin.delete(id);}},
    garlic:{ready:true,model:'fixture',async analyze(raw){
      return answer?answer(raw):{type:'correspondence',confidence:'high',sender:'Feuerwehrverein Holzhausen',recipient:null,
        invoice_number:null,invoice_date:null,action_required:false,summary:'Vereinsinfo',payment_recipient:null,
        payment_status:'unknown',actions:[],payment:null,relevance:{important:true,category:'everyday',reason:'Verein'}};
    }}});
  async function add(id,content='Feuerwehrverein Holzhausen\nEinladung zur Versammlung am 01.03.2026.'){
    docs.set(id,{id,title:'Scan '+id,modified:'1',created:'2026-01-01',tags:[31],owner:7,correspondent:null,document_type:null,content});
    await workflow.sync(true);
    return workflow.detail(id);
  }
  const ids=category=>workflow.overview(category).items.map(item=>item.id);
  return {workflow,add,db,docs,bin,calls,ids,linked};
}

test('Nicht relevant: Dokument kommt in den Paperless-Papierkorb und „Doch relevant“ holt es zurück',async t=>{
  const {workflow,add,docs,bin,calls,ids}=fixture(t);
  await add(11);
  const result=await workflow.change(11,{action:'irrelevant',reason:'foreign'},'Eric');
  assert.match(result.notice,/Papierkorb verschoben/);
  assert.deepEqual(calls,[['trash',11]]);
  assert.ok(bin.has(11)&&!docs.has(11));
  await workflow.sync(true);
  assert.deepEqual(ids('irrelevant'),[11],'bleibt nach dem Abgleich unter „Nicht relevant“ sichtbar');
  const detail=await workflow.detail(11);
  assert.equal(detail.trashed,true);
  assert.equal(detail.irrelevant.trash,'trashed');
  await assert.rejects(workflow.change(11,{action:'retry'},'Eric'),{status:409});
  const back=await workflow.change(11,{action:'relevant'},'Eric');
  assert.match(back.notice,/zurückgeholt/);
  assert.deepEqual(calls.at(-1),['restore',11]);
  assert.ok(docs.has(11));
  assert.equal((await workflow.detail(11)).irrelevant,null);
  assert.deepEqual(ids('irrelevant'),[]);
});

test('Bezahlte oder mit HOM verknüpfte Dokumente bleiben in Paperless',async t=>{
  const {workflow,add,db,calls,linked}=fixture(t);
  await add(21);await add(22);
  db.prepare("UPDATE post_documents SET paid_at='2026-02-01' WHERE id=21").run();
  linked.add(22);
  await workflow.change(21,{action:'irrelevant',reason:'info'},'Eric');
  const second=await workflow.change(22,{action:'irrelevant',reason:'info'},'Eric');
  assert.match(second.notice,/Bleibt in Paperless: Mit einer HOM-Ausgabe/);
  assert.deepEqual(calls,[]);
  assert.equal((await workflow.detail(21)).irrelevant.trash,'kept');
});

test('Ohne Papierkorb-Freigabe bleibt alles wie bisher',async t=>{
  const {workflow,add,calls}=fixture(t,{trash:false});
  await add(31);
  const result=await workflow.change(31,{action:'irrelevant',reason:'info'},'Eric');
  assert.doesNotMatch(result.notice,/Papierkorb/);
  assert.deepEqual(calls,[]);
});

test('KI stuft einen Grundriss als unwichtig ein: nicht relevant und Papierkorb',async t=>{
  const plan={type:'information',confidence:'high',sender:null,recipient:null,invoice_number:null,invoice_date:null,
    action_required:false,summary:'Grundriss Erdgeschoss',payment_recipient:null,payment_status:'unknown',actions:[],payment:null,
    relevance:{important:false,category:'plan',reason:'Nur ein Grundriss ohne Anschreiben'}};
  const {workflow,add,calls,ids}=fixture(t,{answer:()=>plan});
  const doc=await add(41,'Grundriss Erdgeschoss M 1:100\nWohnen 24,5 m²\nKüche 9,8 m²');
  assert.equal(doc.irrelevant.reason,'content');
  assert.equal(doc.irrelevant.actor,'KI-Bewertung');
  await workflow.sync(false);
  assert.deepEqual(calls,[['trash',41]]);
  assert.deepEqual(ids('irrelevant'),[41]);
});

test('Wichtige Dokumente bleiben, auch wenn die KI sie für unwichtig hält',async t=>{
  const answer=raw=>({type:raw.id===51?'contract':'information',confidence:raw.id===52?'low':'high',sender:null,recipient:null,
    invoice_number:null,invoice_date:null,action_required:false,summary:'Unterlage',payment_recipient:null,payment_status:'unknown',
    actions:[],payment:null,relevance:{important:false,category:'table',reason:'Tabelle'}});
  const {add,calls}=fixture(t,{answer});
  const contract=await add(51,'Tabelle zum Vertrag\nZeile 1');
  assert.notEqual(contract.review,'failed',contract.issue);
  assert.equal(contract.irrelevant,null,'Vertrag bleibt immer relevant');
  const unsure=await add(52,'Tabelle\nZeile 1');
  assert.notEqual(unsure.review,'failed',unsure.issue);
  assert.equal(unsure.irrelevant,null,'unsichere KI entscheidet nicht');
  assert.deepEqual(calls,[]);
});

test('KI-Bewertung: nur sichere, aufgabenlose Pläne/Tabellen gelten als unwichtig',()=>{
  const base={type:'information',confidence:'high',action_required:false,summary:'Plan',sender:null,recipient:null,
    invoice_number:null,payment_recipient:null,invoice_date:null,actions:[],payment:null};
  const rate=(extra,content='Grundriss')=>validate({...base,...extra},content,'2026-12-18').data.relevance;
  assert.equal(rate({relevance:{important:false,category:'plan',reason:'Grundriss'}}).unimportant,true);
  assert.equal(rate({relevance:{important:true,category:'everyday',reason:'Bank'}}).unimportant,false);
  assert.equal(rate({type:'invoice',relevance:{important:false,category:'table',reason:'x'}}).unimportant,false);
  assert.equal(rate({confidence:'low',relevance:{important:false,category:'plan',reason:'x'}}).unimportant,false);
  assert.equal(rate({relevance:{important:false,category:'everyday',reason:'x'}}).unimportant,false);
  assert.equal(rate({}),null,'ältere Antworten ohne Bewertung bleiben gültig');
});

test('Schreiben und Geschäftsunterlagen sortiert die KI nie selbst aus',()=>{
  const rate=(extra,content='Grundriss')=>validate({type:'information',confidence:'high',action_required:false,summary:'Unterlage',sender:null,
    recipient:null,invoice_number:null,payment_recipient:null,invoice_date:null,actions:[],payment:null,
    relevance:{important:false,category:'plan',reason:'Plan'},...extra},content,'2026-12-19').data.relevance.unimportant;
  assert.equal(rate({}),true);
  assert.equal(rate({type:'correspondence'}),false);
  assert.equal(rate({type:'other'}),false);
  assert.equal(rate({type:'other',relevance:{important:false,category:'empty',reason:'Leer'}},''),true);
  for(const text of ['Lieferschein AU448965','ANGEBOT Nr. 160205','Auftragsbestätigung 538','Protokoll Baubesprechung','Kreditunterlage'])
    assert.equal(rate({},text),false,text);
  assert.equal(rate({summary:'Lieferschein für ein Set'}),false);
});

test('„Doch relevant“ gilt dauerhaft, auch nach einer neuen KI-Prüfung',async t=>{
  const plan={type:'information',confidence:'high',sender:null,recipient:null,invoice_number:null,invoice_date:null,action_required:false,
    summary:'Grundriss',payment_recipient:null,payment_status:'unknown',actions:[],payment:null,relevance:{important:false,category:'plan',reason:'Plan'}};
  const {workflow,add,db,docs,calls}=fixture(t,{answer:()=>plan});
  await add(61,'Grundriss Keller');
  assert.deepEqual(calls,[['trash',61]]);
  await workflow.change(61,{action:'relevant'},'Eric');
  docs.get(61).content='Grundriss Keller, neue Fassung';
  db.prepare("UPDATE post_documents SET review='queued',digest=NULL WHERE id=61").run();
  await workflow.sync(true);
  const doc=await workflow.detail(61);
  assert.equal(doc.analysis.relevance.unimportant,true);
  assert.equal(doc.irrelevant,null);
  assert.deepEqual(calls,[['trash',61],['restore',61]]);
});

test('Scheitert das Zurückholen, nennt HOM den Grund und verschiebt nichts mehr',async t=>{
  let refuse=true;
  const {workflow,add,calls}=fixture(t,{restoreError:()=>refuse&&'Paperless verweigert dem HOM-Dienstkonto den Schreibzugriff (HTTP 403).'});
  await add(71);await add(72);
  await workflow.change(71,{action:'irrelevant',reason:'info'},'Eric');
  await assert.rejects(workflow.change(71,{action:'relevant'},'Eric'),{status:409,message:/HTTP 403/});
  const second=await workflow.change(72,{action:'irrelevant',reason:'info'},'Eric');
  assert.match(second.notice,/Bleibt vorerst in Paperless/);
  await workflow.sync(true);
  assert.equal(calls.filter(call=>call[0]==='trash').length,1);
  refuse=false;
  await workflow.change(71,{action:'relevant'},'Eric');
  await workflow.sync(true);
  assert.equal(calls.filter(call=>call[0]==='trash').length,2,'nach erfolgreichem Zurückholen geht es weiter');
});
