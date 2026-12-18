'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createClient}=require('../src/paperless');
const cfg={HOM_PAPERLESS_URL:'http://paperless:8000',HOM_PAPERLESS_TOKEN:'nur-test-token',
  HOM_PAPERLESS_RELEASE_TAG_ID:'99',HOM_PAPERLESS_CATEGORY_TAG_IDS:'3,4,5'};
const normal={id:12,title:'Gasrechnung',created:'2026-08-03',tags:[99,3],content:'Interner OCR-Geheimtext'};
const denied={id:13,title:'Lohnabrechnung Privat',tags:[200,3],content:'Geheim'};
test('Aufräumvorschau gruppiert Original-Prüfsummen und bevorzugt HOM-Verknüpfungen',async()=>{
  const doc=(id,hash,tags=[99,30],notes=[])=>({id,title:'Dokument '+id,tags,notes,root_document:null,
    versions:[{id,is_root:true,checksum:hash.repeat(32)}]});
  const multi=doc(6,'a');multi.versions.push({id:9,checksum:'b'.repeat(32)});
  const client=createClient({...cfg,HOM_POST_TAG_ID:'30'},async(url,options)=>{
    assert.equal(options.method,undefined);
    assert.equal(url.searchParams.get('has_duplicates'),'true');
    const first=url.searchParams.get('page')==='1';
    return Response.json({next:first?'next':null,results:first?[doc(1,'a',[99,30],['Notiz']),doc(3,'b')]:
      [doc(2,'a'),doc(4,'a',[30]),doc(5,'c'),multi]});
  });
  const groups=await client.duplicatePreview(id=>id===2);
  assert.equal(groups.length,1);
  assert.equal(groups[0].keep_id,2);
  assert.deepEqual(groups[0].documents.map(d=>d.id),[2,1]);
  assert(!JSON.stringify(groups).includes('aaaaaaaa'));
});
test('Papierkorb verlangt Freigabe und verschiebt nur aktuell bestätigte Kopien',async()=>{
  const modified='2026-12-04T10:00:00Z';
  const trash=[];
  let different=false;
  const send=async(url,options)=>{
    const id=Number(url.pathname.split('/').at(-2));
    if(options.method==='DELETE'){trash.push(id);return new Response(null,{status:204});}
    return Response.json({id,modified,tags:[99,30],root_document:null,
      versions:[{id,is_root:true,checksum:(different&&id===2?'b':'a').repeat(32)}]});
  };
  const config={...cfg,HOM_POST_TAG_ID:'30'};
  const input={confirm:'paperless-trash',groups:[{keep_id:1,documents:[{id:1,modified},{id:2,modified}]}]};
  await assert.rejects(createClient(config,send).trashDuplicates(input,()=>false),{status:403});
  const client=createClient({...config,HOM_PAPERLESS_DUPLICATE_TRASH:'1'},send);
  await assert.rejects(client.trashDuplicates({...input,confirm:null},()=>false),{status:400});
  await assert.rejects(client.trashDuplicates(input,id=>id===2),{status:409});
  different=true;
  await assert.rejects(client.trashDuplicates(input,()=>false),{status:409});
  assert.deepEqual(trash,[]);
  different=false;
  assert.deepEqual(await client.trashDuplicates(input,()=>false),{moved:[2],unconfirmed:null,not_attempted:0});
  assert.deepEqual(trash,[2]);
});
test('Automatische Bereinigung schützt Verknüpfungen, Metadaten und abweichende Originaldateien',async()=>{
  const modified='2026-12-04T10:00:00Z';
  const doc=id=>({id,modified,tags:id===4?[99,30,7]:[99,30],notes:[],custom_fields:[],deleted_at:null,
    archive_serial_number:null,root_document:null,title:'Rechnung-'+id+'_ER',
    versions:[{id,is_root:true,checksum:'a'.repeat(32)}]});
  const trash=[];
  const send=async(url,options)=>{
    if(url.pathname==='/api/documents/')return Response.json({next:null,results:[1,2,3,4,5].map(doc)});
    const id=Number(url.pathname.split('/')[3]);
    if(url.pathname.endsWith('/download/')){
      assert.equal(url.searchParams.get('original'),'true');
      return new Response(id===3?'andere Datei':'Originaldatei');
    }
    if(options.method==='DELETE'){trash.push(id);return new Response(null,{status:204});}
    return Response.json(doc(id));
  };
  const config={...cfg,HOM_POST_TAG_ID:'30',HOM_PAPERLESS_DUPLICATE_TRASH:'1'};
  assert.deepEqual(await createClient(config,send).autoTrashDuplicates(()=>false,()=>true),[]);
  const client=createClient({...config,HOM_PAPERLESS_AUTO_DUPLICATES:'1'},send);
  const progress=[];
  assert.deepEqual(await client.autoTrashDuplicates(id=>id===1||id===5,()=>true,undefined,p=>progress.push(p)),[{keep_id:1,copy_id:2}]);
  assert.deepEqual(trash,[2]);
  assert.deepEqual(progress[0],{total:4,checked:0,moved:0,skipped:0});
  assert.deepEqual(progress.at(-1),{total:4,checked:4,moved:1,skipped:3,reasons:{linked:1,metadata:1,different:1}});
});
let revoked=false,protectedAllowed=false;
let hits=[];
const mock=async (url,options)=>{
  const path=url.pathname;
  hits.push({path,headers:options.headers,redirect:options.redirect});
  if(path==='/api/documents/'){
    return Response.json({results:[normal,denied,{id:14,title:'Fremd',tags:[99,52]}]});
  }
  if(path==='/api/documents/12/')return Response.json(revoked?{...normal,tags:[3]}:normal);
  if(path==='/api/documents/13/')return protectedAllowed?Response.json(denied):new Response(null,{status:403});
  if(path==='/api/documents/12/preview/')
    return new Response(Buffer.from('%PDF-1.4\nMock-Beleg'),{headers:{'content-type':'application/pdf'}});
  return new Response(null,{status:404});
};
test('Die Anbindung bleibt ohne vollständige Konfiguration gesperrt',async()=>{
 const client=createClient({HOM_PAPERLESS_URL:cfg.HOM_PAPERLESS_URL,HOM_PAPERLESS_TOKEN:'',HOM_PAPERLESS_RELEASE_TAG_ID:'99',HOM_PAPERLESS_CATEGORY_TAG_IDS:'3'},mock);
 assert.equal(client.status().configured,false);
 await assert.rejects(client.search('gas'),{status:503});
 await assert.rejects(createClient({...cfg,HOM_PAPERLESS_CATEGORY_TAG_IDS:''},mock).search(),{status:503});
 const wrongUrl=createClient({...cfg,HOM_PAPERLESS_URL:'http://example.com'},mock);
 assert.equal(wrongUrl.status().configured,false);
 assert.match(wrongUrl.status().configuration_error,/HTTPS/);
 await assert.rejects(wrongUrl.search('gas'),{status:503});
});
test('Nur HOM-Freigabe UND erlaubte Kategorie erscheinen – keine OCR und keine Token',async()=>{
 hits=[];revoked=false;
 const client=createClient(cfg,mock);
 const result=await client.search('gas');
 assert.deepEqual(result,[{id:12,title:'Gasrechnung',created:'2026-08-03',source:'paperless'}]);
 assert.equal(JSON.stringify(result).includes('Geheimtext'),false);
 assert.equal(JSON.stringify(result).includes(cfg.HOM_PAPERLESS_TOKEN),false);
 assert.equal(hits[0].headers.Authorization,'Token '+cfg.HOM_PAPERLESS_TOKEN);
 assert.equal(hits[0].redirect,'error');
 await assert.rejects(client.document(13),{status:502}); // Eigentlicher Dienstnutzer darf privat nicht sehen
 await assert.rejects(client.document(14),{status:404});
 const pdf=await client.preview(12);
 assert.equal(pdf.subarray(0,5).toString(),'%PDF-');
 revoked=true;
 await assert.rejects(client.preview(12),{status:403}); // Bereits verknüpfte Dokumente erneut prüfen
 assert.equal(hits.filter(h=>h.path.endsWith('/preview/')).length,1);
});
test('Negativtest erkennt zu breite Paperless-Berechtigungen und bestätigt gesperrte Dokumente',async()=>{
 const client=createClient(cfg,mock);
 protectedAllowed=false;
 assert.deepEqual(await client.privateProbe(13),{denied:true});
 protectedAllowed=true;
 assert.deepEqual(await client.privateProbe(13),{denied:false});
 protectedAllowed=false;
 await assert.rejects(client.privateProbe('1/../2'),{status:400});
});
test('Dokumente ohne erforderlichen Tag werden trotz API-Zugriff nicht freigegeben',async()=>{
 protectedAllowed=true;
 const client=createClient(cfg,mock);
 await assert.rejects(client.document(13),{status:403});
 protectedAllowed=false;
});
test('Der freigegebene Altbestand erweitert nur den Posteingang und respektiert das Dienstkonto',async()=>{
 const plain={...normal,tags:[]};
 const config={...cfg,HOM_POST_TAG_ID:'81'};
 const archive=createClient({...config,HOM_POST_SCOPE:'readable'},async(url)=>{
   if(url.pathname==='/api/documents/') {
     assert.equal(url.searchParams.has('tags__id__all'),false);
     return Response.json({results:[plain],next:null});
   }
   return url.pathname==='/api/documents/12/'?Response.json(plain):new Response(null,{status:403});
 });
 assert.notEqual(archive.fingerprint(),createClient(config,mock).fingerprint());
 assert.equal((await archive.workflowPage(1)).documents[0].id,12);
 assert.equal((await archive.workflowDocument(12)).id,12);
 await assert.rejects(archive.workflowDocument(13),{status:502});
 await assert.rejects(archive.document(12),{status:403});
});

test('Ähnliche Scans bleiben schreibgeschützt, fremde Tags und andere Rechnungsnummern sind ausgeschlossen',async()=>{
  const text=Array.from({length:95},(_,i)=>'Zeile'+i).join(' ')+' Rechnung 1234 Beispiel GmbH';
  const client=createClient({...cfg,HOM_POST_TAG_ID:'30'},async(url,options)=>{
    assert.equal(options.method,undefined);
    return Response.json({next:null,results:[text,text.replace('Beispiel','Beisplel'),text.replace('1234','4567'),text]
      .map((content,i)=>({id:i+1,title:'Scan',tags:i===3?[99]:[99,30],content}))});
  });
  const result=await client.similarScans();
  assert.equal(result.pairs.length,1);
  assert.deepEqual(result.pairs[0].documents.map(d=>d.id),[1,2]);
  assert.ok(!JSON.stringify(result).includes('Zeile'));
});

test('Nur erlaubte Sach-Tags bei gleichem SHA-256 übernehmen und vor Papierkorb erneut prüfen',async()=>{
  for(const variant of ['ok','user','rights','content','changed','linked','inbox','disabled','unknown']){
    const docs=[1,2].map(id=>({id,modified:'2026-12-04T10:00:00Z',tags:[99,30,id===1?101:102],notes:[],custom_fields:[],
      deleted_at:null,archive_serial_number:null,root_document:null,title:'Rechnung-'+id+'_ER',owner:4,
      permissions:{view:variant==='rights'?[id]:[]},user_can_change:true,is_shared_by_requester:false,
      versions:[{id,is_root:true,checksum:'a'.repeat(32)}]}));
    const actions=[];
    const send=async(url,o)=>{
      if(url.pathname==='/api/documents/')return Response.json({next:null,results:docs});
      const id=Number(url.pathname.split('/')[3]);
      if(url.pathname.startsWith('/api/tags/'))return Response.json({id,name:variant==='user'?'Eric':'Sach-Tag',is_inbox_tag:variant==='inbox'});
      if(url.pathname.endsWith('/download/'))return new Response(variant==='content'?String(id):'identisch');
      if(o.method==='PATCH'){
        actions.push('patch');
        const doc=docs[id-1];
        doc.tags=JSON.parse(o.body).tags;
        doc.modified='2026-12-04T11:00:00Z';
        if(variant==='changed')doc.owner=7;
      }
      if(o.method==='DELETE'){actions.push('trash');return new Response(null,{status:204});}
      return Response.json(docs[id-1]);
    };
    if(variant==='unknown')delete docs[1].permissions;
    const client=createClient({...cfg,HOM_POST_TAG_ID:'30',HOM_PAPERLESS_DUPLICATE_TRASH:'1',HOM_PAPERLESS_AUTO_DUPLICATES:'1'},send);
    const moved=await client.autoTrashDuplicates(id=>variant==='linked'&&id===2,()=>true,undefined,undefined,
      {ids:variant==='disabled'?[]:[101,102],users:['eric']});
    assert.deepEqual(actions,variant==='ok'?['patch','trash']:variant==='changed'?['patch']:[],variant);
    if(variant==='ok')assert.deepEqual(docs[moved[0].keep_id-1].tags,[30,99,101,102]);
  }
});
test('Nicht relevante Dokumente: Papierkorb und Wiederherstellung über die Paperless-API',async()=>{
  const calls=[];
  const send=async(url,options)=>{
    calls.push([options.method||'GET',url.pathname,options.body?JSON.parse(options.body):null]);
    return url.pathname==='/api/trash/'?Response.json({result:'OK'}):new Response(null,{status:204});
  };
  await assert.rejects(createClient(cfg,send).trashDocument(5),{status:403});
  const config={...cfg,HOM_PAPERLESS_DUPLICATE_TRASH:'1'};
  const client=createClient(config,send);
  assert.equal(client.irrelevantTrashEnabled,true);
  assert.equal(createClient({...config,HOM_PAPERLESS_IRRELEVANT_TRASH:'0'},send).irrelevantTrashEnabled,false);
  await client.trashDocument(5);
  await client.restoreDocument(5);
  assert.deepEqual(calls,[['DELETE','/api/documents/5/',null],['POST','/api/trash/',{documents:[5],action:'restore'}]]);
});
