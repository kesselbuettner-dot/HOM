'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {Readable}=require('node:stream');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {setTimeout:pause}=require('node:timers/promises');
const {validate,createGarlic,analyzeDocument}=require('../src/garlic');

const due='2026-12-15';
const quote='Bitte überweisen Sie 1.245,60 EUR bis 15. Dezember 2026.';
const text='Muster GmbH\nAn Wohnhaus Nord\nRechnung R-100 vom 01.12.2026.\n'+quote+'\nBitte reichen Sie die Bestätigung bis 18.12.2099 nach.';
function invoice() {
  return {
    type:'invoice',confidence:'high',action_required:true,no_action_evidence:null,review_note:null,sender:'Muster GmbH',recipient:'Wohnhaus Nord',
    invoice_number:'R-100',invoice_date:'2026-12-01',invoice_date_evidence:'Rechnung R-100 vom 01.12.2026.',
    payment_status:'due',payment_status_evidence:quote,payment_recipient:'Muster GmbH',summary:'Die Rechnung ist offen.',
    payment:{amount_cents:124560,currency:'EUR',due,evidence:quote},
    actions:[
      {kind:'pay',description:'Offenen Betrag überweisen.',priority:'normal',due,evidence:quote},
      {kind:'submit',description:'Bestätigung nachreichen.',priority:'high',due:'2099-12-18',evidence:'Bitte reichen Sie die Bestätigung bis 18.12.2099 nach.'}
    ]
  };
}

test('Garlic: OCR-Belege und Form der Analyse werden validiert',()=>{
  assert.deepEqual(validate(invoice(),text).issues,[]);
  const amount=invoice();
  amount.payment.amount_cents=100;
  assert.equal(validate(amount,text).payment,null);
  assert.match(validate(amount,text).issues.join(' '),/Zahlbetrag/);
  const date=invoice();
  date.actions[0].due='2099-12-18'; // Exists in the document, but belongs to the other action.
  assert.match(validate(date,text).issues.join(' '),/Datum/);
  const autopay={...invoice(),action_required:false,payment:null,actions:[],no_action_evidence:'Der Betrag wird per Lastschrift eingezogen.'};
  assert.match(validate(autopay,text+' '+autopay.no_action_evidence).issues.join(' '),/widersprüchlich/);
  const debitOnly={...autopay,payment_status_evidence:autopay.no_action_evidence};
  assert.deepEqual(validate(debitOnly,text.replace(quote,autopay.no_action_evidence)).issues,[]);
  assert.match(validate(autopay,text).issues.join(' '),/Zahlungsbedarf/);
  assert.throws(()=>validate({type:'invoice',actions:[]},text),{code:'invalid_response'});
  assert.equal(createGarlic({HOM_GARLIC_URL:'https://external.example',HOM_GARLIC_API_KEY:'test'}).ready,false);
  assert.equal(createGarlic({HOM_GARLIC_URL:'http://192.168.1.4:8080/v1',HOM_GARLIC_API_KEY:'test'}).ready,true);
  const skonto=invoice();
  const total='Gesamtbetrag 1.245,60 EUR';
  const deadline='Endgültiges Zahlungsziel ist der 15.12.2026.';
  skonto.payment.evidence=total;
  skonto.payment.due_evidence=deadline;
  skonto.actions[0].evidence=deadline;
  skonto.discount_due='2026-12-10';
  skonto.discount_due_evidence='Bei Zahlung bis 10.12.2026 gelten 2% Skonto.';
  const withSkonto=text+'\n'+total+'\n'+skonto.discount_due_evidence+'\n'+deadline;
  const result=validate(skonto,withSkonto);
  assert.deepEqual(result.issues,[]);
  assert.equal(result.data.invoice_facts.discount_due.value,'2026-12-10');
  assert.equal(result.data.invoice_facts.payment_due.value,due);
  assert.equal(result.data.invoice_facts.invoice_date.value,'2026-12-01');
  assert.equal(result.data.invoice_facts.payment_status.value,'due');
  skonto.payment.due='2026-12-10';
  skonto.payment.due_evidence=skonto.discount_due_evidence;
  assert.equal(validate(skonto,withSkonto).data.invoice_facts.payment_due,null);
});

test('Garlic: relative Zahlungsfrist bleibt ein Originalzitat ohne Kalenderdatum',()=>{
  const raw=invoice();
  const relative='Zahlung innerhalb von 14 Tagen.';
  const content=text+'\n'+relative;
  raw.payment.due_evidence=relative;
  raw.payment_status_evidence=relative;
  const result=validate(raw,content);
  assert.equal(result.payment.due,null);
  const fact=result.data.invoice_facts.payment_due;
  assert.deepEqual([fact.value,fact.evidence],[null,relative]);

  const missing={...raw,payment:null,payment_status_evidence:null};
  const inferred=validate(missing,content).data.invoice_facts;
  assert.deepEqual(inferred.payment_status,{value:'due',evidence:relative});
  assert.deepEqual(inferred.payment_due,{value:null,evidence:relative});
  assert.deepEqual(Object.keys(inferred).sort(),['discount_due','invoice_date','payment_due','payment_status']);
  assert.equal(validate(missing,content+'\nZahlung innerhalb von 30 Tagen.').data.invoice_facts.payment_due,null);

  const debit='Der Betrag wird am 20.12.2026 per Lastschrift eingezogen.';
  raw.payment=null;
  raw.payment_status_evidence=debit;
  raw.no_action_evidence=debit;
  raw.action_required=false;
  raw.actions=[];
  assert.equal(validate(raw,content+'\n'+debit).data.invoice_facts.payment_due,null);
  assert.equal(validate(raw,content+'\n'+debit).data.invoice_facts.payment_status.value,'unknown');
  assert.equal(validate(raw,text.replace(quote,debit)).data.invoice_facts.payment_status.value,'direct_debit');
});

test('Garlic meldet aktiven Auftrag, Abschnitt und wartende Gmail-Prüfung',async()=>{
  const responses=[];
  const garlic=createGarlic({HOM_GARLIC_URL:'http://localhost',HOM_GARLIC_API_KEY:'test'},
    ()=>new Promise(resolve=>responses.push(resolve)));
  const reply=()=>Response.json({choices:[{message:{content:'{}'}}],
    usage:{completion_tokens:120},timings:{predicted_per_second:24}});
  const document=garlic.analyze({title:'Testrechnung',content:'Privater OCR-Text'}, {},{number:2,total:3});
  const mail=garlic.classifyMail({subject:'Privater Betreff'});
  await pause(0);
  assert.equal(garlic.activity().active.kind,'document');
  assert.deepEqual(garlic.activity().active.section,{number:2,total:3});
  assert.equal(garlic.activity().waiting,1);
  assert.equal(garlic.jobs().waiting[0].kind,'gmail');
  responses.shift()(reply());
  await document;
  await pause(0);
  assert.equal(garlic.activity().active.kind,'gmail');
  assert.equal(JSON.stringify(garlic.activity()).includes('Privater'),false);
  responses.shift()(reply());
  await mail;
  assert.deepEqual(garlic.activity(),{active:null,waiting:0,next:null});
  assert.equal(garlic.jobs().recent[0].tokens_per_second,24);
  assert.equal(garlic.jobs().recent[0].generation_tokens_per_second,24);
  const {request_tokens_per_second,duration_ms}=garlic.jobs().recent[0];
  assert.equal(request_tokens_per_second,duration_ms>0?120000/duration_ms:null);
  assert.equal(garlic.jobs().recent[0].tokens,120);
});

test('Kündigungseinschätzungen bleiben beleggebunden und ohne erfundenen Termin',()=>{
  const agreement='Der Vertrag läuft zwölf Monate. Eine Kündigung ist bis 15. Dezember 2026 möglich.';
  const raw={...invoice(),type:'contract',payment:null,actions:[],action_required:false,
    cancellation:{evidence:agreement,due:null,assessment:'Vertragsbeginn und AGB prüfen.',priority:'normal',draft_recommended:true}};
  const content=text+'\n'+agreement;
  assert.deepEqual(validate(raw,content,'2026-12-01').data.cancellation,{
    due:null,assessment:'Vertragsbeginn und AGB prüfen.',priority:'normal',draft_recommended:true
  });
  raw.cancellation.due='2026-12-15';
  assert.equal(validate(raw,content,'2026-12-01').data.cancellation.priority,'high');
  raw.cancellation.due='2099-12-18';
  assert.equal(validate(raw,content).data.cancellation.due,null);
  raw.cancellation.evidence='Diese Aussage steht nicht im Original.';
  assert.equal(validate(raw,content).data.cancellation,undefined);
});

test('Lange OCR-Texte erreichen Qwen vollständig in überlappenden Abschnitten',async()=>{
  const clause='Eine Kündigung ist bis 15. Dezember 2026 möglich.';
  const content='x'.repeat(34000)+'\n'+clause;
  const received=[];
  const garlic={analyze:async(document,prompts,section)=>{
    received.push(document.content);
    assert.equal(section.total,7);
    return {type:'contract',confidence:'high',action_required:false,actions:[],payment:null,
      sender:null,recipient:null,invoice_number:null,invoice_date:null,payment_recipient:null,
      summary:'Vertragsabschnitt.',
      cancellation:document.content.includes(clause)?{
        evidence:clause,due,assessment:'Klausel prüfen.',priority:'normal',draft_recommended:true
      }:null};
  }};
  const result=await analyzeDocument(garlic,{content},{},'2026-12-01');
  assert.equal(received.map((part,i)=>i?part.slice(800):part).join(''),content);
  assert.equal(result.data.cancellation.due,due);
  assert.match(result.issues[0],/abschnittsweise/);
  assert.equal(result.payment,null);
});

test('Kompakte OCR-Prüfung entfernt wiederholte Fußzeilen und fällt bei unsicherer Antwort zurück',async()=>{
  const footer='Registergericht Musterstadt, Handelsregister HRB 99999';
  const content=text+'\n'+(footer+'\n').repeat(220);
  const requests=[];
  const garlic={analyze:async(document,prompts,section)=>{
    requests.push({content:document.content,section});
    return invoice();
  }};
  const result=await analyzeDocument(garlic,{content},{},'2026-12-01');
  assert.equal(requests.length,1);
  assert.equal(requests[0].section.compact,true);
  assert.equal(requests[0].content,text+'\n'+footer+'\n');
  assert.equal(result.data.invoice_facts.payment_due.value,due);
  assert.equal(result.payment,null);
  assert.deepEqual(result.actions,[]);

  requests.length=0;
  const analyze=garlic.analyze;
  garlic.analyze=async(document,prompts,section)=>{
    const raw=await analyze(document,prompts,section);
    if(section.compact) raw.confidence='low';
    return raw;
  };
  const fallback=await analyzeDocument(garlic,{content},{},'2026-12-01');
  assert.equal(requests[0].section.compact,true);
  assert.equal(requests.slice(1).map(({content},i)=>i?content.slice(800):content).join(''),content);
  assert.match(fallback.issues[0],/abschnittsweise/);
});

test('Kompakte OCR-Prüfung übernimmt einen belegten Vollausgleich ohne falschen Zahlbetrag',async()=>{
  const paid='Bereits vollständig bezahlt am 03.12.2026';
  const content='R-102 | Rechnungsdatum: 02.12.2026 | Gesamt: 49,00 EUR. '+paid+'.\n'+
    'Registergericht Musterstadt Handelsregister HRB 99999\n'.repeat(220);
  const raw={...invoice(),sender:'LANG',recipient:null,invoice_number:'R-102',invoice_date:'2026-12-02',
    invoice_date_evidence:'R-102 | Rechnungsdatum: 02.12.2026',payment_status_evidence:paid,
    no_action_evidence:'R-102 | ... '+paid,payment_recipient:null,action_required:false,actions:[]};
  let calls=0;
  const garlic={analyze:async()=>{calls++;return raw;}};
  const result=await analyzeDocument(garlic,{content},{},'2026-12-11');
  assert.equal(calls,1);
  assert.equal(result.data.invoice_facts.payment_status.value,'paid');
  assert.equal(result.payment,null);
  assert.equal(result.data.sender,null);

  calls=0;
  const disputed=await analyzeDocument(garlic,{content:content+'Es gibt einen offenen Betrag.'},{},'2026-12-11');
  assert.ok(calls>1);
  assert.match(disputed.issues[0],/abschnittsweise/);
});

test('Neue Scans zuerst, Paperless-Metadaten und Zahlungsaufgabe bei erneutem Abgleich eindeutig',async t=>{
  const {DatabaseSync}=require('node:sqlite');
  const {createWorkflow}=require('../src/post');
  const {createClient}=require('../src/paperless');
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT)');
  const config={
    HOM_POST_ENABLED:'1',HOM_POST_TAG_ID:'81',HOM_PAPERLESS_RELEASE_TAG_ID:'99',
    HOM_PAPERLESS_CATEGORY_TAG_IDS:'3',HOM_PAPERLESS_URL:'http://paperless',HOM_PAPERLESS_TOKEN:'test',
    HOM_POST_WRITE_INVOICE_METADATA:'1',HOM_POST_INVOICE_TYPE_ID:'1',HOM_POST_INVOICE_TAG_IDS:'8'
  };
  const scan={id:12,title:'Scan',tags:[99,81,3],created:'2026-12-02',modified:'1',
    correspondent:null,document_type:null,content:text,original_file_name:'scan.pdf'};
  const old={...scan,id:11,title:'Altbestand',tags:[99,81,3]};
  const calls=[];
  let patches=0;
  let fallback=0;
  const paperless=createClient(config,async(url,options)=>{
    if (url.pathname==='/api/documents/') {
      const newest=url.searchParams.get('ordering')==='-id';
      calls.push(newest?'newest':'full');
      return Response.json({results:newest?[scan,old]:[old,scan],next:null});
    }
    if (url.pathname==='/api/correspondents/') return Response.json({results:[{id:2,name:'Muster GmbH'}],next:null});
    const doc=url.pathname==='/api/documents/12/'?scan:old;
    if (options.method==='PATCH') {
      patches++;
      const patch=JSON.parse(options.body);
      if(doc===old&&patch.document_type) return Response.json({}, {status:400});
      if(doc===old) fallback++;
      Object.assign(doc,patch,{modified:'2'});
    }
    return Response.json(doc);
  });
  const workflow=createWorkflow({db,atomic:fn=>fn(),paperless,config,approved:()=>true,
    garlic:{ready:true,model:'Qwen3.5-9B',analyze:async doc=>{calls.push(doc.id);return invoice();}}});
  await workflow.sync();
  assert.deepEqual(calls,['newest',12,11,'full']);
  assert.equal(scan.title,'2026-12-01 Rechnung Muster GmbH R-100');
  assert.equal(scan.created,'2026-12-01');
  assert.equal(scan.correspondent,2);
  assert.equal(scan.document_type,1);
  assert.deepEqual(scan.tags,[99,81,3,8]);
  const record=await workflow.detail(12);
  assert.equal(record.url,'http://paperless/documents/12/details');
  assert.equal(record.payment.amount_cents,124560);
  assert.equal(record.payment.due,due);
  assert.equal(record.tasks.filter(task=>task.kind==='pay').length,1);
  assert.equal(record.tasks.length,1);
  assert.equal(record.analysis.proposals[0].kind,'submit');
  const followUp={action:'task',proposal:true,task_type:'submit',title:'Bestätigung nachreichen',
    status:'open',priority:'high',due:'2099-12-18'};
  await workflow.change(12,followUp,'admin');
  await workflow.change(12,followUp,'admin');
  const repair={action:'task',task_type:'repair',title:'Reparatur anfragen',description:'Bitte Termin zur Heizungswartung anbieten.',
    status:'open',priority:'normal'};
  await assert.rejects(workflow.change(12,{...repair,draft_email:'Muster GmbH'},'admin'),{status:400});
  await workflow.change(12,{...repair,draft_email:'service@example.com'},'admin');
  const approved=await workflow.detail(12);
  assert.equal(approved.tasks.filter(task=>task.kind==='submit').length,1);
  const repairTask=approved.tasks.find(task=>task.task_type==='repair');
  assert.equal(repairTask.draft.recipient,'Muster GmbH');
  assert.equal(repairTask.draft.email,'service@example.com');
  await workflow.change(12,{...repair,task_id:repairTask.id},'admin');
  assert.equal((await workflow.detail(12)).tasks.find(task=>task.id===repairTask.id).draft.email,'service@example.com');
  assert.deepEqual(approved.analysis.proposals,[]);
  await workflow.change(12,{action:'rename'},'admin');
  assert.equal((await workflow.detail(12)).payment.amount_cents,124560);
  assert.equal(workflow.actionableCount(),2);
  assert.equal(workflow.overview('actionable').total,2);
  await workflow.sync();
  assert.equal(workflow.status().running,false);
  await workflow.sync(true);
  assert.equal(workflow.queue().total,0);
  assert.equal(patches,3);
  assert.equal(fallback,1);
  assert.equal(old.title,'2026-12-01 Rechnung Muster GmbH R-100');
  assert.equal(calls.filter(id=>id===12).length,1);
  assert.equal((await workflow.detail(12)).tasks.filter(task=>task.kind==='pay').length,1);
  db.prepare("UPDATE post_documents SET review='queued' WHERE id=12").run();
  assert.deepEqual(workflow.queue('invoice').items.map(item=>item.id),[12]);
  assert.equal(workflow.queue('gmail').total,0);
});

test('HOM-Dokumentenworkflow über HTTP mit Paperless und Garlic',async t=>{
  const working=mkdtempSync(join(tmpdir(),'hom-dokumente-'));
  const first={id:12,title:'Scan',created:'2026-12-02',modified:'2026-12-02T13:00:00Z',
    tags:[99,81,3],correspondent:null,document_type:null,original_file_name:'scan.pdf',content:text+'\nIBAN: DE89 3704 0044 0532 0130 00\nVerwendungszweck: R-100'};
  const privateDoc={...first,id:13,title:'Vertraulich',tags:[99,81]};
  const info={...first,id:14,title:'Mitteilung',content:'Der Lesesaal öffnet wieder ab Montag. Die Mitteilung enthält keinen Auftrag.'};
  const failed={...first,id:11,title:'Netzwerkfehler'};
  const excluded={...first,id:16,title:'Beleg ohne Postfreigabe',tags:[99,3]};
  const released={...first,id:17,title:'Nur Posteingang',tags:[99,81]};
  const records=[first,privateDoc,info,failed,excluded,released];
  const seen=[];
  let unhealthy=false;
  let blockPrivate=true;
  const json=(obj,status=200)=>Response.json(obj,{status});
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async(url,options)=>{
    assert.equal(url.origin,'http://127.0.0.1:4321');
    assert.equal(options.redirect,'error');
    if (url.pathname==='/v1/chat/completions') {
      assert.equal(options.headers.Authorization,'Bearer test-garlic');
      const body=JSON.parse(options.body);
      assert.equal(body.model,'test-model-id');
      const input=JSON.parse(body.messages[1].content);
      seen.push(input.id);
      if (input.id===failed.id&&unhealthy) return json({error:'temporarily unavailable'},503);
      const content=input.id===info.id?{
        ...invoice(),type:'information',sender:null,recipient:null,invoice_number:null,invoice_date:null,payment_recipient:null,
        payment:null,summary:'Information zum Lesesaal.',action_required:false,actions:[]
      }:invoice();
      return json({choices:[{finish_reason:'stop',message:{content:JSON.stringify(content)}}]});
    }
    assert.equal(options.headers.Authorization,'Token test-paperless');
    if (url.pathname==='/api/correspondents/') return json({results:[{id:2,name:'Muster GmbH'}],next:null});
    if (url.pathname==='/api/documents/') {
      if (!url.searchParams.has('page')) return json({results:records.filter(row=>row.id!==13)});
      assert.equal(url.searchParams.get('tags__id__all'),'99,81');
      assert.equal(url.searchParams.get('ordering'),'id');
      return Number(url.searchParams.get('page'))===1
        ?json({results:[first,excluded],next:'http://untrusted.example/never-follow'})
        :json({results:[info,failed,released],next:null});
    }
    if (url.pathname==='/api/documents/17/preview/') {
      return new Response('%PDF-1.4\nTest',{headers:{'content-type':'application/pdf'}});
    }
    const match=url.pathname.match(/^\/api\/documents\/(\d+)\/$/);
    if (!match) return json({},404);
    const row=records.find(record=>record.id===Number(match[1]));
    if ((row.id===13&&blockPrivate)||row.id===17&&!row.tags.includes(81)) return json({},403);
    if (options.method==='PATCH') {
      const patch=JSON.parse(options.body);
      assert.deepEqual(patch,{title:'2026-12-01 Rechnung Muster GmbH R-100',created:'2026-12-01',
        document_type:1,tags:row.tags.includes(3)?[99,81,3,8]:[99,81,8],correspondent:2});
      Object.assign(row,patch,{modified:'2026-12-02T13:01:00Z'});
    }
    return json(row);
  };
  t.after(()=>{globalThis.fetch=originalFetch;});
  const origin='http://127.0.0.1:4321';
  Object.assign(process.env,{
    HOST:'127.0.0.1',HAUSKOSTEN_DATA:working,HOM_PAPERLESS_URL:origin,HOM_PAPERLESS_TOKEN:'test-paperless',
    HOM_PAPERLESS_RELEASE_TAG_ID:'99',HOM_PAPERLESS_CATEGORY_TAG_IDS:'3',HOM_POST_ENABLED:'1',HOM_POST_TAG_ID:'81',
    HOM_POST_WRITE_INVOICE_METADATA:'1',HOM_POST_INVOICE_TYPE_ID:'1',HOM_POST_INVOICE_TAG_IDS:'8',
    HOM_GARLIC_URL:origin+'/v1',HOM_GARLIC_API_KEY:'test-garlic',HOM_GARLIC_MODEL:'test-model-id',HOM_PAPERLESS_BROWSER_URL:'https://paperless.example'
  });
  delete process.env.HOM_PASSWORD_HASH;
  const {handle}=require('../server');
  const {db}=require('../src/db');
  t.after(()=>{
    db.close();
    rmSync(working,{recursive:true,force:true});
  });
  async function call(url,method='GET',body=undefined){
    const req=Object.assign(Readable.from(body?[Buffer.from(JSON.stringify(body))]:[]),{
      url,method,headers:{host:'127.0.0.1'}
    });
    const response={
      writeHead(status,headers){this.status=status;this.headers=headers;},
      end(data){this.data=this.headers['Content-Type']==='application/pdf'?data:JSON.parse(data);}
    };
    await handle(req,response);
    return {status:response.status,data:response.data,headers:response.headers};
  }
  async function sync(){
    assert.equal((await call('/api/post/sync','POST')).status,202);
    for (let i=0;i<100;i++) {
      const response=await call('/api/post?filter=all');
      if (!response.data.state.running) return response.data;
      await pause(25);
    }
    assert.fail('Abgleich wurde nicht abgeschlossen.');
  }
  const doc=id=>'/api/post/documents/'+id;
  const update=(id,body)=>call(doc(id),'PATCH',body);
  assert.equal((await call('/api/post/sync','POST')).status,503);
  assert.equal((await call(doc(17)+'/preview')).status,403);
  assert.equal((await call('/api/paperless/test-private','POST',{document_id:13})).data.denied,true);
  const prompts=(await call('/api/post/prompts')).data;
  prompts.invoice='Prüfe den offenen Gesamtbetrag.';
  assert.equal((await call('/api/post/prompts','PATCH',prompts)).data.invoice,prompts.invoice);
  unhealthy=true;
  const result=await sync();
  assert.equal(result.counts.all,4);
  const status=await call('/api/system-status');
  assert.equal(status.status,200);
  assert.equal(status.data.paperless.approved,true);
  assert.equal(status.data.garlic.model,'test-model-id');
  assert.ok(Object.hasOwn(status.data.garlic,'outage'));
  assert.equal(typeof status.data.docs.counts.queued,'number');
  assert.doesNotMatch(JSON.stringify(status.data),/test-paperless|test-garlic/);
  assert.equal(result.counts.payments,2);
  const actionable=(await call('/api/post?filter=actionable')).data.items.map(item=>item.id);
  assert.deepEqual((await call('/api/post/review-batch')).data.ids,actionable);
  const preview=await call(doc(17)+'/preview');
  assert.equal(preview.status,200);
  assert.equal(preview.data.toString(),'%PDF-1.4\nTest');
  assert.equal(preview.headers['Cache-Control'],'no-store');
  assert.equal((await call(doc(16)+'/preview')).status,403);
  assert.equal(result.counts.new,1);
  assert.deepEqual(seen,[17,14,12,11]);
  const initial=(await call(doc(12))).data;
  assert.equal(initial.review,'passed');
  assert.equal(initial.archive,'complete');
  assert.equal(initial.url,'https://paperless.example/documents/12/details');
  assert.equal(initial.payment.amount_cents,124560);
  assert.match(initial.payment_revision,/^[a-f0-9]{64}$/);
  assert.equal((await update(12,{action:'paid',payment_revision:'veraltet'})).status,409);
  const originalContent=first.content;
  first.content+=' Geänderter Text';
  const stale=(await call(doc(12))).data;
  assert.equal(stale.payment_qr,null);
  assert.equal(stale.payment_revision,null);
  assert.equal((await update(12,{action:'paid'})).status,409);
  first.content=originalContent;
  assert.equal(initial.tasks.length,1);
  assert.equal(initial.payment_qr.recipient,'Muster GmbH');
  assert.equal(initial.payment_qr.iban,'DE89370400440532013000');
  assert.equal(initial.payment_qr.amount,'1245.60');
  assert.equal(initial.payment_qr.reference,'R-100');
  assert.match(initial.payment_qr.image,/^data:image\/png;base64,/);
  assert.equal((await update(12,{action:'task',proposal:true,task_type:'submit',title:'Bestätigung nachreichen',
    priority:'high',status:'open',due:'2099-12-18'})).status,200);
  assert.equal(JSON.stringify(initial).includes(quote),false);
  assert.equal(initial.tasks.find(task=>task.kind==='pay').due,due);
  const informational=(await call(doc(14))).data;
  assert.equal(informational.tasks.length,0);
  assert.equal(informational.review,'passed');
  assert.equal(informational.archive,'present');
  assert.equal((await call(doc(16))).status,403);
  assert.equal((await call(doc(13))).status,502);

  // Retry completes after the service recovers. A metadata-only edit skips the LLM.
  unhealthy=false;
  db.prepare('UPDATE post_documents SET retry_at=0 WHERE id=11').run();
  first.modified='2026-12-03T13:00:00Z';
  await sync();
  assert.equal(seen.filter(id=>id===12).length,1);
  assert.equal(seen.filter(id=>id===11).length,2);
  assert.equal(seen.filter(id=>id===17).length,1);
  assert.equal((await call(doc(12))).data.tasks.length,2);

  assert.equal((await update(12,{action:'paid'})).status,200);
  assert.equal((await update(12,{action:'paid'})).status,200);
  let record=(await call(doc(12))).data;
  assert.ok(record.paid_at);
  assert.equal(record.payment_qr??null,null);
  assert.equal(record.tasks.find(task=>task.kind==='pay').status,'done');
  assert.equal(record.tasks.find(task=>task.kind==='submit').status,'open');
  assert.equal(record.history.filter(item=>item.event==='payment_confirmed').length,1);
  assert.equal((await call('/api/post?filter=payments')).data.items.some(item=>item.id===12),false);
  const remaining=record.tasks.find(task=>task.kind==='submit');
  assert.equal((await update(12,{...remaining,task_id:remaining.id,action:'task',status:'done'})).status,200);
  assert.equal((await call('/api/post?filter=open')).data.items.some(item=>item.id===12),false);
  assert.equal((await call('/api/post?filter=done')).data.items.some(item=>item.id===12),true);

  // A substantive change is reviewed and never resets the recorded payment.
  first.modified='2026-12-05T13:00:00Z';
  first.content=text.replace('1.245,60','1.345,60');
  await sync();
  assert.equal(seen.filter(id=>id===12).length,2);
  record=(await call(doc(12))).data;
  assert.equal(record.review,'manual');
  assert.equal(record.payment.amount_cents,124560);
  assert.equal(record.tasks.length,2);
  released.tags=[99];
  assert.equal((await call(doc(17)+'/preview')).status,502);
  await sync();
  assert.equal((await call('/api/post?filter=all')).data.items.some(item=>item.id===17),false);
  blockPrivate=false;
  assert.equal((await call('/api/paperless/test-private','POST',{document_id:13})).data.denied,false);
  assert.equal((await call(doc(12))).status,403);
});

test('Beleg-Adressen werden aus OCR vorgeschlagen und bleiben bei Mehrdeutigkeit auswählbar',()=>{
  const {documentMailContacts}=require('../src/post');
  assert.deepEqual(documentMailContacts('Kunde\nkunde@example.test\nKontakt E-Mail: info@musterbetrieb.test', 'Musterbetrieb GmbH'),
    {options:['kunde@example.test','info@musterbetrieb.test'],suggested:'info@musterbetrieb.test'});
  assert.equal(documentMailContacts('E-Mail: eins@example.test\nE-Mail: zwei@example.test').suggested,null);
  assert.equal(documentMailContacts('Automatisch: no-reply@example.test').options.length,0);
});

test('Dokumentenautomatik lässt sich pausieren, während manueller Abgleich erhalten bleibt',async t=>{
  const {DatabaseSync}=require('node:sqlite');
  const {createWorkflow}=require('../src/post');
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  let scans=0;
  const options={db,atomic:fn=>fn(),paperless:{
    workflowScope:()=> 'tests',
    async workflowPage(){scans++;return {documents:[],next:false};}
  },approved:()=>true,config:{HOM_POST_ENABLED:'1'},garlic:{ready:true}};
  const workflow=createWorkflow(options);
  const saved=[];
  workflow.setAutomatic(false,value=>saved.push(value));
  workflow.start();
  assert.deepEqual(saved,[false]);
  assert.equal(scans,0);
  assert.equal(workflow.status().enabled,true);
  assert.equal(workflow.status().automatic,false);
  await workflow.sync();
  assert.ok(scans>0);
  const restored=createWorkflow({...options,automaticOverride:saved[0]});
  restored.start();
  assert.equal(restored.status().automatic,false);
  assert.equal(restored.status().enabled,true);
});

test('Gmail-KI-Stapel verlangen eindeutige IDs und trennen die Antworten',async()=>{
 let invalid=false;
 const garlic=createGarlic({HOM_GARLIC_URL:'http://localhost',HOM_GARLIC_API_KEY:'test'},async(_url,options)=>{
   const body=JSON.parse(options.body),input=JSON.parse(body.messages[1].content);
   assert.deepEqual(input.mails.map(m=>m.id),[0,1]);
   return Response.json({choices:[{message:{content:JSON.stringify({results:invalid?[{id:0},{id:0}]:[{id:1,kind:'keep'},{id:0,kind:'advertising',evidence:'Originalangebot'}]})}}]});
 });
 const result=await garlic.classifyMails([{text:'Originalangebot'},{text:'Persönlicher Inhalt'}]);
 assert.equal(result[0].kind,'advertising');assert.equal(result[1].kind,'keep');
 invalid=true;await assert.rejects(garlic.classifyMails([{},{}]),{code:'invalid_response'});
});

test('Abschnittsprüfung setzt nach Timeout fort und deckt jedes OCR-Zeichen samt Randfristen ab',async()=>{
 const clause='Bitte reichen Sie die Bestätigung bis 18.12.2099 nach.';
 const content='x'.repeat(5170)+clause+'y'.repeat(11000)+clause;
 const parts=new Map(),received=[];let fail=true;
 const garlic={async analyze(doc,_prompts,section){
   received.push(section.number);
   if(section.number===2&&fail)throw Object.assign(new Error('Timeout'),{code:'garlic_timeout'});
   return {type:'information',confidence:'high',action_required:doc.content.includes(clause),actions:doc.content.includes(clause)?[{kind:'submit',description:'Bestätigung nachreichen',priority:'normal',due:'2099-12-18',evidence:clause}]:[],payment:null,sender:null,recipient:null,invoice_number:null,invoice_date:null,payment_recipient:null,summary:'Dokumentenabschnitt'};
 }};
 const cache={get:i=>parts.get(i),put:(i,result)=>parts.set(i,result)};
 await assert.rejects(analyzeDocument(garlic,{content},{},'2026-12-01',()=>true,cache),{code:'garlic_timeout'});
 assert.equal(parts.size,1);fail=false;
 const result=await analyzeDocument(garlic,{content},{},'2026-12-01',()=>true,cache);
 assert.equal(received.filter(n=>n===1).length,1);
 assert.ok(result.data.section_deadlines.some(x=>x.due==='2099-12-18'));
 assert.equal(parts.size,Math.ceil((content.length-6000)/5200)+1);
});

test('Dokumenten-Teilergebnisse überleben Workflow-Neustart und werden bei OCR-Änderung verworfen',async()=>{
 const {DatabaseSync}=require('node:sqlite'),{createWorkflow}=require('../src/post');
 for(const changed of [false,true]){
  const db=new DatabaseSync(':memory:');db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT)');
  const doc={id:1,title:'Test',modified:'1',created:'2026-11-28',content:'a'.repeat(9000),correspondent:null,document_type:null};
  const calls=[];let fail=true;
  const paperless={workflowScope:()=> 'fixture',workflowPage:async()=>({documents:[doc],next:null}),workflowDocument:async()=>({...doc}),applyDocumentTitle:async d=>d};
  const garlic={ready:true,model:'fixture',async analyze(_doc,_prompts,part){calls.push(part.number);if(fail&&part.number===2)throw Object.assign(new Error('Timeout'),{code:'garlic_timeout'});return {type:'information',confidence:'high',action_required:false,actions:[],payment:null,sender:null,recipient:null,invoice_number:null,invoice_date:null,payment_recipient:null,summary:'Testabschnitt'};}};
  const options={db,atomic:fn=>fn(),paperless,garlic,approved:()=>true,config:{HOM_POST_ENABLED:'1'}};
  await createWorkflow(options).sync();assert.equal(db.prepare('SELECT COUNT(*) n FROM post_analysis_parts').get().n,1);
  fail=false;if(changed)doc.content='b'+doc.content.slice(1);
  db.prepare('UPDATE post_documents SET retry_at=0').run();
  await createWorkflow(options).sync();
  assert.equal(calls.filter(x=>x===1).length,changed?2:1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM post_analysis_parts').get().n,0);
  assert.equal(db.prepare('SELECT review FROM post_documents').get().review,'manual');db.close();
 }
});

test('Dokumentenabgleich verarbeitet größere Stapel und zeigt übernommene Ergebnisse dauerhaft',async()=>{
 const {DatabaseSync}=require('node:sqlite'),{createWorkflow}=require('../src/post');
 const db=new DatabaseSync(':memory:');
 const docs=Array.from({length:101},(_,i)=>({id:i+1,title:'Test',modified:'1',created:'2026-11-28',content:'Ein vollständiges Informationsschreiben ohne Auftrag.',correspondent:null,document_type:null}));
 const options={db,atomic:fn=>fn(),approved:()=>true,config:{HOM_POST_ENABLED:'1'},paperless:{workflowScope:()=> 'fixture',workflowPage:async()=>({documents:docs,next:null}),workflowDocument:async id=>({...docs[id-1]}),applyDocumentTitle:async d=>d},garlic:{ready:true,model:'fixture',async analyze(){return {type:'information',confidence:'high',action_required:false,actions:[],payment:null,sender:null,recipient:null,invoice_number:null,invoice_date:null,payment_recipient:null,summary:'Information'};}}};
 const workflow=createWorkflow(options);await workflow.sync();
 assert.equal(workflow.queue().total,1);assert.equal(workflow.status().progress.analyzed,100);
 await workflow.sync();assert.equal(workflow.status().progress.analyzed,101);
 db.prepare("UPDATE post_documents SET review='queued'").run();await workflow.sync();
 const restored=createWorkflow(options).status().progress;
 assert.equal(restored.reused,100);assert.equal(restored.checked,201);assert.ok(restored.updated_at);db.close();
});

test('Verneinte Zahlung und widersprüchlicher Lastschrifthinweis lösen keine falsche Freigabe aus',()=>{
  for(const evidence of ['Noch unbezahlt','Noch nicht bezahlt','Keine Zahlung erhalten','Teilweise bezahlt']){
    const raw={...invoice(),payment_status_evidence:evidence};
    assert.equal(validate(raw,text+'\n'+evidence).data.invoice_facts.payment_status.value,'unknown');
  }
  for(const note of ['Der Betrag wird per Lastschrift\neingezogen.','Bereits vollständig bezahlt.']){
    const result=validate(invoice(),text+'\n'+note);
    assert.equal(result.payment,null);
    assert.match(result.issues.join(' '),/Überweisung widerspricht/);
  }
});

test('Nur ausdrücklich bestätigte aktuelle Scannerzuordnungen werden gelernt',async t=>{
  const db=new (require('node:sqlite').DatabaseSync)(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE households(id INTEGER PRIMARY KEY,name TEXT,active INTEGER);
    CREATE TABLE auth_users(id INTEGER PRIMARY KEY,display_name TEXT,active INTEGER,role TEXT);
    CREATE TABLE invoices(id INTEGER PRIMARY KEY,provider TEXT,invoice_number TEXT,household_id INTEGER,paperless_document_id INTEGER);`);
  const routing=require('../src/document-routing').createDocumentRouting(db);
  routing.save({mail_tag:null,scanner_tag:3,rules:[],mappings:[]});
  const doc={id:1,title:'Scan',created:'2026-12-01',modified:'1',tags:[3],correspondent:null,document_type:null,
    content:text+'\nKundennummer: ABC-12345'};
  const workflow=require('../src/post').createWorkflow({db,documentRouting:routing,atomic:fn=>fn(),approved:()=>true,
    config:{HOM_POST_ENABLED:'1',HOM_POST_HUMAN_REVIEW:'1'},
    paperless:{workflowScope:()=>'test',workflowPage:async()=>({documents:[doc],next:false}),workflowDocument:async()=>doc},
    garlic:{ready:true,analyze:async()=>invoice()}});
  await workflow.sync();
  const {routing:review}=await workflow.detail(1);
  assert.equal(review.learning.reference,'abc-12345');
  const input={target:{kind:'house'},revision:doc.modified,analysis_revision:review.analysis_revision};
  await workflow.assignDocument(1,{...input,remember:'true'},'admin');
  assert.equal(routing.settings().rules.length,0);
  await assert.rejects(workflow.assignDocument(1,{...input,remember:true,analysis_revision:'alt'},'admin'),{status:409});
  assert.equal(routing.settings().rules.length,0);
  await workflow.assignDocument(1,{...input,remember:true},'admin');
  assert.equal(routing.settings().rules.length,1);
  await workflow.change(1,{action:'retry'},'admin');
  assert.equal((await workflow.detail(1)).routing.learning,undefined);
  await assert.rejects(workflow.assignDocument(1,{...input,remember:true},'admin'),{status:409});
});

test('Kurzes KI-Zitat unterschlägt Bedingung, Anzahlung oder Restforderung',()=>{
  for(const note of ['Anzahlung bereits bezahlt. Restbetrag noch zu zahlen 150,00 EUR.',
    'Falls bereits bezahlt, ignorieren Sie dieses Schreiben.',
    'Bereits bezahlt. Offener Betrag 25,00 EUR.','Noch nicht bereits bezahlt.']){
    const raw={...invoice(),action_required:false,payment:null,actions:[],payment_status:'paid',
      payment_status_evidence:'bereits bezahlt',no_action_evidence:'bereits bezahlt'};
    const result=validate(raw,text.replace(quote,note));
    assert.equal(result.data.invoice_facts.payment_status.value,'unknown');
    assert.match(result.issues.join(' '),/widersprüchlich/);
    assert.equal(result.payment,null);
  }
});

test('Garlic erholt sich nach fünf Ausfällen und Altbelege erzeugen keine automatischen Zahlungsaufgaben',async t=>{
  const db=new(require('node:sqlite').DatabaseSync)(':memory:');
  t.after(()=>db.close());
  const content=text.replaceAll(/2026|2099/g,'2019');
  const doc={id:1,title:'Rechnung',created:'2019-12-01',modified:'1',content,correspondent:null,document_type:null};
  let failures=5;
  const workflow=require('../src/post').createWorkflow({db,atomic:fn=>fn(),approved:()=>true,config:{HOM_POST_ENABLED:'1'},
    paperless:{workflowScope:()=> 'old',workflowPage:async()=>({documents:[doc],next:null}),
      workflowDocument:async()=>doc,applyInvoiceMetadata:async d=>d},
    garlic:{ready:true,model:'fixture',async analyze(){
      if(failures-->0)throw Object.assign(new Error('Garlic ist zurzeit nicht erreichbar.'),{code:'garlic_unreachable'});
      return JSON.parse(JSON.stringify(invoice()).replaceAll(/2026|2099/g,'2019'));
    }}});
  for(let i=0;i<5;i++){
    await workflow.sync();
    const counts=workflow.status().queueCounts;
    assert.equal(counts.queued,1);
    assert.ok(counts.retry_at>Date.now()&&counts.retry_at<=Date.now()+480000);
    db.exec('UPDATE post_documents SET retry_at=0');
  }
  await workflow.sync();
  const row=db.prepare('SELECT * FROM post_documents').get();
  assert.match(row.issue,/Altbeleg/);
  assert.equal(row.review,'manual');
  assert.equal(JSON.parse(row.analysis).past_deadlines[0].kind,'submit');
  assert.equal(db.prepare('SELECT count(*) n FROM post_tasks').get().n,0);
});
