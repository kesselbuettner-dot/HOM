'use strict';

const {createHash,randomUUID}=require('node:crypto');
const {createGarlic,analyzeDocument,isoDate,types,kinds,defaultPrompts}=require('./garlic');
const {positiveId}=require('./paperless');
const {parseDraft}=require('./post-correspondence');

const statuses=['open','progress','waiting','done'];
const priorities=['low','normal','high'];
const documentScope=' FROM post_documents d WHERE scope=? AND visible=1 AND ';
const newestUpdated=' ORDER BY updated DESC,id DESC';
const cancellationEligible="COALESCE(json_extract(d.analysis,'$.type'),'')<>'invoice'";
const filters={
  new:"review IN ('queued','running')",
  review:"review IN ('manual','failed')",
  open:"EXISTS (SELECT 1 FROM post_tasks t WHERE t.document_id=d.id AND t.scope=d.scope AND t.status<>'done')",
  payments:"review='passed' AND payment IS NOT NULL AND paid_at IS NULL",
  deadlines:"(EXISTS (SELECT 1 FROM post_tasks t WHERE t.document_id=d.id AND t.scope=d.scope AND t.status<>'done' AND t.due IS NOT NULL) OR ("+cancellationEligible+" AND json_extract(d.analysis,'$.cancellation.due') IS NOT NULL) OR json_array_length(d.analysis,'$.section_deadlines')>0)",
  cancellations:cancellationEligible+" AND json_extract(d.analysis,'$.cancellation.priority') IS NOT NULL",
  done:"EXISTS (SELECT 1 FROM post_tasks t WHERE t.document_id=d.id AND t.scope=d.scope AND t.status='done')",
  all:'1=1'
};
filters.actionable='('+filters.open+' OR '+filters.payments+" OR json_array_length(d.analysis,'$.proposals')>0"+
  " OR (review='passed' AND "+cancellationEligible+" AND (json_extract(analysis,'$.cancellation.due') IS NOT NULL OR "+
  "json_extract(analysis,'$.cancellation.draft_recommended')=1) AND NOT EXISTS "+
  "(SELECT 1 FROM post_tasks t WHERE t.scope=d.scope AND t.document_id=d.id AND t.kind='cancel' AND t.status='done')))";
const today=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Berlin',year:'numeric',month:'2-digit',day:'2-digit'}).format();
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const error=(message,status=400)=>Object.assign(new Error(message),{status});
const isoNow=()=>new Date().toISOString();
function documentMailContacts(content,sender) {
  const matches=new Map();
  const lines=String(content||'').split(/\r?\n/);
  const origin=String(sender||'').toLowerCase().match(/[a-zäöü]{4,}/g)||[];
  for (const line of lines) {
    for (const hit of line.matchAll(/\b[a-z0-9][a-z0-9._%+-]*@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,24}\b/gi)) {
      const email=hit[0].toLowerCase();
      if (email.length>254||/\.\.|^(?:no[.-]?reply|do[.-]?not[.-]?reply)@/i.test(email)) continue;
      const domain=email.split('@')[1].replace(/[^a-zäöü]/g,'');
      const strong=origin.some(word=>domain.includes(word))||/\b(?:e[ -]?mail|kontakt|service)\b/i.test(line);
      const previous=matches.get(email)||false;
      matches.set(email,previous||strong);
    }
  }
  const emails=[...matches.keys()];
  const strong=emails.filter(email=>matches.get(email));
  return {options:emails.slice(0,20),suggested:strong.length===1?strong[0]:null};
}

function archiveState(doc) {
  if (!doc.title||doc.title==='Dokument'||!isoDate(doc.created)||!doc.correspondent||!doc.document_type) return 'present';
  return doc.has_file?'complete':'metadata';
}

function createWorkflow({db,atomic,paperless,approved,correspondence,config=process.env,garlic=createGarlic(config),automaticOverride}) {
  db.exec(
    "CREATE TABLE IF NOT EXISTS post_documents ("+
    "scope TEXT NOT NULL, id INTEGER NOT NULL, title TEXT NOT NULL, modified TEXT NOT NULL, visible INTEGER NOT NULL DEFAULT 1, "+
    "review TEXT NOT NULL DEFAULT 'queued', archive TEXT NOT NULL DEFAULT 'present', analysis TEXT, payment TEXT, paid_at TEXT, "+
    "digest TEXT, attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0, lease TEXT, lease_until INTEGER, "+
    "issue TEXT, updated TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY (scope,id));"+
    "CREATE INDEX IF NOT EXISTS post_queue ON post_documents(scope,visible,review,retry_at,id);"+
    "CREATE TABLE IF NOT EXISTS post_tasks ("+
    "id INTEGER PRIMARY KEY, scope TEXT NOT NULL, document_id INTEGER NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, "+
    "description TEXT NOT NULL, priority TEXT NOT NULL, due TEXT, status TEXT NOT NULL DEFAULT 'open', custom INTEGER NOT NULL DEFAULT 0, "+
    "FOREIGN KEY(scope,document_id) REFERENCES post_documents(scope,id), UNIQUE(scope,document_id,kind));"+
    "CREATE TABLE IF NOT EXISTS post_events ("+
    "id INTEGER PRIMARY KEY, scope TEXT NOT NULL, document_id INTEGER NOT NULL, actor TEXT NOT NULL, "+
    "event TEXT NOT NULL, detail TEXT, at TEXT NOT NULL, FOREIGN KEY(scope,document_id) REFERENCES post_documents(scope,id));"+
    "CREATE INDEX IF NOT EXISTS post_event_document ON post_events(scope,document_id,id);"
  );
  if (!db.prepare("PRAGMA table_info(post_documents)").all().some(column=>column.name==='paperless_type'))
    db.exec('ALTER TABLE post_documents ADD COLUMN paperless_type INTEGER');
  if (!db.prepare("PRAGMA table_info(post_tasks)").all().some(column=>column.name==='details'))
    db.exec('ALTER TABLE post_tasks ADD COLUMN details TEXT');
  db.exec('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS post_analysis_parts(scope TEXT NOT NULL,document_id INTEGER NOT NULL,cache_key TEXT NOT NULL,part INTEGER NOT NULL,result TEXT NOT NULL,PRIMARY KEY(scope,document_id,cache_key,part))');
  const initiallyEnabled=config.HOM_POST_ENABLED==='1';
  let enabled=initiallyEnabled||automaticOverride!==undefined;
  let automatic=automaticOverride??initiallyEnabled;
  const intervalRaw=Number(config.HOM_POST_INTERVAL_SECONDS||60);
  const interval=Number.isFinite(intervalRaw)?Math.min(3600,Math.max(15,intervalRaw))*1000:60000;
  let current=null;
  let lastSync=null;
  let lastDiscoveryAt=0;
  let lastFullDiscoveryAt=0;
  let lastError=null;
  let timer,backlogTimer;
  let progress=null,progressScope=null;
  function processingProgress(){
    const s=scope();
    if(!s||!approved())return null;
    if(progressScope!==s){
      const saved=db.prepare('SELECT value FROM settings WHERE key=?').get('post_progress_'+s);
      progress=saved?JSON.parse(saved.value):{checked:0,reused:0,analyzed:0,errors:0,stage:'Noch kein Abgleich',document_id:null,updated_at:null};
      progressScope=s;
    }
    return progress;
  }
  function track(kind,id,stage){
    const state=processingProgress();if(!state)return;
    if(kind){state[kind]++;if(kind!=='errors')state.checked++;}
    state.document_id=id;state.stage=stage;state.updated_at=isoNow();
    db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run('post_progress_'+progressScope,JSON.stringify(state));
  }

  function scope() { return paperless.workflowScope(); }
  function ready() { return Boolean(enabled&&scope()&&approved()&&garlic.ready); }
  function requireAccess() {
    if (!enabled||!scope()) throw error('Der Dokumentenworkflow ist noch nicht eingerichtet.',503);
    if (!approved()) throw error('Die Paperless-Freigabe muss zuerst in den Hauseinstellungen geprüft werden.',403);
    return scope();
  }

  function event(s,id,actor,name,detail=null) {
    db.prepare('INSERT INTO post_events(scope,document_id,actor,event,detail,at) VALUES(?,?,?,?,?,?)')
      .run(s,id,actor,name,detail,isoNow());
  }

  function prompts() {
    const row=db.prepare("SELECT value FROM settings WHERE key='post_prompts'").get();
    return {...defaultPrompts,...(row?JSON.parse(row.value):{})};
  }

  function savePrompts(value) {
    requireAccess();
    if (!value||typeof value!=='object'||Array.isArray(value)) throw error('Ungültige Prüfanweisungen.');
    const out={};
    for (const key of Object.keys(defaultPrompts)) {
      if (typeof value[key]!=='string'||!value[key].trim()||value[key].length>500)
        throw error('Jede Prüfanweisung muss 1 bis 500 Zeichen umfassen.');
      out[key]=value[key].trim();
    }
    db.prepare("INSERT INTO settings(key,value) VALUES('post_prompts',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(JSON.stringify(out));
    return out;
  }

  async function discover(s,full) {
    const found=new Map();
    for (let page=1;;page++) {
      const result=await paperless.workflowPage(page,!full);
      for (const doc of result.documents) found.set(doc.id,doc);
      if (!full||!result.next) break;
      if (page>=4000) throw error('Paperless liefert zu viele Seiten für einen Abgleich.',502);
    }
    if (!approved()||scope()!==s) return;
    atomic(()=>{
      const known=db.prepare('SELECT id,modified,visible,paperless_type FROM post_documents WHERE scope=?').all(s);
      const prior=new Map(known.map(doc=>[doc.id,doc]));
      const insert=db.prepare('INSERT INTO post_documents(scope,id,title,modified,archive,paperless_type) VALUES(?,?,?,?,?,?)');
      const setType=db.prepare('UPDATE post_documents SET paperless_type=? WHERE scope=? AND id=?');
      const update=db.prepare(
        "UPDATE post_documents SET visible=1,title=?,modified=?,archive=?,review='queued',attempts=0,retry_at=0,lease=NULL,lease_until=NULL,updated=? WHERE scope=? AND id=?"
      );
      for (const doc of found.values()) {
        const previous=prior.get(doc.id);
        if (!previous) {
          insert.run(s,doc.id,doc.title,doc.modified,archiveState(doc),doc.document_type);
          event(s,doc.id,'HOME','discovered');
        } else if (!previous.visible||previous.modified!==doc.modified) {
          update.run(doc.title,doc.modified,archiveState(doc),isoNow(),s,doc.id);
          event(s,doc.id,'HOME','queued_change');
        }
        if (previous&&previous.paperless_type!==doc.document_type) setType.run(doc.document_type,s,doc.id);
      }
      for (const doc of known) if (full&&doc.visible&&!found.has(doc.id)) {
        db.prepare('UPDATE post_documents SET visible=0,lease=NULL,lease_until=NULL WHERE scope=? AND id=?').run(s,doc.id);
        event(s,doc.id,'HOME','access_removed');
      }
    });
  }

  function take(s) {
    return atomic(()=>{
      const now=Date.now();
      const row=db.prepare(
        "SELECT * FROM post_documents WHERE scope=? AND visible=1 AND "+
        "((review='queued' AND retry_at<=?) OR (review='running' AND lease_until<=?)) ORDER BY id DESC LIMIT 1"
      ).get(s,now,now);
      if (!row) return null;
      row.lease=randomUUID();
      db.prepare("UPDATE post_documents SET review='running',lease=?,lease_until=?,updated=? WHERE scope=? AND id=?")
        .run(row.lease,now+600000,isoNow(),s,row.id);
      event(s,row.id,'HOME','started');
      return row;
    });
  }

  function finish(row,fn) {
    return atomic(()=>{
      const active=db.prepare('SELECT lease,visible FROM post_documents WHERE scope=? AND id=?').get(row.scope,row.id);
      if (!approved()||scope()!==row.scope||!active?.visible||active.lease!==row.lease) return;
      fn();
    });
  }

  function setResult(row,review,archive,issue,digest,analysis,payment) {
    db.prepare(
      'UPDATE post_documents SET review=?,archive=?,issue=?,digest=?,analysis=?,payment=?,attempts=0,retry_at=0,lease=NULL,lease_until=NULL,updated=? WHERE scope=? AND id=?'
    ).run(review,archive,issue,digest,analysis,payment,isoNow(),row.scope,row.id);
  }

  function saveResult(row,doc,digest,result) {
    const s=row.scope;
    const issues=result.issues.slice();
    const tasks=db.prepare('SELECT * FROM post_tasks WHERE scope=? AND document_id=?').all(s,row.id);
    const expected=new Map(result.actions.map(task=>[task.kind,task]));
    const manuallyConfirmedPayment=tasks.some(task=>task.kind==='pay'&&task.custom)&&row.payment;
    if (!issues.length&&tasks.some(task=>!task.custom&&task.status!=='done'&&!expected.has(task.kind)))
      issues.push('Die neue Analyse weicht von einem offenen Vorgang ab.');
    const newPayment=result.payment?JSON.stringify({...result.payment,invoice_number:result.data.invoice_number,recipient:result.data.payment_recipient}):null;
    if (row.paid_at&&row.payment!==newPayment) issues.push('Die Angaben zu einer bereits erfassten Zahlung haben sich geändert.');

    if (!issues.length) {
      const insert=db.prepare(
        'INSERT INTO post_tasks(scope,document_id,kind,title,description,priority,due) VALUES(?,?,?,?,?,?,?) '+
        "ON CONFLICT(scope,document_id,kind) DO UPDATE SET description=excluded.description,priority=excluded.priority,due=excluded.due "+
        "WHERE post_tasks.custom=0 AND post_tasks.status<>'done' AND (post_tasks.description<>excluded.description OR post_tasks.priority<>excluded.priority OR post_tasks.due IS NOT excluded.due)"
      );
      for (const task of result.actions.filter(task=>task.kind==='pay')) {
        if (row.paid_at||manuallyConfirmedPayment) continue;
        const changed=insert.run(s,row.id,task.kind,kinds[task.kind],task.description,task.priority,task.due);
        if (changed.changes) event(s,row.id,'HOME','task_upsert',task.kind);
      }
    }
    const review=issues.length?'manual':'passed';
    const archive=archiveState(doc);
    const dismissed_proposals=JSON.parse(row.analysis||'{}').dismissed_proposals||[];
    const proposals=result.actions.filter(task=>task.kind!=='pay'&&!dismissed_proposals.includes(task.kind)&&
      !tasks.some(existing=>existing.kind===task.kind||JSON.parse(existing.details||'{}').task_type===task.kind));
    const analysis={...result.data,proposals,dismissed_proposals};
    setResult(row,review,archive,issues.join(' ')||null,digest,JSON.stringify(analysis),
      issues.length||manuallyConfirmedPayment?row.payment:newPayment);
    event(s,row.id,'HOME',review,issues.join(' ')||null);
  }

  async function process(row) {
    track(null,row.id,'Dokument im Archiv prüfen');
    try {
      const raw=await paperless.workflowDocument(row.id);
      if (raw.modified&&row.modified!==raw.modified) {
        finish(row,()=>{
          db.prepare("UPDATE post_documents SET modified=?,title=?,review='queued',lease=NULL,lease_until=NULL WHERE scope=? AND id=?")
            .run(raw.modified,raw.title,row.scope,row.id);
          event(row.scope,row.id,'HOME','queued_change');
        });
        return;
      }
      const {id,content,title,created,correspondent,document_type}=raw;
      const input={id,content,title,created,correspondent,document_type};
      const digest=hash(input);
      if (row.digest===digest) {
        finish(row,()=>{
          // A tag or another Paperless-only field changed. Preserve the review and archive decisions.
          const previous=db.prepare("SELECT event FROM post_events WHERE scope=? AND document_id=? AND event IN ('manual','passed','manual_approved') ORDER BY id DESC LIMIT 1")
            .get(row.scope,row.id);
          const review=previous?.event==='manual'?'manual':'passed';
          setResult(row,review,row.archive,review==='manual'?row.issue||'Vorhandene Analyse benötigt eine manuelle Prüfung.':null,digest,row.analysis,row.payment);
          event(row.scope,row.id,'HOME','unchanged');
          track('reused',row.id,'Vorhandenes Prüfergebnis übernommen');
        });
        return;
      }
      if (!content.trim()) {
        const issue='Paperless stellt noch keinen OCR-Text bereit.';
        if (row.attempts<2) throw Object.assign(error(issue,502),{code:'ocr_pending'});
        finish(row,()=>{
          setResult(row,'manual',archiveState(raw),issue,digest,null,row.payment);
          event(row.scope,row.id,'HOME','manual',issue);
        });
        return;
      }
      const reviewPrompts=prompts(),reviewDate=today();
      const cacheKey=hash({digest,prompts:reviewPrompts,date:reviewDate,model:garlic.model,version:2});
      db.prepare('DELETE FROM post_analysis_parts WHERE scope=? AND document_id=? AND cache_key<>?').run(row.scope,row.id,cacheKey);
      track(null,row.id,'Vollständigen Dokumentinhalt prüfen');
      const result=await analyzeDocument(garlic,input,reviewPrompts,reviewDate,()=>{
        if (!ready()||scope()!==row.scope) return false;
        return Boolean(db.prepare('UPDATE post_documents SET lease_until=? WHERE scope=? AND id=? AND visible=1 AND lease=?')
          .run(Date.now()+600000,row.scope,row.id,row.lease).changes);
      },{
        get(part){
          const saved=db.prepare('SELECT result FROM post_analysis_parts WHERE scope=? AND document_id=? AND cache_key=? AND part=?').get(row.scope,row.id,cacheKey,part);
          return saved?JSON.parse(saved.result):null;
        },
        put(part,result){
          db.prepare('INSERT OR REPLACE INTO post_analysis_parts VALUES(?,?,?,?,?)').run(row.scope,row.id,cacheKey,part,JSON.stringify(result));
        }
      });
      if (!result) return;
      const confirmed=await paperless.workflowDocument(row.id);
      if (confirmed.modified!==raw.modified||confirmed.content!==content) {
        finish(row,()=>{
          db.prepare("UPDATE post_documents SET modified=?,title=?,review='queued',lease=NULL,lease_until=NULL WHERE scope=? AND id=?")
            .run(confirmed.modified,confirmed.title,row.scope,row.id);
          event(row.scope,row.id,'HOME','queued_change');
        });
        return;
      }
      let archived=confirmed;
      const canWrite=()=>{
        if (!ready()||scope()!==row.scope) return false;
        return Boolean(db.prepare('SELECT 1 FROM post_documents WHERE scope=? AND id=? AND visible=1 AND lease=?')
          .get(row.scope,row.id,row.lease));
      };
      if (result.data.type==='invoice') {
        archived=await paperless.applyInvoiceMetadata(confirmed,result.data,canWrite,{requireExistingType:result.issues.length>0});
      } else {
        archived=await paperless.applyDocumentTitle(confirmed,result.data,types[result.data.type],canWrite);
      }
      if (!archived||archived.content!==content) {
        finish(row,()=>{
          db.prepare("UPDATE post_documents SET review='queued',lease=NULL,lease_until=NULL WHERE scope=? AND id=?")
            .run(row.scope,row.id);
        });
        return;
      }
      const savedDigest=hash({...input,title:archived.title,created:archived.created,
        correspondent:archived.correspondent,document_type:archived.document_type});
      finish(row,()=>{
        db.prepare('UPDATE post_documents SET modified=?,title=? WHERE scope=? AND id=?')
          .run(archived.modified,archived.title,row.scope,row.id);
        saveResult(row,archived,savedDigest,result);
        track('analyzed',row.id,'Neue Dokumentenprüfung abgeschlossen');
        db.prepare('DELETE FROM post_analysis_parts WHERE scope=? AND document_id=?').run(row.scope,row.id);
        event(row.scope,row.id,'HOME',archived.title!==confirmed.title?'title_updated':'title_skipped',
          archived.naming_note||null);
      });
    } catch (err) {
      finish(row,()=>{
        if (err.status===403||err.status===404) {
          db.prepare("UPDATE post_documents SET visible=0,review='queued',lease=NULL,lease_until=NULL WHERE scope=? AND id=?").run(row.scope,row.id);
          event(row.scope,row.id,'HOME','access_removed');
          return;
        }
        track('errors',row.id,'Prüfung wird später erneut versucht');
        const attempts=row.attempts+1;
        const review=attempts>=4?'failed':'queued';
        const message=err.status||['configuration','invalid_response','garlic_http','garlic_timeout','garlic_unreachable'].includes(err.code)
          ? err.message : 'Interner Fehler bei der Dokumentenprüfung.';
        db.prepare('UPDATE post_documents SET review=?,issue=?,attempts=?,retry_at=?,lease=NULL,lease_until=NULL,updated=? WHERE scope=? AND id=?')
          .run(review,message,attempts,Date.now()+30000*2**(attempts-1),isoNow(),row.scope,row.id);
        event(row.scope,row.id,'HOME',review==='failed'?'failed':'retry',message);
      });
    }
  }

  function sync(forceDiscovery=false,manual=true) {
    const mayRun=()=>ready()&&(manual||automatic);
    if (!mayRun()||current) return current;
    const s=scope();
    let batchFailed=false;
    current=(async()=>{
      try {
        if (forceDiscovery||Date.now()-lastDiscoveryAt>=interval) {
          await discover(s,forceDiscovery);
          lastDiscoveryAt=Date.now();
          if (forceDiscovery) lastFullDiscoveryAt=lastDiscoveryAt;
        }
        lastSync=isoNow();
        lastError=null;
        const batchStarted=Date.now();
        for (let count=0;count<100&&mayRun()&&Date.now()-batchStarted<30000;count++) {
          if (Date.now()-lastDiscoveryAt>=interval) {
            await discover(s,false);
            lastDiscoveryAt=Date.now();
          }
          const row=take(s);
          if (!row) break;
          await process(row);
          const pending=db.prepare('SELECT attempts FROM post_documents WHERE scope=? AND id=?').get(s,row.id);
          if (pending?.attempts>0){batchFailed=true;break;} // Keep the rest of the queue intact during an upstream outage.
        }
        if (mayRun()&&Date.now()-lastFullDiscoveryAt>=Math.max(interval,300000)) {
          await discover(s,true);
          lastFullDiscoveryAt=Date.now();
        }
      } catch (err) {
        lastError=err.status?err.message:'Der Posteingang konnte nicht abgeglichen werden.';
      }
    })().finally(()=>{
      current=null;
      if(timer&&automatic&&ready()&&scope()===s&&!lastError&&!batchFailed){
        const next=db.prepare("SELECT 1 FROM post_documents WHERE scope=? AND visible=1 AND review='queued' AND retry_at<=? AND attempts=0 LIMIT 1").get(s,Date.now());
        if(next){
          clearTimeout(backlogTimer);
          backlogTimer=setTimeout(()=>{backlogTimer=null;if(automatic)sync(false,false);},5000);
          backlogTimer.unref();
        }
      }
    });
    return current;
  }

  function status() {
    return {enabled,automatic,configured:Boolean(scope()),approved:approved(),garlic_ready:garlic.ready,model:garlic.model,
      readable_archive:Boolean(paperless.readableWorkflow),interval_seconds:interval/1000,
      running:Boolean(current),last_sync:lastSync,error:lastError,progress:processingProgress(),activity:garlic.activity?.()};
  }

  function actionableCount() {
    if (!enabled||!scope()||!approved()) return 0;
    return db.prepare('SELECT COUNT(*) AS n FROM post_documents d WHERE scope=? AND visible=1 AND '+filters.actionable)
      .get(scope()).n;
  }

  function queue(filter='all',page=1) {
    if (!['all','gmail','document','unknown'].includes(filter)&&!Object.hasOwn(types,filter)||
        !Number.isSafeInteger(page)||page<1||page>100000) throw error('Ungültiger Warteschlangenfilter.');
    const {active,waiting,recent}=garlic.jobs?.()??{active:null,waiting:[],recent:[]};
    const documentsAllowed=Boolean(approved()&&scope());
    const matches=job=>(job.kind==='gmail'||documentsAllowed)&&(filter==='all'||filter===job.kind||
      (job.kind==='document'&&filter===(job.type??'unknown')));
    const inFlight=[...(active?[{...active,status:'running'}]:[]),
      ...waiting.map(job=>({...job,status:'waiting'}))].filter(matches);
    const excluded=[active,...waiting].filter(job=>job?.kind==='document'&&Number.isSafeInteger(job.id)).map(job=>job.id);
    const limit=25;
    const offset=(page-1)*limit;
    let queued=[],total=0;
    if (documentsAllowed&&filter!=='gmail') {
      const invoiceType=Number(config.HOM_POST_INVOICE_TYPE_ID);
      const type=Number.isSafeInteger(invoiceType)&&invoiceType>0
        ?"COALESCE(json_extract(analysis,'$.type'),CASE WHEN paperless_type="+invoiceType+" THEN 'invoice' END)"
        :"json_extract(analysis,'$.type')";
      const where=" FROM post_documents WHERE scope=? AND visible=1 AND review IN ('queued','running')"+
        (excluded.length?' AND id NOT IN ('+excluded.map(()=>'?').join(',')+')':'')+
        (filter==='unknown'?' AND '+type+' IS NULL':Object.hasOwn(types,filter)?' AND '+type+'=?':'');
      const args=[scope(),...excluded,...(Object.hasOwn(types,filter)?[filter]:[])];
      total=db.prepare('SELECT COUNT(*) AS n'+where).get(...args).n;
      const available=limit-Math.max(0,Math.min(limit,inFlight.length-offset));
      queued=db.prepare("SELECT id,title,'document' AS kind,"+type+" AS type,retry_at"+where+
        ' ORDER BY (retry_at>?) ASC,id DESC LIMIT ? OFFSET ?')
        .all(...args,Date.now(),available,Math.max(0,offset-inFlight.length))
        .map(job=>({...job,status:job.retry_at>Date.now()?'retry':'waiting'}));
    }
    return {items:[...inFlight.slice(offset,offset+limit),...queued],total:inFlight.length+total,
      page,page_size:limit,recent:recent.filter(matches),progress:processingProgress(),automatic,running:Boolean(current)};
  }

  function recheckAll(actor) {
    const s=requireAccess();
    if (!garlic.ready||!lastSync) throw error('Vor der Nachprüfung muss ein Paperless-Abgleich erfolgreich abgeschlossen sein.',503);
    const rows=atomic(()=>{
      const queued=db.prepare(
        "UPDATE post_documents SET review='queued',digest=NULL,retry_at=0,attempts=0,issue=NULL,updated=? "+
        "WHERE scope=? AND visible=1 AND review NOT IN ('running','queued') RETURNING id"
      ).all(isoNow(),s);
      for (const row of queued) event(s,row.id,actor,'manual_retry');
      return queued.length;
    });
    sync();
    return {queued:rows};
  }

  function viewDocument(row) {
    return {id:row.id,title:row.title,review:row.review,archive:row.archive,issue:row.issue,
      analysis:row.analysis?JSON.parse(row.analysis):null,payment:row.payment?JSON.parse(row.payment):null,paid_at:row.paid_at,updated:row.updated};
  }

  function tasksFor(s,id) {
    return db.prepare('SELECT id,kind,title,description,priority,due,status,details FROM post_tasks WHERE scope=? AND document_id=? ORDER BY status=? , due IS NULL,due,id')
      .all(s,id,'done').map(({details,...task})=>({...task,...JSON.parse(details||'{}')}));
  }

  async function memberTasks(username) {
    const s=requireAccess();
    const ids=await paperless.memberDocumentIds(username);
    if(requireAccess()!==s)throw error('Die Paperless-Freigabe hat sich geändert.',409);
    return db.prepare(
      'SELECT t.title,t.description,t.priority,t.due,t.status FROM post_tasks t '+
      'JOIN post_documents d ON d.scope=t.scope AND d.id=t.document_id '+
      'WHERE t.scope=? AND d.visible=1 AND t.document_id IN (SELECT value FROM json_each(?)) '+
      "ORDER BY t.status='done', t.due IS NULL,t.due,t.id"
    ).all(s,JSON.stringify(ids));
  }

  function overview(category='open',page=1) {
    const state=status();
    if (!state.enabled||!state.configured||!state.approved) return {state,counts:{},items:[],page:1,total:0};
    if (!Object.hasOwn(filters,category)||!Number.isSafeInteger(page)||page<1||page>100000)
      throw error('Ungültiger Filter.');
    const s=scope();
    const counts=Object.fromEntries(Object.entries(filters).map(([key,rule])=>
      [key,db.prepare('SELECT COUNT(*) AS n'+documentScope+rule).get(s).n]));
    const taskDue="(SELECT MIN(t.due) FROM post_tasks t WHERE t.scope=d.scope AND t.document_id=d.id AND t.status<>'done')";
    const cancellationDue="json_extract(d.analysis,'$.cancellation.due')";
    const sectionDue="json_extract(d.analysis,'$.section_deadlines[0].due')";
    const order=category==='cancellations'
      ?" ORDER BY CASE json_extract(d.analysis,'$.cancellation.priority') WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END,"+cancellationDue+" NULLS LAST,d.id DESC"
      :category==='deadlines'
        ?" ORDER BY NULLIF(MIN(COALESCE("+taskDue+",'9999-12-31'),COALESCE("+cancellationDue+",'9999-12-31'),COALESCE("+sectionDue+",'9999-12-31')),'9999-12-31') NULLS LAST,d.id DESC"
        :category==='open'?" ORDER BY "+taskDue+" NULLS LAST,d.id DESC"
          :category==='payments'?" ORDER BY json_extract(payment,'$.due') NULLS LAST,d.id DESC":newestUpdated;
    const rows=db.prepare('SELECT *'+documentScope+filters[category]+order+' LIMIT 25 OFFSET ?').all(s,(page-1)*25);
    return {state,counts,items:rows.map(row=>({...viewDocument(row),tasks:tasksFor(s,row.id)})),
      page,total:counts[category],today:today()};
  }

  function reviewBatch() {
    const s=requireAccess();
    const rows=db.prepare('SELECT id'+documentScope+filters.actionable+newestUpdated).all(s);
    return {ids:rows.map(row=>row.id)};
  }

  async function accessible(id) {
    const s=requireAccess();
    id=positiveId(id);
    const raw=await paperless.workflowDocument(id);
    if (requireAccess()!==s) throw error('Die Paperless-Freigabe hat sich geändert.',409);
    const row=db.prepare('SELECT * FROM post_documents WHERE scope=? AND id=? AND visible=1').get(s,id);
    if (!row) throw error('Dokument im HOM-Posteingang noch nicht erfasst.',404);
    return {row,raw};
  }

  async function detail(id) {
    const {row,raw}=await accessible(id);
    const tasks=tasksFor(row.scope,row.id).map(task=>({...task,mail:correspondence?.history(task.id)||[],gmail_draft:Boolean(correspondence?.hasDraft(task.id))}));
    const doc=viewDocument(row);
    return {...doc,url:raw.url,tasks,mail_contacts:documentMailContacts(raw.content,doc.analysis?.sender),
      mail_ready:Boolean(correspondence?.ready),mail_error:correspondence?.status()||null,
      history:db.prepare('SELECT actor,event,detail,at FROM post_events WHERE scope=? AND document_id=? ORDER BY id DESC LIMIT 100').all(row.scope,row.id)};
  }

  async function preview(id) {
    const {row,raw}=await accessible(id);
    const binary=await paperless.workflowPreview(raw);
    if (requireAccess()!==row.scope) throw error('Die Paperless-Freigabe hat sich geändert.',409);
    return binary;
  }

  async function correspond(id,taskId,input,actor) {
    const {row}=await accessible(id);
    const task=db.prepare('SELECT * FROM post_tasks WHERE scope=? AND document_id=? AND id=?')
      .get(row.scope,row.id,positiveId(taskId,'Aufgabe'));
    if (!task) throw error('Aufgabe nicht gefunden.',404);
    if (!correspondence) throw error('Korrespondenz ist noch nicht eingerichtet.',503);
    switch (input?.action) {
      case 'draft': {
        const details=JSON.parse(task.details||'{}');
        details.draft=parseDraft(input);
        details.draft.attachment=input.attachment===true;
        db.prepare('UPDATE post_tasks SET details=?,custom=1 WHERE id=?').run(JSON.stringify(details),task.id);
        if (!correspondence.ready||!details.draft.email||!details.draft.subject||!details.draft.text)
          return {notice:'Entwurf in HOM gespeichert. Gmail benötigt Adresse, Betreff und Nachricht.'};
        return correspondence.saveDraft(task,input,()=>preview(row.id));
      }
      case 'send': {
        const result=await correspondence.send(task,input,()=>preview(row.id));
        event(row.scope,row.id,actor,'mail_send',result.notice);
        return result;
      }
      case 'sync':
        return {notice:await correspondence.sync(task.id)?'Gmail abgeglichen.':'Gmail konnte nicht abgeglichen werden.'};
      case 'link':
        return correspondence.link(task,input);
      case 'read':
        correspondence.markRead(task.id);
        return {notice:'Antwort als gelesen markiert.'};
      default:
        throw error('Unbekannte Korrespondenzaktion.');
    }
  }

  function parseTask(input) {
    const title=typeof input.title==='string'?input.title.trim():'';
    const description=typeof input.description==='string'?input.description.trim():'';
    const due=input.due||null;
    if (!title||title.length>140||description.length>1000||!priorities.includes(input.priority)||
        !statuses.includes(input.status)||due!==null&&!isoDate(due)) throw error('Aufgabenangaben sind ungültig.');
    return {title,description,due};
  }

  async function change(id,body,actor) {
    if (!body||typeof body!=='object'||Array.isArray(body)) throw error('Ungültige Änderung.');
    const {row,raw}=await accessible(id);
    const s=row.scope;
    id=row.id;
    if (body.action==='rename') {
      const data=JSON.parse(row.analysis||'{}');
      const snapshot={id,content:raw.content,title:raw.title,created:raw.created,
        correspondent:raw.correspondent,document_type:raw.document_type};
      if (row.review!=='passed'||row.digest!==hash(snapshot)||row.modified!==raw.modified)
        throw error('Die aktuelle Dokumentfassung muss zuerst bestätigt werden.',409);
      const stillCurrent=()=>approved()&&scope()===s&&Boolean(db.prepare(
        "SELECT 1 FROM post_documents WHERE scope=? AND id=? AND visible=1 AND digest=? AND review='passed'"
      ).get(s,id,row.digest));
      const renamed=data.type==='invoice'?
        await paperless.applyInvoiceMetadata(raw,data,stillCurrent):
        await paperless.applyDocumentTitle(raw,data,types[data.type],stillCurrent);
      if (!renamed||renamed.content!==raw.content||!stillCurrent()) throw error('Das Dokument hat sich geändert.',409);
      atomic(()=>{
        db.prepare('UPDATE post_documents SET title=?,modified=?,archive=?,digest=?,updated=? WHERE scope=? AND id=?')
          .run(renamed.title,renamed.modified,archiveState(renamed),
            hash({...snapshot,title:renamed.title,created:renamed.created,correspondent:renamed.correspondent,document_type:renamed.document_type}),
            isoNow(),s,id);
        event(s,id,actor,renamed.title!==raw.title?'title_updated':'title_skipped',renamed.naming_note||null);
      });
      return {ok:true,notice:renamed.title!==raw.title?'Paperless-Titel aktualisiert.':renamed.naming_note};
    }
    atomic(()=>{
      const latest=db.prepare('SELECT * FROM post_documents WHERE scope=? AND id=? AND visible=1').get(s,id);
      if (!latest) throw error('Dokument im Posteingang nicht verfügbar.',409);
      switch (body.action) {
        case 'retry':
          if (latest.review==='running') throw error('Die Prüfung läuft bereits.',409);
          db.prepare("UPDATE post_documents SET review='queued',digest=NULL,retry_at=0,attempts=0,issue=NULL,updated=? WHERE scope=? AND id=?")
            .run(isoNow(),s,id);
          event(s,id,actor,'manual_retry');
          break;
        case 'approve':
          if (latest.review==='running'||latest.review==='queued'||raw.modified!==latest.modified)
            throw error('Die aktuelle Version muss vor der Bestätigung geprüft werden.',409);
          db.prepare("UPDATE post_documents SET review='passed',digest=?,issue=NULL,archive=?,updated=?,payment=CASE WHEN review='passed' OR paid_at IS NOT NULL THEN payment ELSE NULL END WHERE scope=? AND id=?")
            .run(hash({id:raw.id,content:raw.content,title:raw.title,created:raw.created,correspondent:raw.correspondent,document_type:raw.document_type}),
              archiveState(raw),isoNow(),s,id);
          event(s,id,actor,'manual_approved');
          break;
        case 'payment': {
          if (latest.paid_at) throw error('Diese Zahlung wurde bereits bestätigt.',409);
          if (latest.review==='running'||latest.review==='queued'||raw.modified!==latest.modified)
            throw error('Die aktuelle Dokumentenprüfung läuft noch.',409);
          const invoice=typeof body.invoice_number==='string'?body.invoice_number.trim():'';
          const recipient=typeof body.recipient==='string'?body.recipient.trim():'';
          const invoiceDate=body.invoice_date||null;
          const due=body.due||null;
          if (!recipient||recipient.length>180||invoice.length>180||!Number.isSafeInteger(body.amount_cents)||
              body.amount_cents<=0||body.amount_cents>100000000000||!['EUR','USD','CHF','GBP'].includes(body.currency)||
              due!==null&&!isoDate(due)||invoiceDate!==null&&!isoDate(invoiceDate))
            throw error('Die Zahlungsangaben sind ungültig.');
          const payment={amount_cents:body.amount_cents,currency:body.currency,due,invoice_number:invoice||null,recipient};
          const analysis={...JSON.parse(latest.analysis||'{}'),invoice_number:invoice||null,invoice_date:invoiceDate,payment_recipient:recipient};
          db.prepare('UPDATE post_documents SET analysis=?,payment=?,updated=? WHERE scope=? AND id=?')
            .run(JSON.stringify(analysis),JSON.stringify(payment),isoNow(),s,id);
          db.prepare(
            "INSERT INTO post_tasks(scope,document_id,kind,title,description,priority,due,custom) VALUES(?,?,'pay',?,'Zahlungsdaten manuell bestätigt.','normal',?,1) "+
            "ON CONFLICT(scope,document_id,kind) DO UPDATE SET due=excluded.due,custom=1,status='open'"
          ).run(s,id,kinds.pay,due);
          if (latest.review!=='passed') {
            db.prepare("UPDATE post_documents SET review='passed',issue=NULL,digest=?,archive=? WHERE scope=? AND id=?")
              .run(hash({id:raw.id,content:raw.content,title:raw.title,created:raw.created,correspondent:raw.correspondent,document_type:raw.document_type}),
                archiveState(raw),s,id);
            event(s,id,actor,'manual_approved');
          }
          event(s,id,actor,'payment_edited');
          break;
        }
        case 'paid':
          if (latest.paid_at) return;
          if (!latest.payment||latest.review!=='passed'||raw.modified!==latest.modified)
            throw error('Zahlungsangaben müssen vor der Bestätigung geprüft werden.',409);
          db.prepare('UPDATE post_documents SET paid_at=?,updated=? WHERE scope=? AND id=?').run(isoNow(),isoNow(),s,id);
          db.prepare("UPDATE post_tasks SET status='done' WHERE scope=? AND document_id=? AND kind='pay'").run(s,id);
          event(s,id,actor,'payment_confirmed','Zahlungsaufgabe abgeschlossen. Weitere Aufgaben bleiben ihrem jeweiligen Status zugeordnet.');
          break;
        case 'discard_proposal': {
          if (latest.review==='queued'||latest.review==='running'||raw.modified!==latest.modified)
            throw error('Die aktuelle Dokumentfassung muss zuerst geprüft werden.',409);
          const analysis=JSON.parse(latest.analysis||'{}');
          if (!analysis.proposals?.some(proposal=>proposal.kind===body.task_type)) return;
          analysis.proposals=analysis.proposals.filter(proposal=>proposal.kind!==body.task_type);
          analysis.dismissed_proposals=[...new Set([...(analysis.dismissed_proposals||[]),body.task_type])];
          db.prepare('UPDATE post_documents SET analysis=?,updated=? WHERE scope=? AND id=?').run(JSON.stringify(analysis),isoNow(),s,id);
          event(s,id,actor,'proposal_discarded',body.task_type);
          break;
        }
        case 'task': {
          const fields=parseTask(body);
          const type=body.task_type||'other';
          if (!Object.hasOwn(kinds,type)) throw error('Ungültige Aufgabenart.');
          const analysis=JSON.parse(latest.analysis||'{}');
          if (body.proposal&&(latest.review==='queued'||latest.review==='running'||raw.modified!==latest.modified))
            throw error('Die aktuelle Dokumentfassung muss zuerst geprüft werden.',409);
          const address=String(body.draft_email??'').trim();
          if (type==='repair'&&address&&(address.length>254||!(/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/).test(address)))
            throw error('Die E-Mail-Adresse ist ungültig.');
          const draft=type==='repair'?{
            email:body.draft_email===undefined?undefined:address||null,
            recipient:String(body.draft_recipient||analysis.sender||'').trim().slice(0,180),
            subject:String(body.draft_subject||fields.title).trim().slice(0,180),
            text:String(body.draft_text||[
              'Guten Tag,',
              analysis.invoice_number?'ich beziehe mich auf Ihre Rechnung '+analysis.invoice_number+'.':'ich beziehe mich auf das zugehörige Dokument.',
              'Bitte prüfen Sie den beschriebenen Reparaturbedarf und senden Sie mir ein Angebot oder einen Terminvorschlag.',
              fields.description,
              'Mit freundlichen Grüßen'
            ].filter(Boolean).join('\n\n')).slice(0,6000)
          }:null;
          const details={task_type:type,draft};
          if (body.task_id!==undefined) {
            const taskId=positiveId(body.task_id,'Aufgabe');
            const previous=db.prepare('SELECT * FROM post_tasks WHERE scope=? AND document_id=? AND id=?').get(s,id,taskId);
            if (!previous) throw error('Aufgabe nicht gefunden.',404);
            if (latest.paid_at&&previous.kind==='pay'&&body.status!=='done') throw error('Diese Zahlung wurde bereits bestätigt.',409);
            const oldDraft=JSON.parse(previous.details||'{}').draft;
            if (oldDraft&&body.draft_subject===undefined&&body.draft_text===undefined&&body.draft_email===undefined)
              details.draft=oldDraft;
            else if (draft&&draft.email===undefined) draft.email=oldDraft?.email;
            db.prepare('UPDATE post_tasks SET title=?,description=?,priority=?,due=?,status=?,details=?,custom=1 WHERE id=?')
              .run(fields.title,fields.description,body.priority,fields.due,body.status,JSON.stringify(details),taskId);
            event(s,id,actor,'task_edited',taskId+': '+previous.status+' → '+body.status);
          } else {
            if (body.proposal&&!analysis.proposals?.some(proposal=>proposal.kind===type)) return;
            const added=db.prepare('INSERT INTO post_tasks(scope,document_id,kind,title,description,priority,due,status,details,custom) VALUES(?,?,?,?,?,?,?,?,?,1) ON CONFLICT(scope,document_id,kind) DO NOTHING')
              .run(s,id,body.proposal?type:'manual:'+randomUUID(),fields.title,fields.description,body.priority,fields.due,body.status,JSON.stringify(details));
            if (added.changes) event(s,id,actor,'task_created',String(added.lastInsertRowid));
            if (body.proposal) {
              analysis.proposals=analysis.proposals.filter(proposal=>proposal.kind!==type);
              db.prepare('UPDATE post_documents SET analysis=?,updated=? WHERE scope=? AND id=?').run(JSON.stringify(analysis),isoNow(),s,id);
            }
          }
          break;
        }
        default: throw error('Unbekannte Änderung.');
      }
    });
    if (body.action==='retry') sync();
    return {ok:true};
  }

  function start() {
    if (!automatic||timer) return;
    timer=setInterval(()=>sync(false,false),interval);
    timer.unref();
    sync(false,false);
  }

  function stop() { clearInterval(timer);clearTimeout(backlogTimer);timer=null;backlogTimer=null; }

  function setAutomatic(value,persist) {
    if (value&&(!scope()||!approved()||!garlic.ready))
      throw error('Paperless-Freigabe und Garlic-Verbindung müssen zuerst eingerichtet sein.',503);
    if (value===automatic) return;
    persist(value);
    if (value) enabled=true;
    automatic=value;
    if (automatic) start();
    else stop();
  }
  return {status,actionableCount,queue,overview,memberTasks,reviewBatch,detail,preview,correspond,change,prompts,savePrompts,recheckAll,sync,start,stop,setAutomatic};
}

module.exports={createWorkflow,documentMailContacts};
