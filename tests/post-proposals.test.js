'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {createWorkflow}=require('../src/post');
const {createDocumentRouting}=require('../src/document-routing');

const year=Number(new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Berlin',year:'numeric'}).format());
const request='Bitte reichen Sie die fehlenden Unterlagen nach.';

function fixture(t){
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
  const atomic=fn=>{db.exec('BEGIN');try{const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}};
  const workflow=createWorkflow({db,documentRouting:routing,atomic,approved:()=>true,
    config:{HOM_POST_ENABLED:'1'},
    paperless:{workflowScope:()=>'archive',workflowPage:async()=>({documents:[...docs.values()],next:false}),
      workflowDocument:async id=>({...docs.get(id)}),applyInvoiceMetadata:async d=>d,applyDocumentTitle:async d=>d},
    garlic:{ready:true,model:'fixture',async analyze(raw){
      return {type:'correspondence',confidence:'high',sender:'Versicherung Muster',recipient:null,invoice_number:null,
        invoice_date:null,invoice_date_evidence:null,action_required:true,summary:'Nachforderung',
        payment_recipient:null,payment_status:null,payment_status_evidence:null,no_action_evidence:null,payment:null,
        actions:[{kind:'submit',description:'Unterlagen nachreichen',priority:'normal',due:null,evidence:request}]};
    }}});
  async function add(id,created){
    docs.set(id,{id,title:created+'_Brief '+id,modified:'1',created,tags:[31],owner:7,correspondent:null,document_type:null,
      content:'Versicherung Muster\n'+created+'\n'+request});
    await workflow.sync(true);
    return workflow.detail(id);
  }
  const ids=category=>workflow.overview(category).items.map(item=>item.id);
  return {workflow,add,db,ids};
}

test('Vorschläge übernehmen oder verwerfen nimmt das Dokument aus „Zu bearbeiten“',async t=>{
  const {workflow,add,ids}=fixture(t);
  const a=await add(1,year+'-03-01'),b=await add(2,year+'-03-02');
  assert.equal(a.review,'passed',a.issue);
  assert.deepEqual(a.analysis.proposals.map(p=>p.kind),['submit']);
  assert.deepEqual(ids('actionable').sort(),[1,2]);

  const taken=await workflow.change(1,{action:'accept_proposals'},'Eric');
  assert.match(taken.notice,/übernommen/);
  const accepted=await workflow.detail(1);
  assert.equal(accepted.analysis.proposals.length,0);
  assert.deepEqual(accepted.tasks.map(task=>[task.kind,task.status]),[['submit','open']]);

  const dropped=await workflow.change(2,{action:'discard_proposals'},'Eric');
  assert.match(dropped.notice,/nichts zu tun/);
  const discarded=await workflow.detail(2);
  assert.equal(discarded.analysis.proposals.length,0);
  assert.deepEqual(discarded.analysis.dismissed_proposals,['submit']);
  assert.equal(discarded.tasks.length,0);
  assert.ok(discarded.history.some(entry=>entry.event==='proposal_discarded'));

  assert.deepEqual(ids('actionable'),[1],'nur noch das Dokument mit der offenen Aufgabe');
  await workflow.change(1,{action:'accept_proposals'},'Eric');
  assert.equal((await workflow.detail(1)).tasks.length,1,'ein zweiter Klick legt nichts doppelt an');
});

test('Altbestand bekommt keine neuen Vorschläge, offene lassen sich gesammelt verwerfen',async t=>{
  const {workflow,add,db,ids}=fixture(t);
  const old=await add(3,(year-3)+'-05-03');
  assert.equal(old.review,'passed',old.issue);
  assert.equal(old.analysis.proposals.length,0,'erledigter Altbestand ohne Vorschlag');
  assert.equal(old.analysis.document_created,(year-3)+'-05-03');

  // Proposals that exist from earlier checks: one old document, one current, one old with a cancellation.
  const set=(id,proposals)=>db.prepare("UPDATE post_documents SET analysis=json_set(analysis,'$.proposals',json(?)) WHERE id=?").run(JSON.stringify(proposals),id);
  await add(4,year+'-02-01');
  await add(5,(year-2)+'-01-10');
  set(3,[{kind:'monitor',description:'Wiedervorlage',priority:'low',due:null}]);
  set(5,[{kind:'pay',description:'Zahlen',priority:'high',due:null},{kind:'cancel',description:'Kündigen',priority:'normal',due:null}]);
  assert.deepEqual(ids('actionable').sort(),[3,4,5]);

  const preview=workflow.staleProposals(false);
  assert.deepEqual({...preview},{before:(year-1)+'-01-01',documents:2,proposals:2,applied:false});
  assert.deepEqual(ids('actionable').sort(),[3,4,5],'die Vorschau ändert nichts');

  const done=workflow.staleProposals(true,'Eric');
  assert.equal(done.documents,2);
  assert.deepEqual(ids('actionable').sort(),[4,5],'aktuelles Dokument und Kündigung bleiben');
  assert.deepEqual((await workflow.detail(5)).analysis.proposals.map(p=>p.kind),['cancel']);
  assert.deepEqual((await workflow.detail(3)).analysis.dismissed_proposals,['monitor']);
  assert.equal(workflow.staleProposals(false).documents,0);
});
