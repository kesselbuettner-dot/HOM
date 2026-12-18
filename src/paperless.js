'use strict';
// Nur Server-seitiger Zugriff auf das Archiv. Keine Tokens/OCR-Texte an den Browser.
const crypto=require('node:crypto');
const PRIVATE_HOST=/^(?:localhost|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+\.\d+|[a-z0-9-]+)$/i;
function error(message,status=400){return Object.assign(new Error(message),{status});}
function positiveId(value,label='Dokument'){
  const n=Number(value);
  if(!Number.isSafeInteger(n)||n<=0||String(value).trim()!==String(n))throw error(label+': ungültige ID.');
  return n;
}
function ids(value){
  if(!/^\d+(,\d+)*$/.test(String(value||'')))return [];
  const numbers=String(value).split(',').map(Number);
  return [...new Set(numbers)].filter(n=>Number.isSafeInteger(n)&&n>0);
}
function createClient(config=process.env,send=globalThis.fetch){
  const raw=String(config.HOM_PAPERLESS_URL||'').trim();
  const token=String(config.HOM_PAPERLESS_TOKEN||'').trim();
  const browserRaw=String(config.HOM_PAPERLESS_BROWSER_URL||'').trim();
  let browserBase;
  if(browserRaw) {
    try {
      const candidate=new URL(browserRaw);
      if(['http:','https:'].includes(candidate.protocol)&&!candidate.username&&!candidate.password&&!candidate.hash&&!candidate.search&&
         (candidate.protocol==='https:'||PRIVATE_HOST.test(candidate.hostname)))browserBase=candidate.origin;
    } catch { /* Use the verified API address for the original link. */ }
  }
  const release=ids(config.HOM_PAPERLESS_RELEASE_TAG_ID);
  const categories=ids(config.HOM_PAPERLESS_CATEGORY_TAG_IDS);
  const workflowTag=ids(config.HOM_POST_TAG_ID);
  const readableWorkflow=config.HOM_POST_SCOPE==='readable';
  const duplicateTrashEnabled=config.HOM_PAPERLESS_DUPLICATE_TRASH==='1';
  const automaticDuplicateTrash=duplicateTrashEnabled&&config.HOM_PAPERLESS_AUTO_DUPLICATES==='1';
  const invoiceType=ids(config.HOM_POST_INVOICE_TYPE_ID);
  const invoiceTags=ids(config.HOM_POST_INVOICE_TAG_IDS);
  const writeInvoiceMetadata=config.HOM_POST_WRITE_INVOICE_METADATA==='1'&&invoiceType.length===1&&invoiceTags.length>0;
  const writeTitles=config.HOM_POST_WRITE_TITLES==='1'||writeInvoiceMetadata;
  const titleTemplate=config.HOM_POST_TITLE_TEMPLATE||'{date} {type} {sender} {reference}';
  let base,configError='';
  if(raw){
    try{base=new URL(raw);}catch{configError='Ungültige Paperless-Serveradresse.';}
    if(base){
      const host=base.hostname.replace(/^\[|\]$/g,'');
      if(!['http:','https:'].includes(base.protocol)||base.username||base.password||base.search||base.hash||
         !base.hostname||base.pathname!=='/'&&base.pathname!==''){
        configError='Ungültige Paperless-Serveradresse.';
      }
      // HTTP nur für interne Docker-/LAN-Ziele, nie unverschlüsselt zum öffentlichen Server.
      if(base.protocol==='http:'&&!PRIVATE_HOST.test(host))
        configError='Paperless ohne HTTPS ist nur im Heimnetz erlaubt.';
    }
  }
  const ready=Boolean(!configError&&base&&token&&release.length===1&&categories.length>0);
  const categorySet=new Set(categories);
  // Die Prüfung wird an die konkrete Kombination aus Server, Dienst-Token und Tags gebunden.
  // Bei jeder Änderung muss erneut eine bekannte private Dokument-ID negativ getestet werden.
  function fingerprint(){
    if(!ready)return null;
    const permissions=[base.origin,token,release[0],categories.slice().sort((a,b)=>a-b)];
    if(readableWorkflow) permissions.push('readable-workflow');
    return crypto.createHash('sha256').update(JSON.stringify(permissions)).digest('hex');
  }
  function status(){return {provider:'Paperless-ngx',configured:ready,read_only:true,release_tag_configured:release.length===1,categories_configured:categories.length>0,configuration_error:configError||null};}
  function requireReady(){
    if(!ready)throw error('Paperless noch nicht eingerichtet: URL, Token, Freigabe-Tag-ID und Kategorien fehlen.',503);
  }
  function pathUrl(path,params){
    const url=new URL(path,base);
    if(params)for(const [k,v] of Object.entries(params))url.searchParams.set(k,String(v));
    return url;
  }
  async function request(path,params,patch,method=patch?'PATCH':'GET'){
    requireReady();
    let resp;
    try{
      resp=await send(pathUrl(path,params),{
        headers:{Authorization:'Token '+token,Accept:'application/json',...(patch?{'Content-Type':'application/json'}:{})},
        ...(method==='GET'?{}:{method}),
        ...(patch?{body:JSON.stringify(patch)}:{}),
        redirect:'error',signal:AbortSignal.timeout(8000)
      });
    }catch{throw error('Paperless ist zurzeit nicht erreichbar.',502);}
    if(!resp.ok)await resp.body?.cancel().catch(()=>{});
    if(resp.status===401||resp.status===403)throw error(method!=='GET'?
      'Paperless verweigert dem HOM-Dienstkonto den Schreibzugriff (HTTP '+resp.status+').':
      'Paperless verweigert den Lesezugriff. Archivberechtigungen prüfen.',502);
    if(resp.status===404)throw error('Dokument im Archiv nicht gefunden.',404);
    if(!resp.ok)throw error(method!=='GET'?'Paperless hat die Änderung abgelehnt (HTTP '+resp.status+').':'Paperless lieferte einen Fehler.',502);
    return resp;
  }
  async function limited(resp,max){
    const reader=resp.body?.getReader();
    if(!reader)throw error('Leere Antwort des Dokumentenarchivs.',502);
    let size=0;const chunks=[];
    try{
      for(;;){
        const {done,value}=await reader.read();if(done)break;
        size+=value.byteLength;
        if(size>max){await reader.cancel().catch(()=>{});throw error('Die Antwort des Dokumentenarchivs ist zu groß.',502);}
        chunks.push(Buffer.from(value));
      }
    }finally{reader.releaseLock();}
    return Buffer.concat(chunks);
  }
  async function json(path,params,patch){
    const resp=await request(path,params,patch);
    try{return JSON.parse((await limited(resp,2*1024*1024)).toString('utf8'));}
    catch(e){if(e?.status)throw e;throw error('Ungültige Antwort des Dokumentenarchivs.',502);}
  }
  function allowed(doc){
    const tags=Array.isArray(doc?.tags)?doc.tags.map(Number):[];
    return tags.includes(release[0])&&tags.some(id=>categorySet.has(id))&&Number.isSafeInteger(Number(doc?.id));
  }
  function publicDocument(doc){
    return {id:Number(doc.id),title:String(doc.title||'Dokument').slice(0,180),
      created:String(doc.created||'').slice(0,10),source:'paperless'};
  }
  async function search(q=''){
    requireReady();
    const query=String(q||'').trim();
    if(query.length>100)throw error('Suchbegriff zu lang.');
    // Filter auch serverseitig durchsetzen. Die API-Abfrage ist nur ein zusätzlicher Filter.
    const answer=await json('/api/documents/',{page_size:50,tags__id__all:release[0],...(query?{query}:{})});
    if(!Array.isArray(answer.results))throw error('Unerwartete Dokumentenliste.',502);
    return answer.results.filter(allowed).slice(0,30).map(publicDocument);
  }
  async function document(id){
    const documentId=positiveId(id);
    const doc=await json('/api/documents/'+documentId+'/');
    if(Number(doc.id)!==documentId||!allowed(doc))throw error('Dieses Dokument ist nicht für HOM freigegeben.',403);
    return publicDocument(doc);
  }
  async function preview(id){
    const safe=await document(id);
    return readPreview(safe.id);
  }
  async function workflowPreview(doc){
    if(!workflowAllowed(doc))throw error('Dokument nicht für den HOM-Posteingang freigegeben.',403);
    return readPreview(doc.id);
  }
  async function readPreview(id){
    const response=await request('/api/documents/'+positiveId(id)+'/preview/');
    const type=(response.headers.get('content-type')||'').split(';')[0].trim().toLowerCase();
    if(type!=='application/pdf')throw error('Die Paperless-Vorschau ist kein PDF.',502);
    const len=Number(response.headers.get('content-length')||0);
    if(len>16*1024*1024)throw error('Die Paperless-Vorschau ist zu groß.',502);
    const data=await limited(response,16*1024*1024);
    if(data.subarray(0,5).toString()!=='%PDF-')throw error('Ungültige PDF-Vorschau.',502);
    return data;
  }
  async function privateProbe(id){
    requireReady();
    const docId=positiveId(id);
    let resp;
    try{
      resp=await send(pathUrl('/api/documents/'+docId+'/'),{
        headers:{Authorization:'Token '+token,Accept:'application/json'},
        redirect:'error',signal:AbortSignal.timeout(8000)
      });
    }catch{throw error('Paperless ist nicht erreichbar.',502);}
    try{
      if(resp.status===403||resp.status===404)return {denied:true};
      if(resp.status===200)return {denied:false};
      throw error('Berechtigungsprüfung fehlgeschlagen.',502);
    }finally{await resp.body?.cancel().catch(()=>{});}
  }
  function workflowScope(){
    if(!ready||workflowTag.length!==1||workflowTag[0]===release[0])return null;
    return crypto.createHash('sha256').update(JSON.stringify([base.origin,release[0],workflowTag[0]])).digest('hex');
  }
  function workflowAllowed(doc){
    const tags=Array.isArray(doc?.tags)?doc.tags.map(Number):[];
    return Boolean(workflowScope()&&(readableWorkflow||tags.includes(release[0])&&tags.includes(workflowTag[0]))&&
      Number.isSafeInteger(Number(doc?.id))&&Number(doc.id)>0);
  }
  async function* pages(path,params){
    for(let page=1;;page++){
      const result=await json(path,{...params,ordering:'id',page_size:100,page});
      if(!Array.isArray(result?.results)||!(result.next===null||typeof result.next==='string'))
        throw error('Unerwartete Liste aus dem Dokumentenarchiv.',502);
      yield* result.results;
      if(!result.next)return;
    }
  }
  async function memberDocumentIds(username){
    if(!workflowScope())throw error('Paperless-Posteingang noch nicht eingerichtet.',503);
    const tagIds=new Set();
    for await(const tag of pages('/api/tags/',{fields:'id,name',name__iexact:username})){
      if(typeof tag.name==='string'&&tag.name.toLowerCase()===username.toLowerCase()&&Number.isSafeInteger(tag.id)&&tag.id>0)
        tagIds.add(tag.id);
    }
    if(tagIds.size!==1)return [];
    const [tagId]=tagIds;
    const ids=[];
    for await(const doc of pages('/api/documents/',{fields:'id,tags',tags__id__all:tagId})){
      if(workflowAllowed(doc)&&Array.isArray(doc.tags)&&doc.tags.includes(tagId))ids.push(Number(doc.id));
    }
    return ids;
  }
  async function workflowPage(page,newestFirst=false){
    if(!workflowScope())throw error('Paperless-Posteingang noch nicht eingerichtet.',503);
    const answer=await json('/api/documents/',{
      page,page_size:readableWorkflow?100:25,ordering:newestFirst?'-id':'id',
      ...(readableWorkflow?{}:{tags__id__all:[release[0],workflowTag[0]].join(',')}),
      fields:'id,title,modified,tags,created,correspondent,document_type,original_file_name,archived_file_name'
    });
    if(!Array.isArray(answer.results)||!(answer.next===null||typeof answer.next==='string'))
      throw error('Unerwartete Dokumentenliste des Posteingangs.',502);
    return {next:Boolean(answer.next),documents:answer.results.filter(workflowAllowed).map(doc=>({
      ...publicDocument(doc),...workflowMetadata(doc),modified:String(doc.modified||'')
    }))};
  }
  function workflowMetadata(doc){
    return {correspondent:doc.correspondent??null,document_type:doc.document_type??null,
      has_file:Boolean(doc.original_file_name||doc.archived_file_name)};
  }
  function workflowDetails(doc,documentId){
    if(Number(doc.id)!==documentId||!workflowAllowed(doc))throw error('Dokument nicht für den HOM-Posteingang freigegeben.',403);
    return {
      ...publicDocument(doc),modified:String(doc.modified||''),content:typeof doc.content==='string'?doc.content:'',
      tags:Array.isArray(doc.tags)?doc.tags.map(Number):[],
      owner:Number.isSafeInteger(doc.owner)?doc.owner:null,
      ...workflowMetadata(doc),
      url:new URL('/documents/'+documentId+'/details',browserBase||base).href
    };
  }
  async function workflowDocument(id){
    const documentId=positiveId(id);
    return workflowDetails(await json('/api/documents/'+documentId+'/'),documentId);
  }
  async function routingOwners(){
    const result=[];
    for await(const user of pages('/api/users/',{page_size:50})){
      if(Number.isSafeInteger(user.id)&&user.id>0&&typeof user.username==='string'&&user.is_active!==false)
        result.push({id:user.id,name:user.username});
    }
    return result;
  }
  function originalChecksum(doc){
    const version=doc.versions?.[0];
    const checksum=String(version?.checksum||'').toLowerCase();
    return workflowAllowed(doc)&&doc.root_document===null&&doc.versions?.length===1&&
      version?.is_root===true&&Number(version.id)===Number(doc.id)&&/^([a-f0-9]{32}|[a-f0-9]{64})$/.test(checksum)
      ?checksum:null;
  }
  // Read-only suggestions. These matches never enter the checksum-based trash plan.
  async function similarScans(){
    if(!workflowScope())throw error('Paperless-Posteingang noch nicht eingerichtet.',503);
    const buckets=new Map(),pairs=[],seen=new Set();
    let scanned=0,eligible=0;
    for(let page=1;page<=10;page++){
      const result=await json('/api/documents/',{page,page_size:50,ordering:'-id',fields:'id,tags,title,content',
        ...(readableWorkflow?{}:{tags__id__all:[release[0],workflowTag[0]].join(',')})});
      if(!Array.isArray(result.results))throw error('Unerwartete Dokumentenliste.',502);
      for(const doc of result.results){
        const id=Number(doc.id);
        if(!workflowAllowed(doc)||seen.has(id))continue;
        seen.add(id);
        scanned++;
        const words=String(doc.content||'').slice(0,20000).normalize('NFKC').toLowerCase().match(/[\p{L}\d]+/gu)||[];
        if(words.length<35)continue;
        const grams=new Set();
        for(let i=2;i<words.length;i++)grams.add(words.slice(i-2,i+1).join(' '));
        if(grams.size<25)continue;
        eligible++;
        const item={id,title:String(doc.title||'').slice(0,180),url:new URL('/documents/'+id+'/details',browserBase||base).href};
        // Require matching numbers to distinguish otherwise identical invoice templates.
        const key=crypto.createHash('sha256').update(words.filter(w=>/\d/.test(w)).join('|')).digest('hex');
        const bucket=buckets.get(key)||[];
        for(const prior of bucket){
          if(Math.min(grams.size,prior.grams.size)<0.85*Math.max(grams.size,prior.grams.size))continue;
          let common=0;
          for(const gram of grams)if(prior.grams.has(gram))common++;
          const similarity=2*common/(grams.size+prior.grams.size);
          if(similarity>=0.90){
            pairs.push({documents:[prior.item,item],percent:Math.round(similarity*100)});
            break;
          }
        }
        bucket.push({grams,item});
        buckets.set(key,bucket);
        if(pairs.length>=30)return {pairs,scanned,eligible,limited:true};
      }
      if(!result.next)return {pairs,scanned,eligible,limited:false};
    }
    return {pairs,scanned,eligible,limited:true};
  }
  async function duplicatePreview(hasHomLink=()=>false,limit=20){
    if(!workflowScope())throw error('Paperless-Posteingang noch nicht eingerichtet.',503);
    const groups=new Map();
    const seen=new Set();
    const fields='id,title,created,modified,tags,correspondent,document_type,custom_fields,notes,root_document,versions';
    for await(const doc of pages('/api/documents/',{fields,has_duplicates:true,
      ...(readableWorkflow?{}:{tags__id__all:[release[0],workflowTag[0]].join(',')})})){
      const checksum=originalChecksum(doc);
      const id=Number(doc.id);
      if(!checksum||seen.has(id))continue;
      seen.add(id);
      const tags=Array.isArray(doc.tags)?doc.tags.length:0;
      const notes=Array.isArray(doc.notes)?doc.notes.length:0;
      const custom=Array.isArray(doc.custom_fields)?doc.custom_fields.length:0;
      const linked=Boolean(hasHomLink(id));
      const metadata=tags+custom+Number(doc.correspondent!=null)+Number(doc.document_type!=null);
      const item={...publicDocument(doc),modified:String(doc.modified||''),url:new URL('/documents/'+id+'/details',browserBase||base).href,linked,notes,metadata};
      const group=groups.get(checksum)||[];
      group.push(item);
      groups.set(checksum,group);
    }
    return [...groups.values()].filter(items=>items.length>1).slice(0,limit).map(items=>{
      items.sort((a,b)=>Number(b.linked)-Number(a.linked)||b.notes-a.notes||b.metadata-a.metadata||a.id-b.id);
      const [best,second]=items;
      const reason=best.linked!==second.linked?'In HOM verknüpft':
        best.notes!==second.notes?'Mehr Paperless-Notizen':best.metadata!==second.metadata?
          'Mehr gepflegte Paperless-Metadaten':'Gleichstand: zuerst in Paperless erfasste ID';
      return {keep_id:best.id,reason,documents:items};
    });
  }
  let trashInProgress=false;
  async function trashDuplicates(input,hasHomLink,verifyCopy){
    if(!duplicateTrashEnabled)throw error('Papierkorb-Freigabe ist auf dem Server nicht eingerichtet.',403);
    if(input?.confirm!=='paperless-trash'||!Array.isArray(input.groups)||!input.groups.length||input.groups.length>20)
      throw error('Die Papierkorb-Auswahl muss separat bestätigt werden.');
    if(trashInProgress)throw error('Eine Papierkorb-Aktion läuft bereits.',409);
    const seen=new Set(), plan=[];
    for(const group of input.groups){
      if(!Array.isArray(group?.documents)||group.documents.length<2||group.documents.length>50)
        throw error('Ungültige Duplikatgruppe.');
      const keep=positiveId(group.keep_id);
      const documents=group.documents.map(doc=>{
        const id=positiveId(doc?.id);
        if(seen.has(id)||typeof doc.modified!=='string'||!Number.isFinite(Date.parse(doc.modified)))
          throw error('Ungültiger Stand der Duplikatgruppe. Vorschau neu laden.');
        seen.add(id);
        return {id,modified:doc.modified};
      });
      if(!documents.some(doc=>doc.id===keep)||seen.size>100)throw error('Ungültige Behalten-Auswahl oder zu viele Dokumente.');
      plan.push({keep,documents});
    }
    trashInProgress=true;
    try{
      async function validate(entry){
        const doc=await json('/api/documents/'+entry.id+'/',{fields:'id,modified,tags,root_document,versions'});
        const checksum=originalChecksum(doc);
        if(Number(doc.id)!==entry.id||doc.modified!==entry.modified||!checksum)
          throw error('Paperless-Dokumente haben sich geändert. Vorschau neu laden.',409);
        return checksum;
      }
      async function check(keep,candidate){
        if(hasHomLink(candidate.id))throw error('Eine vorgemerkte Kopie ist in HOM verknüpft.',409);
        const [kept,copy]=await Promise.all([validate(keep),validate(candidate)]);
        if(kept!==copy||hasHomLink(candidate.id))throw error('Die Kopie erfüllt die Papierkorb-Bedingungen nicht mehr.',409);
      }
      const operations=plan.flatMap(group=>{
        const keep=group.documents.find(doc=>doc.id===group.keep);
        return group.documents.filter(doc=>doc.id!==group.keep).map(candidate=>({keep,candidate}));
      });
      for(const {keep,candidate} of operations)await check(keep,candidate);
      const moved=[];
      for(const {keep,candidate} of operations){
        try{
          if(verifyCopy&&!await verifyCopy(keep,candidate))
            return {moved,unconfirmed:null,not_attempted:operations.length-moved.length};
          await check(keep,candidate);
          const response=await request('/api/documents/'+candidate.id+'/',undefined,undefined,'DELETE');
          if(response.status!==204)throw error('Paperless hat die Verschiebung nicht bestätigt.',502);
          moved.push(candidate.id);
        }catch{
          return {moved,unconfirmed:candidate.id,not_attempted:operations.length-moved.length-1};
        }
      }
      return {moved,unconfirmed:null,not_attempted:0};
    }finally{trashInProgress=false;}
  }
  // Nicht relevante Dokumente: gleicher Schreibzugriff wie bei Duplikaten. Mit HOM_PAPERLESS_IRRELEVANT_TRASH=0 abschaltbar.
  const irrelevantTrashEnabled=duplicateTrashEnabled&&config.HOM_PAPERLESS_IRRELEVANT_TRASH!=='0';
  async function trashDocument(id){
    if(!irrelevantTrashEnabled)throw error('Papierkorb-Freigabe ist auf dem Server nicht eingerichtet.',403);
    const response=await request('/api/documents/'+positiveId(id)+'/',undefined,undefined,'DELETE');
    if(response.status!==204)throw error('Paperless hat die Verschiebung in den Papierkorb nicht bestätigt.',502);
  }
  async function restoreDocument(id){
    if(!irrelevantTrashEnabled)throw error('Papierkorb-Freigabe ist auf dem Server nicht eingerichtet.',403);
    await request('/api/trash/',undefined,{documents:[positiveId(id)],action:'restore'},'POST');
  }
  const protectedTag=id=>[...release,...categories,...workflowTag,...invoiceTags].includes(id);
  async function autoTrashDuplicates(hasHomLink,mayContinue,onMoved=()=>{},onProgress=()=>{},merge={ids:[],users:[]}){
    const mergeable=new Set(merge.ids.filter(id=>!protectedTag(id)));
    if(!automaticDuplicateTrash||!mayContinue())return [];
    const groups=await duplicatePreview(hasHomLink,Infinity);
    const moved=[];
    const progress={total:groups.reduce((n,g)=>n+g.documents.length-1,0),checked:0,moved:0,skipped:0};
    onProgress({...progress});
    function checked(didMove,reason='changed'){
      progress.checked++;
      progress[didMove?'moved':'skipped']++;
      if(!didMove)progress.reasons={...progress.reasons,[reason]:(progress.reasons?.[reason]||0)+1};
      onProgress({...progress});
    }
    async function originalHash(id){
      const response=await request('/api/documents/'+id+'/download/',{original:true});
      return crypto.createHash('sha256').update(await limited(response,64*1024*1024)).digest('hex');
    }
    function comparison(doc,ignoreTags=false){
      const title=String(doc.title||'').replace(new RegExp('-'+Number(doc.id)+'(?=_[A-Z]{2}$)'),'');
      return JSON.stringify([title,doc.created,doc.correspondent,doc.document_type,doc.storage_path,doc.owner,
        doc.is_shared_by_requester,ignoreTags?null:[...doc.tags].sort((a,b)=>a-b),doc.permissions??null,doc.original_file_name,doc.mime_type]);
    }
    async function sameMetadata(keep,copy,allowMerge=false){
      const [a,b]=await Promise.all([keep,copy].map(entry=>json('/api/documents/'+entry.id+'/',{full_perms:true})));
      const safe=a.id===keep.id&&b.id===copy.id&&a.modified===keep.modified&&b.modified===copy.modified&&a.deleted_at===null&&b.deleted_at===null&&
        a.user_can_change!==false&&b.user_can_change!==false&&b.is_shared_by_requester!==true&&
        Array.isArray(a.tags)&&Array.isArray(b.tags)&&Array.isArray(b.notes)&&!b.notes.length&&
        Array.isArray(b.custom_fields)&&!b.custom_fields.length&&b.archive_serial_number===null&&
        originalChecksum(a)&&originalChecksum(a)===originalChecksum(b)&&comparison(a,true)===comparison(b,true);
      if(!safe)return false;
      if(comparison(a)===comparison(b))return true;
      if(!allowMerge||!mergeable.size||!a.permissions||!b.permissions||a.owner===undefined||
         a.user_can_change!==true||b.user_can_change!==true||a.is_shared_by_requester!==false||
         !Array.isArray(a.notes)||a.notes.length||!Array.isArray(a.custom_fields)||a.custom_fields.length||a.archive_serial_number!==null)return false;
      const union=[...new Set([...a.tags,...b.tags])].sort((x,y)=>x-y);
      const differences=union.filter(id=>!a.tags.includes(id)||!b.tags.includes(id));
      if(!differences.length||differences.some(id=>!mergeable.has(id)))return false;
      return {union,differences,changed:a.tags.length!==union.length,metadata:comparison(a,true)};
    }
    async function combine(keep,copy,plan){
      for(const id of plan.differences){
        const tag=await json('/api/tags/'+id+'/');
        if(tag.id!==id||typeof tag.name!=='string'||tag.is_inbox_tag!==false||merge.users.includes(tag.name.toLowerCase()))return false;
      }
      const current=await sameMetadata(keep,copy,true);
      if(!current||JSON.stringify(current)!==JSON.stringify(plan)||hasHomLink(keep.id)||hasHomLink(copy.id)||!mayContinue())return false;
      if(plan.changed){
        const patched=await json('/api/documents/'+keep.id+'/',undefined,{tags:plan.union});
        if(patched.id!==keep.id||!Number.isFinite(Date.parse(patched.modified)))return false;
        keep.modified=patched.modified;
        progress.merged=(progress.merged||0)+1;
      }
      const refreshed=await sameMetadata(keep,copy,true);
      return refreshed&&refreshed.changed===false&&refreshed.metadata===plan.metadata&&
        JSON.stringify(refreshed.union)===JSON.stringify(plan.union)?refreshed:false;
    }
    for(const group of groups){
      const keep=group.documents.find(doc=>doc.id===group.keep_id);
      let keepHash;
      for(const copy of group.documents){
        if(moved.length>=20||!mayContinue())return moved;
        if(copy.id===keep.id)continue;
        if(copy.notes){checked(false,'notes');continue;}
        if(hasHomLink(copy.id)){checked(false,'linked');continue;}
        let plan=await sameMetadata(keep,copy,true);
        if(!plan){checked(false,'metadata');continue;}
        keepHash??=await originalHash(keep.id);
        if(keepHash!==await originalHash(copy.id)){checked(false,'different');continue;}
        if(plan!==true){
          plan=await combine(keep,copy,plan);
          if(!plan||hasHomLink(keep.id)||!mayContinue()){checked(false,'metadata');continue;}
          if(keepHash!==await originalHash(keep.id)||keepHash!==await originalHash(copy.id)){checked(false,'different');continue;}
        }
        const result=await trashDuplicates({confirm:'paperless-trash',groups:[{keep_id:keep.id,documents:[keep,copy]}]},hasHomLink,
          async()=>mayContinue()&&(plan===true?await sameMetadata(keep,copy):
            !hasHomLink(keep.id)&&JSON.stringify(await sameMetadata(keep,copy,true))===JSON.stringify(plan)));
        if(result.unconfirmed)throw error('Papierkorb-Verschiebung unbestätigt: '+result.unconfirmed+'.',502);
        if(result.moved.length){
          await json('/api/documents/'+keep.id+'/');
          const entry={keep_id:keep.id,copy_id:copy.id};
          moved.push(entry);
          onMoved(entry);
        }
        checked(result.moved.length>0);
      }
    }
    return moved;
  }
  async function applyInvoiceMetadata(doc,data,stillCurrent,{requireExistingType=false}={}){
    if(!writeTitles) return {...doc,naming_note:'Automatische Titeländerung ist deaktiviert.'};
    if(!canName(doc)) return {...doc,naming_note:'Paperless-Dokument ist für die Rückschreibung nicht freigegeben.'};
    if(requireExistingType&&doc.document_type!==invoiceType[0]||!data.sender||!data.invoice_date||!data.invoice_number)
      return {...doc,naming_note:'Für den Rechnungstitel fehlen eindeutig belegte Angaben.'};
    const patch={};
    const title=makeTitle(data.invoice_date,'Rechnung',data.sender,data.invoice_number);
    if(doc.title!==title) patch.title=title;
    if(writeInvoiceMetadata&&doc.created!==data.invoice_date) patch.created=data.invoice_date;
    if(writeInvoiceMetadata&&!doc.document_type) patch.document_type=invoiceType[0];
    if(writeInvoiceMetadata&&invoiceTags.some(tag=>!doc.tags.includes(tag))) patch.tags=[...new Set([...doc.tags,...invoiceTags])];
    if(writeInvoiceMetadata&&!doc.correspondent){
      try{
        const list=await json('/api/correspondents/',{name__iexact:data.sender,page_size:2});
        const matches=list.results?.filter(item=>item.name?.toLowerCase()===data.sender.toLowerCase());
        if(!list.next&&matches?.length===1) patch.correspondent=positiveId(matches[0].id,'Korrespondent');
      }catch(err){
        if(!err.status) throw err;
      }
    }
    if(!Object.keys(patch).length) return {...doc,naming_note:'Titel und Rechnungsmetadaten sind bereits aktuell.'};
    const result=await patchDocument(doc,patch,stillCurrent);
    if(result?.metadata_error&&result.title===doc.title&&patch.title&&Object.keys(patch).length>1){
      const fallback=await patchDocument(doc,{title:patch.title},stillCurrent);
      if(fallback&&!fallback.metadata_error) return {...fallback,metadata_partial:true,
        naming_note:'Titel gespeichert. Weitere Rechnungsmetadaten konnten nicht übernommen werden.'};
      return fallback;
    }
    return result;
  }
  function canName(doc){
    return workflowAllowed(doc)&&(doc.tags.includes(release[0])||doc.tags.includes(workflowTag[0]));
  }
  function makeTitle(date,type,sender,reference){
    const fields={date,type,sender,reference};
    return titleTemplate.replace(/\{(date|type|sender|reference)\}/g,(_,key)=>fields[key]||'')
      .replace(/\s+/g,' ').trim().slice(0,180);
  }
  async function applyDocumentTitle(doc,data,type,stillCurrent){
    if(!writeTitles) return {...doc,naming_note:'Automatische Titeländerung ist deaktiviert.'};
    if(!canName(doc)) return {...doc,naming_note:'Paperless-Dokument ist für die Rückschreibung nicht freigegeben.'};
    if(!type||!data.sender||!data.subject||!doc.created||data.type==='other')
      return {...doc,naming_note:'Absender, Dokumenttyp, Datum oder belegter Betreff fehlt.'};
    const title=makeTitle(doc.created,type,data.sender,data.subject);
    if(!title||title===doc.title) return {...doc,naming_note:'Titel ist bereits aktuell.'};
    return patchDocument(doc,{title},stillCurrent);
  }
  async function patchDocument(doc,patch,stillCurrent){
    const latest=await workflowDocument(doc.id);
    if(latest.modified!==doc.modified||latest.content!==doc.content||!stillCurrent()) return null;
    try {
      const response=await json('/api/documents/'+doc.id+'/',undefined,patch);
      const saved=workflowDetails(response,doc.id);
      const unconfirmed=Object.keys(patch).filter(field=>field==='tags'?
        patch.tags.some(tag=>!saved.tags.includes(tag)):saved[field]!==patch[field]);
      return unconfirmed.length?{...saved,metadata_error:true,
        ...(unconfirmed.length<Object.keys(patch).length?{metadata_partial:true}:{}),
        naming_note:'Paperless hat nicht alle angeforderten Metadaten bestätigt.'}:saved;
    } catch(err) {
      if(!err.status) throw err;
      return {...doc,metadata_error:true,naming_note:'Paperless konnte die Titeländerung nicht bestätigen ('+err.message+')'};
    }
  }
  return {expenseAllowed:allowed,protectedTag,status,fingerprint,search,document,preview,privateProbe,workflowScope,workflowPage,workflowDocument,workflowPreview,routingOwners,similarScans,duplicatePreview,duplicateTrashEnabled,automaticDuplicateTrash,autoTrashDuplicates,trashDuplicates,irrelevantTrashEnabled,trashDocument,restoreDocument,memberDocumentIds,readableWorkflow,applyInvoiceMetadata,applyDocumentTitle};
}
module.exports={createClient,positiveId,PRIVATE_HOST};
