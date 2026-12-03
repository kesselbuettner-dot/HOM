'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {mkdtempSync,rmSync,copyFileSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {createWorkflow}=require('../src/post');
const {createCorrespondence}=require('../src/post-correspondence');

const clause='Sie können Ihren Vertrag zum nächstmöglichen Termin kündigen.';
const doc=(id,fields={})=>({id,title:'Vertrag '+id,modified:'original',created:'2022-10-12',
  correspondent:4,document_type:3,has_file:true,
  content:'Beispiel GmbH\nE-Mail: service@example.test\n'+clause,...fields});
const proposal={kind:'cancel',description:'Vertrag kündigen.',priority:'normal',evidence:clause,due:null};

function fixture(db,docs,config={},adapter={}) {
  db.exec('PRAGMA foreign_keys=ON');
  const atomic=fn=>{
    db.exec('BEGIN IMMEDIATE');
    try {const result=fn();db.exec('COMMIT');return result;}
    catch (error) {db.exec('ROLLBACK');throw error;}
  };
  const writes=[],drafts=[],analyses=[];
  let approved=true;
  const paperless={
    workflowScope:()=> 'fixture',
    workflowPage:async()=>({documents:[...docs.values()].filter(item=>!item.revoked),next:false}),
    workflowDocument:async id=>{
      const item=docs.get(id);
      if (!item||item.revoked) throw Object.assign(new Error('Zugriff entzogen.'),{status:403});
      return {...item};
    },
    applyInvoiceMetadata:async value=>value,
    applyDocumentTitle:async(value,data,type,mayWrite)=>{
      assert.equal(mayWrite(),true);
      writes.push(value.id);
      Object.assign(docs.get(value.id),{title:'Titel bestätigt',modified:'metadata'});
      return {...docs.get(value.id)};
    },
    ...adapter.paperless
  };
  const garlic={
    ready:true,model:'fixture',
    async analyze(document){
      analyses.push(document.id);
      return {type:'contract',confidence:'high',action_required:document.content.includes(clause),sender:'Beispiel GmbH',
        recipient:null,invoice_number:null,invoice_date:null,payment_recipient:null,summary:'Vertragsinformation.',
        actions:document.content.includes(clause)?[proposal]:[],payment:null};
    },
    async draftTask(input) {
      drafts.push(input);
      return {subject:'Kündigung meines Vertrags',text:'Guten Tag, bitte bestätigen Sie meine Kündigung zum nächstmöglichen Termin.'};
    },
    ...adapter.garlic
  };
  const workflow=createWorkflow({db,atomic,paperless,garlic,correspondence:adapter.correspondence,approved:()=>approved,
    config:{HOM_POST_ENABLED:'1',HOM_POST_HUMAN_REVIEW:'1',...config}});
  return {workflow,atomic,analyses,writes,drafts,revoke:()=>{approved=false;}};
}
async function request(workflow,id,choice,task_types=[],write_metadata=false) {
  const {review_control}=await workflow.detail(id);
  return {action:'decision',request_id:randomUUID(),review_revision:review_control.revision,choice,task_types,write_metadata};
}

test('Additive Migration einer Datenkopie erhält Altentscheidungen, offene Aufgaben und bestätigte Zahlungen',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'hom-review-migration-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const original=join(dir,'alt.sqlite'),copy=join(dir,'kopie.sqlite');
  const previous=new DatabaseSync(original);
  previous.exec(`
    CREATE TABLE post_documents (scope TEXT NOT NULL,id INTEGER NOT NULL,title TEXT NOT NULL,modified TEXT NOT NULL,
      visible INTEGER NOT NULL DEFAULT 1,review TEXT NOT NULL DEFAULT 'queued',archive TEXT NOT NULL DEFAULT 'present',
      analysis TEXT,payment TEXT,paid_at TEXT,digest TEXT,attempts INTEGER NOT NULL DEFAULT 0,retry_at INTEGER NOT NULL DEFAULT 0,
      lease TEXT,lease_until INTEGER,issue TEXT,updated TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,paperless_type INTEGER,PRIMARY KEY(scope,id));
    CREATE TABLE post_tasks (id INTEGER PRIMARY KEY,scope TEXT NOT NULL,document_id INTEGER NOT NULL,kind TEXT NOT NULL,title TEXT NOT NULL,
      description TEXT NOT NULL,priority TEXT NOT NULL,due TEXT,status TEXT NOT NULL DEFAULT 'open',custom INTEGER NOT NULL DEFAULT 0,
      details TEXT,UNIQUE(scope,document_id,kind));
    INSERT INTO post_documents(scope,id,title,modified,review,payment,paid_at) VALUES('fixture',1,'Alt','original','passed','{"amount_cents":1200}','2025-01-01');
    INSERT INTO post_tasks(scope,document_id,kind,title,description,priority,status,custom) VALUES
      ('fixture',1,'pay','Bezahlt','Alt','normal','done',1),('fixture',1,'review','Prüfen','Alt','high','open',1);
  `);
  previous.close();
  copyFileSync(original,copy);
  const db=new DatabaseSync(copy);
  t.after(()=>db.close());
  const docs=new Map([[1,doc(1)],[2,doc(2)]]);
  const {workflow}=fixture(db,docs);
  await workflow.sync();
  assert.deepEqual(workflow.reviewBatch().ids,[2]);
  const old=await workflow.detail(1);
  assert.equal(old.review_control.decision,null);
  assert.equal(old.paid_at,'2025-01-01');
  assert.deepEqual(old.tasks.map(task=>task.status),['open','done']);
  await workflow.change(1,await request(workflow,1,'none'),'eric');
  assert.deepEqual((await workflow.detail(1)).tasks.map(task=>task.status),['open','done']);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
});

test('Prüfstapel speichert Entscheidungen atomar, prüft Original und lässt explizite Rückschreibung erneut prüfen',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const docs=new Map([[1,doc(1)],[2,doc(2)],[3,doc(3)]]);
  const {workflow,writes}=fixture(db,docs);
  await workflow.sync();
  assert.equal(workflow.reviewBatch().ids.length,3);
  assert.deepEqual(writes,[]);
  const invalid=await request(workflow,1,'tasks',['cancel','submit']);
  await assert.rejects(workflow.change(1,invalid,'eric'),{status:409});
  assert.equal((await workflow.detail(1)).tasks.length,0);
  assert.equal((await workflow.detail(1)).review_control.decision,null);

  const archive=await request(workflow,1,'archive',[],true);
  await workflow.change(1,archive,'eric');
  await workflow.change(1,archive,'eric');
  assert.deepEqual(writes,[1]);
  assert.equal((await workflow.detail(1)).review_control.decision.metadata,'saved');
  assert.equal(workflow.reviewBatch().ids.includes(1),false);
  await workflow.change(1,{action:'retry'},'eric');
  await workflow.sync();
  assert.equal(workflow.reviewBatch().ids.includes(1),true);
  assert.equal((await workflow.detail(1)).review_control.decision.stale,true);

  const outdated=await request(workflow,2,'none');
  docs.get(2).modified='new';
  await assert.rejects(workflow.change(2,outdated,'eric'),{status:409});
  docs.get(3).revoked=true;
  await assert.rejects(workflow.change(3,{action:'decision'},'eric'),{status:403});
  await workflow.change(2,{action:'retry'},'eric');
  await workflow.sync();
  const skip=await request(workflow,2,'none');
  await workflow.change(2,skip,'eric');
  const skipped=await workflow.detail(2);
  assert.equal(skipped.review,'passed');
  assert.equal(skipped.review_control.decision.choice,'none');
  assert.deepEqual(skipped.tasks,[]);
  assert.equal(workflow.overview('actionable').items.some(item=>item.id===2),false);
});

test('KI-Auftrag überlebt Neustart und unklare Gmail-Antwort ohne Duplikate oder unbestätigten Versand',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'hom-jobs-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'hom.sqlite');
  let db=new DatabaseSync(file);
  t.after(()=>db.close());
  const docs=new Map([[1,doc(1)]]);
  const first=fixture(db,docs);
  await first.workflow.sync();
  const confirm=await request(first.workflow,1,'tasks',['cancel']);
  await first.workflow.change(1,confirm,'eric');
  await first.workflow.change(1,confirm,'eric');
  assert.equal(first.workflow.listAiTasks().total,1);
  db.close();

  const remote=[];
  let sent=0,appends=0,modelCalls=0,outage=true;
  const client={
    list:async()=>[{path:'Drafts',specialUse:'\\Drafts'},{path:'Trash',specialUse:'\\Trash'}],
    getMailboxLock:async()=>({release(){}}),
    search:async query=>remote.filter(draft=>draft.envelope.messageId===query.header['message-id']).map(draft=>draft.uid),
    fetchOne:async uid=>remote.find(draft=>draft.uid===uid),
    append:async (box,raw,flags)=>{
      appends++;
      const msg=JSON.parse(raw);
      remote.push({uid:appends,flags:new Set(flags),envelope:{messageId:msg.messageId}});
      if (outage) {outage=false;throw new Error('Verbindung nach APPEND verloren');}
      return {uid:appends};
    },
    close(){}
  };
  db=new DatabaseSync(file);
  const atomic=fixture(db,docs).atomic;
  const correspondence=createCorrespondence({db,atomic,config:{HOM_MAIL_USER:'owner@example.test',HOM_MAIL_PASSWORD_FILE:'test'},
    readSecret:()=> 'test',imap:()=>client,compose:options=>Buffer.from(JSON.stringify(options)),
    smtp:async()=>{sent++;return {accepted:['service@example.test']};}});
  const options={correspondence,garlic:{async draftTask(){
    modelCalls++;return {subject:'Kündigung',text:'Bitte bestätigen Sie die Kündigung.'};
  }}};
  const {workflow}=fixture(db,docs,{},options);
  await workflow.runJobs();
  assert.equal(workflow.listAiTasks().items[0].gmail,'failed');
  assert.equal(appends,1);
  db.prepare('UPDATE post_ai_tasks SET next_at=0').run();
  const restored=fixture(db,docs,{},options).workflow;
  await restored.runJobs();
  let {tasks:[task]}=await restored.detail(1);
  assert.equal(task.ai.gmail,'saved');
  assert.equal(appends,1);
  assert.equal(modelCalls,1);
  assert.equal(sent,0);
  const send={...task.draft,action:'send',draft_revision:task.ai.draft_revision};
  await assert.rejects(restored.correspond(1,task.id,send,'eric'),{status:409});
  await assert.rejects(restored.correspond(1,task.id,{...send,confirm_send:true,text:'Ungespeichert'},'eric'),{status:409});
  await restored.correspond(1,task.id,{...send,confirm_send:true},'eric');
  assert.equal(sent,1);
  assert.equal(restored.listAiTasks().items[0].delivery,'sent');
  ({tasks:[task]}=await restored.detail(1));
  assert.equal(task.status,'waiting');
});

test('Explizite Korrektur startet inaktiv, Versionen bleiben erhalten und Regeln wirken erst bei weiterer Prüfung',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const docs=new Map([[1,doc(1)],[2,doc(2,{content:'Beispiel GmbH\nVertragsinformation, Kundennummer 1234.'})]]);
  const {workflow}=fixture(db,docs);
  await workflow.sync();
  await workflow.change(1,await request(workflow,1,'tasks',['cancel']),'eric');
  const {tasks:[task]}=await workflow.detail(1);
  await workflow.change(1,{action:'task',task_id:task.id,task_type:'cancel',status:'open',priority:'high',
    title:'Vertrag prüfen',description:'Aktuellen Tarif vor einer Kündigung prüfen.'},'eric');
  assert.deepEqual(workflow.listRules(),[]);
  await workflow.change(1,{action:'rule_candidate',task_id:task.id,contains_text:'Beispiel GmbH'},'eric');
  const [candidate]=workflow.listRules();
  assert.equal(candidate.active,0);
  assert.equal((await workflow.detail(2)).review_control.proposals.length,0);
  workflow.saveRule({...candidate,active:true},'eric');
  assert.throws(()=>workflow.saveRule({...candidate,active:true},'eric'),{status:409});
  await workflow.change(2,{action:'retry'},'eric');
  await workflow.sync();
  assert.equal((await workflow.detail(2)).review_control.proposals[0].rule_version,2);
  const [active]=workflow.listRules();
  assert.deepEqual(active.versions.map(row=>[row.version,row.active]),[[2,1],[1,0]]);
  workflow.saveRule({...active,active:false},'eric');
  await workflow.change(2,{action:'retry'},'eric');
  await workflow.sync();
  assert.deepEqual((await workflow.detail(2)).review_control.proposals,[]);
});

test('Fehlendes OCR, Garlic-Timeout und fehlende Mailadresse bleiben einzeln bearbeitbar',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const docs=new Map([[1,doc(1,{content:''})],[2,doc(2,{content:'Beispiel GmbH\n'+clause})]]);
  let calls=0;
  const {workflow}=fixture(db,docs,{},{
    garlic:{async draftTask(){
      if (++calls===1) throw Object.assign(new Error('Garlic hat das Zeitlimit überschritten.'),{code:'garlic_timeout'});
      return {subject:'Kündigung',text:'Bitte bestätigen Sie meine Kündigung.'};
    }}
  });
  for (let attempt=0;attempt<3;attempt++) {
    await workflow.sync();
    db.prepare('UPDATE post_documents SET retry_at=0 WHERE id=1').run();
  }
  assert.match((await workflow.detail(1)).issue,/keinen OCR-Text/);
  assert.equal((await workflow.detail(1)).review,'manual');
  await workflow.change(2,await request(workflow,2,'tasks',['cancel']),'eric');
  await workflow.runJobs();
  assert.match(workflow.listAiTasks().items[0].error,/Zeitlimit/);
  db.prepare('UPDATE post_ai_tasks SET next_at=0').run();
  await workflow.runJobs();
  const task=(await workflow.detail(2)).tasks[0];
  assert.equal(task.ai.state,'waiting_input');
  assert.equal(task.draft.email,'');
  assert.equal(calls,2);
});

test('Garlic lässt den aktiven Aufruf fertig laufen und nimmt danach die interaktive Nachprüfung vor',async()=>{
  const {createGarlic}=require('../src/garlic');
  const pending=[];
  const garlic=createGarlic({HOM_GARLIC_URL:'http://localhost',HOM_GARLIC_API_KEY:'test'},
    ()=>new Promise(resolve=>pending.push(resolve)));
  const reply=()=>Response.json({choices:[{message:{content:'{}'}}]});
  const first=garlic.analyze({id:1,title:'Altbestand'},{});
  await new Promise(setImmediate);
  const mail=garlic.classifyMail({subject:'Gmail'});
  const draft=garlic.draftTask({title:'Bestätigter Auftrag'});
  const newest=garlic.analyze({id:2,title:'Neuer Scan'},{},null,2);
  const interactive=garlic.analyze({id:3,title:'Erneut prüfen'},{},null,3);
  assert.equal(garlic.jobs().active.id,1);
  for (const [current,next] of [[first,3],[interactive,2],[newest,'draft'],[draft,'gmail'],[mail,null]]) {
    pending.shift()(reply());
    await current;
    await new Promise(setImmediate);
    const active=garlic.jobs().active;
    assert.equal(active?.id??active?.kind??null,next);
  }
});
