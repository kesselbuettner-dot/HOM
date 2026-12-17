'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {createWorkflow}=require('../src/post');
const {createDocumentRouting}=require('../src/document-routing');

function fixture(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE households(id INTEGER PRIMARY KEY,name TEXT,active INTEGER);
    INSERT INTO households VALUES(1,'Nord',1);
    CREATE TABLE auth_users(id INTEGER PRIMARY KEY,display_name TEXT,active INTEGER,role TEXT);
    CREATE TABLE invoices(id INTEGER PRIMARY KEY,provider TEXT,invoice_number TEXT,household_id INTEGER,paperless_document_id INTEGER);`);
  const routing=createDocumentRouting(db);
  const house={kind:'house'},north={kind:'household',id:1};
  const settings={mail_tag:2,scanner_tag:31,mappings:[{owner:7,target:north}],rules:[]};
  routing.save(settings);
  const docs=new Map();
  const status='Der Betrag wird per Lastschrift eingezogen.';
  const atomic=fn=>{db.exec('BEGIN');try{const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}};
  const workflow=createWorkflow({db,documentRouting:routing,atomic,approved:()=>true,
    config:{HOM_POST_ENABLED:'1'},
    paperless:{workflowScope:()=>'archive',workflowPage:async()=>({documents:[...docs.values()],next:false}),
      workflowDocument:async id=>({...docs.get(id)}),applyInvoiceMetadata:async d=>d},
    garlic:{ready:true,model:'fixture',async analyze(raw){
      return {type:'invoice',confidence:'high',sender:'Muster GmbH',recipient:null,
        invoice_number:raw.content.match(/R-\d+/)[0],invoice_date:'2026-01-01',invoice_date_evidence:'Rechnung vom 01.01.2026.',
        action_required:false,summary:'Lastschrift',payment_recipient:null,payment_status:'direct_debit',
        payment_status_evidence:status,no_action_evidence:status,actions:[],payment:null};
    }}});
  async function add(id,number=id,fields={}){
    docs.set(id,{id,title:'Scan '+id,modified:'1',created:'2026-01-01',tags:[31],owner:7,correspondent:null,document_type:null,
      content:'Muster GmbH\nRechnung vom 01.01.2026.\nR-'+number+'\nVertragsnummer: ABC-12345\n'+status,...fields});
    await workflow.sync(true);
    return workflow.detail(id);
  }
  async function confirm(id,target=house){
    const {routing:r}=await workflow.detail(id);
    return workflow.assignDocument(id,{revision:r.revision,analysis_revision:r.analysis_revision,target},'Eric');
  }
  return {workflow,add,confirm,db,routing,docs,north,settings};
}

test('Drei verschiedene Bestätigungen, keine Selbstverstärkung, Korrektur stoppt Automatik',async t=>{
  const {workflow,add,confirm,db,north,routing,settings}=fixture(t);
  const first=await add(101);
  assert.equal(first.review,'passed',first.issue);
  await confirm(101);await confirm(101);
  await add(102,101);await confirm(102);
  await add(103);await confirm(103);
  assert.equal(workflow.learningOverview().items[0].count,2);
  assert.equal((await add(104)).routing.assignment,null);
  await confirm(104);
  const next=await add(105);
  assert.equal(next.routing.assignment.actor,'HOM-Lernmuster');
  assert.equal(next.routing.assignment.target.kind,'house');
  assert.equal(workflow.learningOverview().items[0].count,3);
  assert.equal(db.prepare('SELECT count(*) n FROM invoices').get().n,0);
  assert.equal((await add(106,106,{tags:[2]})).routing.assignment.target.name,'Nord');
  assert.equal((await add(107,107,{tags:[2,31]})).routing.assignment,null);
  assert.equal((await add(120,101)).routing.assignment,null);
  assert.equal((await add(121,121,{content:'Muster GmbH\nRechnung vom 01.01.2026.\nR-121\nVertragsnummer: ABC-12345\nVertragsnummer: DEF-54321\nDer Betrag wird per Lastschrift eingezogen.'})).routing.assignment,null);
  await assert.rejects(workflow.assignDocument(101,{target:north,revision:'1',analysis_revision:'stale'},'Eric'),{status:409});
  routing.save({...settings,rules:[{sender:'Muster GmbH',reference:'ABC-12345',target:north}]});
  assert.equal((await add(108)).routing.assignment.target.name,'Nord');
  db.exec('UPDATE households SET active=0');
  assert.equal((await add(122)).routing.assignment,null);
  db.exec('UPDATE households SET active=1');
  routing.save(settings);
  await confirm(105,north);
  assert.equal(workflow.learningOverview().items[0].conflict,true);
  assert.equal((await add(109)).routing.assignment,null);
  await confirm(105);
  assert.equal((await add(110)).routing.assignment.target.kind,'house');
});

test('Lernen lässt sich pausieren und vergessen, geänderte und entfallene Belege zählen nicht',async t=>{
  const {workflow,add,confirm,db}=fixture(t);
  for(const id of [101,102,103]){await add(id);await confirm(id);}
  workflow.changeLearning({enabled:false});
  assert.equal((await add(104)).routing.assignment,null);
  await confirm(104);
  const state=workflow.changeLearning({enabled:true});
  assert.equal(state.items[0].count,3);
  db.exec("UPDATE post_documents SET visible=0 WHERE id=101; UPDATE post_documents SET digest='changed' WHERE id=102");
  assert.equal(workflow.learningOverview().items[0].count,1);
  assert.equal(workflow.changeLearning({forget:state.items[0].id}).items.length,0);
  assert.equal((await workflow.detail(103)).routing.assignment.target.kind,'house');
  assert.equal((await add(105)).routing.assignment,null);
});

test('Prüfhilfe aus echten Nutzeraktionen übernimmt weder Zahlwerte noch Aufgaben',async t=>{
  const {workflow,add}=fixture(t);
  for(const id of [101,102,103]){
    await add(id);
    await workflow.change(id,{action:'task',task_type:'monitor',title:'Termin merken',priority:'normal',status:'open'},'Eric');
    await workflow.change(id,{action:'payment',invoice_number:'R-'+id,invoice_date:'2026-01-01',due:'2026-12-01',
      recipient:'Muster GmbH',amount_cents:99991,currency:'EUR'},'Eric');
  }
  const next=await add(104);
  assert.ok(next.hints.some(h=>h.key==='monitor'));
  assert.ok(next.hints.some(h=>h.key==='due'));
  assert.ok(next.hints.every(h=>h.key!=='pay'));
  assert.doesNotMatch(JSON.stringify(next.hints),/99991|2026-12-01/);
  assert.equal(next.payment,null);
  assert.equal(next.tasks.length,0);
  assert.equal((await workflow.detail(101)).hints.length,0);
});

test('Manuelle Historie wird einmal gelernt, ohne Vertragsnummer nur empfohlen',async t=>{
  const {workflow,add,db,routing,north}=fixture(t);
  const fields=id=>({content:'Muster GmbH\nRechnung vom 01.01.2026.\nR-'+id+'\nLieferstelle: Dorfstr. 12\nInternet\nDer Betrag wird per Lastschrift eingezogen.'});
  for(const id of [101,102,103,104]){
    await add(id,id,fields(id));
    routing.assign('archive',id,north,id===104?'HOM-Regel':'Eric');
  }
  assert.deepEqual(await workflow.learnHistory(),{added:3,skipped:0,next:null});
  assert.equal((await workflow.learnHistory()).added,0);
  const doc=await add(105,105,fields(105));
  assert.equal(doc.routing.assignment,null);
  assert.equal(doc.routing.suggestion.suggestion.name,'Nord');
  assert.equal(doc.routing.suggestion.confidence,'Mittel');
  assert.equal(workflow.learningOverview().items[0].advisory,true);
  assert.equal(db.prepare('SELECT count(*) n FROM invoices').get().n,0);
  const other=await add(106,106,{content:fields(106).content.replace('12','15')});
  assert.ok(!other.routing.suggestion?.suggestion);
  workflow.changeLearning({enabled:false});
  await assert.rejects(workflow.learnHistory(),/pausiert/);
});
test('Gezielter Neustart begrenzt sich auf fällige technische Fehler',async t=>{
  const {workflow,db}=fixture(t);
  for(let id=1;id<=24;id++)db.prepare("INSERT INTO post_documents(scope,id,title,modified,review,issue,retry_at) VALUES('archive',?,'Test','1','failed',?,?)")
    .run(id,id===1?'Unklar':'Garlic ist zurzeit nicht erreichbar.',id===2?Date.now()+60000:0);
  assert.equal(workflow.queue().timing.retry,22);
  assert.equal(workflow.retryTechnical('Eric').queued,20);
  assert.equal(db.prepare("SELECT count(*) n FROM post_documents WHERE review='failed'").get().n,4);
  await workflow.sync();
});
