'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {Readable}=require('node:stream');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {setTimeout:pause}=require('node:timers/promises');
const {validate,createGarlic}=require('../src/garlic');

const due='2026-12-15';
const quote='Bitte überweisen Sie 1.245,60 EUR bis 15. Dezember 2026.';
const text='Muster GmbH\nAn Wohnhaus Nord\nRechnung R-100 vom 01.12.2026.\n'+quote+'\nBitte reichen Sie die Bestätigung bis 18.12.2026 nach.';
function invoice() {
  return {
    type:'invoice',confidence:'high',action_required:true,no_action_evidence:null,review_note:null,sender:'Muster GmbH',recipient:'Wohnhaus Nord',
    invoice_number:'R-100',invoice_date:'2026-12-01',payment_recipient:'Muster GmbH',summary:'Die Rechnung ist offen.',
    payment:{amount_cents:124560,currency:'EUR',due,evidence:quote},
    actions:[
      {kind:'pay',description:'Offenen Betrag überweisen.',priority:'normal',due,evidence:quote},
      {kind:'submit',description:'Bestätigung nachreichen.',priority:'high',due:'2026-12-18',evidence:'Bitte reichen Sie die Bestätigung bis 18.12.2026 nach.'}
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
  date.actions[0].due='2026-12-18'; // Exists in the document, but belongs to the other action.
  assert.match(validate(date,text).issues.join(' '),/Datum/);
  const autopay={...invoice(),action_required:false,payment:null,actions:[],no_action_evidence:'Der Betrag wird per Lastschrift eingezogen.'};
  assert.deepEqual(validate(autopay,text+' '+autopay.no_action_evidence).issues,[]);
  assert.match(validate(autopay,text).issues.join(' '),/Zahlungsbedarf/);
  assert.throws(()=>validate({type:'invoice',actions:[]},text),{code:'invalid_response'});
  assert.equal(createGarlic({HOM_GARLIC_URL:'https://external.example',HOM_GARLIC_API_KEY:'test'}).ready,false);
  assert.equal(createGarlic({HOM_GARLIC_URL:'http://192.168.1.4:8080/v1',HOM_GARLIC_API_KEY:'test'}).ready,true);
});

test('HOM-Dokumentenworkflow über HTTP mit Paperless und Garlic',async t=>{
  const working=mkdtempSync(join(tmpdir(),'hom-dokumente-'));
  const first={id:12,title:'Versorgerrechnung',created:'2026-12-01',modified:'2026-12-02T13:00:00Z',
    tags:[99,81,3],correspondent:2,document_type:1,original_file_name:'scan.pdf',content:text};
  const privateDoc={...first,id:13,title:'Vertraulich',tags:[99,81]};
  const info={...first,id:14,title:'Mitteilung',content:'Der Lesesaal öffnet wieder ab Montag. Die Mitteilung enthält keinen Auftrag.'};
  const failed={...first,id:15,title:'Netzwerkfehler'};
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
    if (url.pathname==='/api/documents/') {
      if (!url.searchParams.has('page')) return json({results:records.filter(row=>row.id!==13)});
      assert.equal(url.searchParams.get('tags__id__all'),'99,81');
      return Number(url.searchParams.get('page'))===1
        ?json({results:[first,excluded],next:'http://untrusted.example/never-follow'})
        :json({results:[info,failed,released],next:null});
    }
    const match=url.pathname.match(/^\/api\/documents\/(\d+)\/$/);
    if (!match) return json({},404);
    const row=records.find(record=>record.id===Number(match[1]));
    if ((row.id===13&&blockPrivate)||row.id===17&&!row.tags.includes(81)) return json({},403);
    return json(row);
  };
  t.after(()=>{globalThis.fetch=originalFetch;});
  const origin='http://127.0.0.1:4321';
  Object.assign(process.env,{
    HOST:'127.0.0.1',HAUSKOSTEN_DATA:working,HOM_PAPERLESS_URL:origin,HOM_PAPERLESS_TOKEN:'test-paperless',
    HOM_PAPERLESS_RELEASE_TAG_ID:'99',HOM_PAPERLESS_CATEGORY_TAG_IDS:'3',HOM_POST_ENABLED:'1',HOM_POST_TAG_ID:'81',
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
    const response={writeHead(status){this.status=status;},end(data){this.data=JSON.parse(data);}};
    await handle(req,response);
    return {status:response.status,data:response.data};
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
  assert.equal((await call('/api/paperless/test-private','POST',{document_id:13})).data.denied,true);
  const prompts=(await call('/api/post/prompts')).data;
  prompts.invoice='Prüfe den offenen Gesamtbetrag.';
  assert.equal((await call('/api/post/prompts','PATCH',prompts)).data.invoice,prompts.invoice);
  unhealthy=true;
  const result=await sync();
  assert.equal(result.counts.all,4);
  assert.equal(result.counts.payments,1);
  assert.equal(result.counts.new,2);
  assert.deepEqual(seen,[12,14,15]);
  const initial=(await call(doc(12))).data;
  assert.equal(initial.review,'passed');
  assert.equal(initial.archive,'complete');
  assert.equal(initial.url,'https://paperless.example/documents/12/details');
  assert.equal(initial.payment.amount_cents,124560);
  assert.equal(initial.tasks.length,2);
  assert.equal(JSON.stringify(initial).includes(quote),false);
  assert.equal(initial.tasks.find(task=>task.kind==='pay').due,due);
  const informational=(await call(doc(14))).data;
  assert.equal(informational.tasks.length,0);
  assert.equal(informational.review,'passed');
  assert.equal(informational.archive,'complete');
  assert.equal((await call(doc(16))).status,403);
  assert.equal((await call(doc(13))).status,502);

  // Retry completes after the service recovers. A metadata-only edit skips the LLM.
  unhealthy=false;
  db.prepare('UPDATE post_documents SET retry_at=0 WHERE id=15').run();
  first.modified='2026-12-03T13:00:00Z';
  await sync();
  assert.equal(seen.filter(id=>id===12).length,1);
  assert.equal(seen.filter(id=>id===15).length,2);
  assert.equal(seen.filter(id=>id===17).length,1);
  assert.equal((await call(doc(12))).data.tasks.length,2);

  assert.equal((await update(12,{action:'paid'})).status,200);
  assert.equal((await update(12,{action:'paid'})).status,200);
  let record=(await call(doc(12))).data;
  assert.ok(record.paid_at);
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
  await sync();
  assert.equal((await call('/api/post?filter=all')).data.items.some(item=>item.id===17),false);
  blockPrivate=false;
  assert.equal((await call('/api/paperless/test-private','POST',{document_id:13})).data.denied,false);
  assert.equal((await call(doc(12))).status,403);
});
