'use strict';

const {createHash,randomUUID}=require('node:crypto');
const {createGarlic,validate,isoDate,types,kinds,defaultPrompts}=require('./garlic');
const {positiveId}=require('./paperless');

const statuses=['open','progress','waiting','done'];
const priorities=['low','normal','high'];
const filters={
  new:"review IN ('queued','running')",
  review:"review IN ('manual','failed')",
  open:"EXISTS (SELECT 1 FROM post_tasks t WHERE t.document_id=d.id AND t.scope=d.scope AND t.status<>'done')",
  payments:"review='passed' AND payment IS NOT NULL AND paid_at IS NULL",
  deadlines:"EXISTS (SELECT 1 FROM post_tasks t WHERE t.document_id=d.id AND t.scope=d.scope AND t.status<>'done' AND t.due IS NOT NULL)",
  done:"EXISTS (SELECT 1 FROM post_tasks t WHERE t.document_id=d.id AND t.scope=d.scope AND t.status='done')",
  all:'1=1'
};
const today=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Berlin',year:'numeric',month:'2-digit',day:'2-digit'}).format();
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const error=(message,status=400)=>Object.assign(new Error(message),{status});
const isoNow=()=>new Date().toISOString();
function archiveState(doc) {
  if (!doc.title||doc.title==='Dokument'||!isoDate(doc.created)||!doc.correspondent||!doc.document_type) return 'present';
  return doc.has_file?'complete':'metadata';
}

function createWorkflow({db,atomic,paperless,approved,config=process.env,garlic=createGarlic(config)}) {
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
  const enabled=config.HOM_POST_ENABLED==='1';
  const intervalRaw=Number(config.HOM_POST_INTERVAL_SECONDS||60);
  const interval=Number.isFinite(intervalRaw)?Math.min(3600,Math.max(15,intervalRaw))*1000:60000;
  let current=null;
  let lastSync=null;
  let lastError=null;
  let timer;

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

  async function discover(s) {
    const found=new Map();
    for (let page=1;;page++) {
      const result=await paperless.workflowPage(page);
      for (const doc of result.documents) found.set(doc.id,doc);
      if (!result.next) break;
      if (page>=4000) throw error('Paperless liefert zu viele Seiten für einen Abgleich.',502);
    }
    if (!approved()||scope()!==s) return;
    atomic(()=>{
      const known=db.prepare('SELECT id,modified,visible FROM post_documents WHERE scope=?').all(s);
      const prior=new Map(known.map(doc=>[doc.id,doc]));
      const insert=db.prepare('INSERT INTO post_documents(scope,id,title,modified,archive) VALUES(?,?,?,?,?)');
      const update=db.prepare(
        "UPDATE post_documents SET visible=1,title=?,modified=?,archive=?,review='queued',attempts=0,retry_at=0,lease=NULL,lease_until=NULL,updated=? WHERE scope=? AND id=?"
      );
      for (const doc of found.values()) {
        const previous=prior.get(doc.id);
        if (!previous) {
          insert.run(s,doc.id,doc.title,doc.modified,archiveState(doc));
          event(s,doc.id,'HOME','discovered');
        } else if (!previous.visible||previous.modified!==doc.modified) {
          update.run(doc.title,doc.modified,archiveState(doc),isoNow(),s,doc.id);
          event(s,doc.id,'HOME','queued_change');
        }
      }
      for (const doc of known) if (doc.visible&&!found.has(doc.id)) {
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
        "((review='queued' AND retry_at<=?) OR (review='running' AND lease_until<=?)) ORDER BY attempts,id LIMIT 1"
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
      for (const task of result.actions) {
        if (task.kind==='pay'&&row.paid_at) continue;
        const changed=insert.run(s,row.id,task.kind,kinds[task.kind],task.description,task.priority,task.due);
        if (changed.changes) event(s,row.id,'HOME','task_upsert',task.kind);
      }
    }
    const review=issues.length?'manual':'passed';
    const archive=archiveState(doc);
    setResult(row,review,archive,issues.join(' ')||null,digest,JSON.stringify(result.data),issues.length?row.payment:newPayment);
    event(s,row.id,'HOME',review,issues.join(' ')||null);
  }

  async function process(row) {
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
        });
        return;
      }
      if (!content.trim()||content.length>16000) {
        const issue=content.trim()?'OCR-Text überschreitet das Verarbeitungslimit.':'Paperless stellt noch keinen OCR-Text bereit.';
        if (!content.trim()&&row.attempts<2) throw Object.assign(error(issue,502),{code:'ocr_pending'});
        finish(row,()=>{
          setResult(row,'manual',archiveState(raw),issue,digest,null,row.payment);
          event(row.scope,row.id,'HOME','manual',issue);
        });
        return;
      }
      const result=validate(await garlic.analyze(input,prompts()),content);
      const confirmed=await paperless.workflowDocument(row.id);
      if (confirmed.modified!==raw.modified||confirmed.content!==content) {
        finish(row,()=>{
          db.prepare("UPDATE post_documents SET modified=?,title=?,review='queued',lease=NULL,lease_until=NULL WHERE scope=? AND id=?")
            .run(confirmed.modified,confirmed.title,row.scope,row.id);
          event(row.scope,row.id,'HOME','queued_change');
        });
        return;
      }
      finish(row,()=>saveResult(row,raw,digest,result));
    } catch (err) {
      finish(row,()=>{
        if (err.status===403||err.status===404) {
          db.prepare("UPDATE post_documents SET visible=0,review='queued',lease=NULL,lease_until=NULL WHERE scope=? AND id=?").run(row.scope,row.id);
          event(row.scope,row.id,'HOME','access_removed');
          return;
        }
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

  function sync() {
    if (!ready()||current) return current;
    const s=scope();
    current=(async()=>{
      try {
        await discover(s);
        lastSync=isoNow();
        lastError=null;
        for (let count=0;count<10&&ready();count++) {
          const row=take(s);
          if (!row) break;
          await process(row);
          const pending=db.prepare('SELECT attempts FROM post_documents WHERE scope=? AND id=?').get(s,row.id);
          if (pending?.attempts>0) break; // Keep the rest of the queue intact during an upstream outage.
        }
      } catch (err) {
        lastError=err.status?err.message:'Der Posteingang konnte nicht abgeglichen werden.';
      } finally { current=null; }
    })();
    return current;
  }

  function status() {
    return {enabled,configured:Boolean(scope()),approved:approved(),garlic_ready:garlic.ready,model:garlic.model,
      running:Boolean(current),last_sync:lastSync,error:lastError};
  }

  function viewDocument(row) {
    return {id:row.id,title:row.title,review:row.review,archive:row.archive,issue:row.issue,
      analysis:row.analysis?JSON.parse(row.analysis):null,payment:row.payment?JSON.parse(row.payment):null,paid_at:row.paid_at,updated:row.updated};
  }

  function tasksFor(s,id) {
    return db.prepare('SELECT id,kind,title,description,priority,due,status FROM post_tasks WHERE scope=? AND document_id=? ORDER BY status=? , due IS NULL,due,id')
      .all(s,id,'done');
  }

  function overview(category='open',page=1) {
    const state=status();
    if (!state.enabled||!state.configured||!state.approved||!lastSync) return {state,counts:{},items:[],page:1,total:0};
    if (!Object.hasOwn(filters,category)||!Number.isSafeInteger(page)||page<1||page>100000)
      throw error('Ungültiger Filter.');
    const s=scope();
    const base=' FROM post_documents d WHERE scope=? AND visible=1 AND ';
    const counts=Object.fromEntries(Object.entries(filters).map(([key,rule])=>
      [key,db.prepare('SELECT COUNT(*) AS n'+base+rule).get(s).n]));
    const order=category==='deadlines'||category==='open'
      ?" ORDER BY (SELECT MIN(t.due) FROM post_tasks t WHERE t.scope=d.scope AND t.document_id=d.id AND t.status<>'done') NULLS LAST,d.id DESC"
      :category==='payments'?" ORDER BY json_extract(payment,'$.due') NULLS LAST,d.id DESC":" ORDER BY updated DESC,id DESC";
    const rows=db.prepare('SELECT *'+base+filters[category]+order+' LIMIT 25 OFFSET ?').all(s,(page-1)*25);
    return {state,counts,items:rows.map(row=>({...viewDocument(row),tasks:tasksFor(s,row.id)})),
      page,total:counts[category],today:today()};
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
    return {...viewDocument(row),url:raw.url,tasks:tasksFor(row.scope,row.id),
      history:db.prepare('SELECT actor,event,detail,at FROM post_events WHERE scope=? AND document_id=? ORDER BY id DESC LIMIT 100').all(row.scope,row.id)};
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
        case 'task': {
          const fields=parseTask(body);
          if (body.task_id!==undefined) {
            const taskId=positiveId(body.task_id,'Aufgabe');
            const previous=db.prepare('SELECT * FROM post_tasks WHERE scope=? AND document_id=? AND id=?').get(s,id,taskId);
            if (!previous) throw error('Aufgabe nicht gefunden.',404);
            if (latest.paid_at&&previous.kind==='pay'&&body.status!=='done') throw error('Diese Zahlung wurde bereits bestätigt.',409);
            db.prepare('UPDATE post_tasks SET title=?,description=?,priority=?,due=?,status=?,custom=1 WHERE id=?')
              .run(fields.title,fields.description,body.priority,fields.due,body.status,taskId);
            event(s,id,actor,'task_edited',taskId+': '+previous.status+' → '+body.status);
          } else {
            const added=db.prepare('INSERT INTO post_tasks(scope,document_id,kind,title,description,priority,due,status,custom) VALUES(?,?,?,?,?,?,?,?,1)')
              .run(s,id,'manual:'+randomUUID(),fields.title,fields.description,body.priority,fields.due,body.status);
            event(s,id,actor,'task_created',String(added.lastInsertRowid));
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
    if (!enabled||timer) return;
    timer=setInterval(sync,interval);
    timer.unref();
    sync();
  }

  function stop() { clearInterval(timer);timer=null; }
  return {status,overview,detail,change,prompts,savePrompts,sync,start,stop};
}

module.exports={createWorkflow};
