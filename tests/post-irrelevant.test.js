'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {createWorkflow}=require('../src/post');
const {createDocumentRouting}=require('../src/document-routing');

function fixture(t,sender='Feuerwehrverein Holzhausen'){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE households(id INTEGER PRIMARY KEY,name TEXT,active INTEGER);
    INSERT INTO households VALUES(1,'Nord',1);
    CREATE TABLE auth_users(id INTEGER PRIMARY KEY,display_name TEXT,active INTEGER,role TEXT);
    CREATE TABLE invoices(id INTEGER PRIMARY KEY,provider TEXT,invoice_number TEXT,household_id INTEGER,paperless_document_id INTEGER);`);
  const routing=createDocumentRouting(db);
  routing.save({mail_tag:2,scanner_tag:31,mappings:[],rules:[]});
  const docs=new Map();
  const status='Der Beitrag wird per Lastschrift eingezogen.';
  const atomic=fn=>{db.exec('BEGIN');try{const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}};
  let analyzed=0;
  const workflow=createWorkflow({db,documentRouting:routing,atomic,approved:()=>true,
    config:{HOM_POST_ENABLED:'1'},
    paperless:{workflowScope:()=>'archive',workflowPage:async()=>({documents:[...docs.values()],next:false}),
      workflowDocument:async id=>({...docs.get(id)}),applyInvoiceMetadata:async d=>d},
    garlic:{ready:true,model:'fixture',async analyze(raw){
      analyzed++;
      return {type:'invoice',confidence:'high',sender,recipient:null,
        invoice_number:raw.content.match(/R-\d+/)[0],invoice_date:'2026-01-01',invoice_date_evidence:'Beitrag vom 01.01.2026.',
        action_required:false,summary:'Vereinsbeitrag',payment_recipient:null,payment_status:'direct_debit',
        payment_status_evidence:status,no_action_evidence:status,actions:[],payment:null};
    }}});
  async function add(id){
    docs.set(id,{id,title:'Scan '+id,modified:'1',created:'2026-01-01',tags:[31],owner:7,correspondent:null,document_type:null,
      content:sender+'\nBeitrag vom 01.01.2026.\nR-'+id+'\nHerr Dirk Burmeister\n'+status});
    await workflow.sync(true);
    return workflow.detail(id);
  }
  const ids=category=>workflow.overview(category).items.map(item=>item.id);
  return {workflow,add,db,docs,ids,analyzed:()=>analyzed};
}

test('Nicht relevante Dokumente verlassen die Arbeitslisten, schließen Aufgaben und lassen sich zurücknehmen',async t=>{
  const {workflow,add,db,ids}=fixture(t);
  const doc=await add(11);
  assert.equal(doc.review,'passed',doc.issue);
  db.prepare("INSERT INTO post_tasks(scope,document_id,kind,title,description,priority) VALUES('archive',11,'pay','Rechnung bezahlen','30 Euro','high')").run();
  assert.deepEqual(ids('open'),[11]);
  const result=await workflow.change(11,{action:'irrelevant',reason:'foreign'},'Eric');
  assert.match(result.notice,/merkt sich/);
  assert.deepEqual(ids('open'),[]);
  assert.deepEqual(ids('actionable'),[]);
  assert.deepEqual(ids('irrelevant'),[11]);
  assert.deepEqual(ids('all'),[11],'unter Alle bleibt es auffindbar');
  assert.equal(workflow.actionableCount(),0);
  const marked=await workflow.detail(11);
  assert.equal(marked.irrelevant.reason,'foreign');
  assert.equal(marked.irrelevant.actor,'Eric');
  assert.equal(marked.tasks[0].status,'done');
  assert.ok(marked.history.some(entry=>entry.event==='marked_irrelevant'));
  await assert.rejects(workflow.change(11,{action:'irrelevant',reason:'egal'},'Eric'),{status:400});
  await workflow.change(11,{action:'relevant'},'Eric');
  const restored=await workflow.detail(11);
  assert.equal(restored.irrelevant,null);
  assert.equal(restored.tasks[0].status,'open','die geschlossene Aufgabe ist wieder offen');
  assert.deepEqual(ids('open'),[11]);
  assert.deepEqual(ids('irrelevant'),[]);
});

test('Ein wartendes Dokument wird nach der Markierung nicht mehr von der KI geprüft',async t=>{
  const {workflow,add,db,ids,analyzed}=fixture(t);
  await add(21);
  db.prepare("UPDATE post_documents SET review='queued',digest=NULL WHERE id=21").run();
  assert.deepEqual(ids('new'),[21]);
  const before=analyzed();
  const result=await workflow.change(21,{action:'irrelevant',reason:'info'},'Eric');
  assert.match(result.notice,/abgeschlossene KI-Prüfung/);
  await workflow.sync(true);
  assert.equal(analyzed(),before);
  assert.deepEqual(ids('new'),[]);
  assert.equal(workflow.queue().total??0,0);
});

test('Nach drei gleichen Entscheidungen ordnet HOM Absender und Dokumentart selbst ein, ein Widerspruch stoppt das',async t=>{
  const {workflow,add,ids}=fixture(t);
  for(const id of [31,32,33]){
    await add(id);
    await workflow.change(id,{action:'irrelevant',reason:'foreign'},'Eric');
  }
  const learned=await add(34);
  assert.equal(learned.irrelevant?.reason,'foreign');
  assert.equal(learned.irrelevant.learned,true);
  assert.equal(learned.irrelevant.actor,'HOM-Lernmuster');
  assert.deepEqual(ids('irrelevant').sort(),[31,32,33,34]);
  assert.deepEqual(ids('open'),[]);
  const item=workflow.learningOverview().items.find(entry=>entry.category==='irrelevant');
  assert.equal(item.count,3,'die automatische Einordnung verstärkt sich nicht selbst');
  assert.equal(item.result,'Nicht für dieses Haus');
  assert.equal(item.ready,true);
  // Taking one decision back drops below the threshold.
  await workflow.change(33,{action:'relevant'},'Eric');
  const next=await add(35);
  assert.equal(next.irrelevant,null);
  // A contradicting reason is a conflict: nothing is applied automatically.
  await workflow.change(33,{action:'irrelevant',reason:'info'},'Eric');
  await workflow.change(35,{action:'irrelevant',reason:'foreign'},'Eric');
  const conflicted=await add(36);
  assert.equal(conflicted.irrelevant,null);
  assert.equal(workflow.learningOverview().items.find(entry=>entry.category==='irrelevant').conflict,true);
});
