'use strict';

const {createHash,randomUUID}=require('node:crypto');
const {createGarlic,analyzeDocument,isoDate,types,kinds,defaultPrompts}=require('./garlic');
const {positiveId}=require('./paperless');
const {parseDraft}=require('./post-correspondence');
const {createRules}=require('./post-rules');
const {invoiceQr}=require('./payment-qr');
const {quickReview,receipt}=require('./receipt');

const statuses=['open','progress','waiting','done'];
const priorities=['low','normal','high'];
// Documents dated before 1 January of the previous year count as "Altbestand": settled ones get no
// new follow-up proposals, and their open proposals can be dropped in one go. Contract cancellations
// stay, because an old contract can still be running.
const oldCutoff=()=>(Number(new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Berlin',year:'numeric'}).format())-1)+'-01-01';
const keepOldProposal=kind=>kind==='cancel';
const repairText=(analysis,description)=>[
  'Guten Tag,',
  analysis.invoice_number?'ich beziehe mich auf Ihre Rechnung '+analysis.invoice_number+'.':'ich beziehe mich auf das zugehörige Dokument.',
  'Bitte prüfen Sie den beschriebenen Reparaturbedarf und senden Sie mir ein Angebot oder einen Terminvorschlag.',
  description,
  'Mit freundlichen Grüßen'
].filter(Boolean).join('\n\n');
const documentScope=' FROM post_documents d WHERE scope=? AND visible=1 AND ';
const newestUpdated=' ORDER BY updated DESC,id DESC';
const cancellationEligible="COALESCE(json_extract(d.analysis,'$.type'),'')<>'invoice'";
const filters={
  technical:"review='failed'",
  history:"review='passed' AND (paid_at IS NOT NULL OR json_extract(analysis,'$.invoice_facts.payment_status.value')='paid') AND json_extract(analysis,'$.invoice_date')<date('now','start of year') AND review_pending=0 AND NOT EXISTS (SELECT 1 FROM post_tasks t WHERE t.scope=d.scope AND t.document_id=d.id AND t.status<>'done') AND coalesce(json_array_length(analysis,'$.proposals'),0)=0",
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
// Documents marked "nicht relevant" (not for this house, or information/terms only) leave every
// work list, the AI queue and automatic tasks. They stay findable under "Alle" and "Nicht relevant".
const {reasons:irrelevantReasons}=require('./post-learning');
const isIrrelevant=alias=>`EXISTS (SELECT 1 FROM post_irrelevant i WHERE i.scope=${alias}.scope AND i.document_id=${alias}.id)`;
const notIrrelevant=alias=>'NOT '+isIrrelevant(alias);
for (const key of Object.keys(filters)) if (key!=='all') filters[key]='('+filters[key]+') AND '+notIrrelevant('d');
filters.irrelevant=isIrrelevant('d');
const decisionChoices=['archive','none','tasks'];
const draftKinds=new Set(['repair','cancel','reply']);
const humanPending="d.review_pending=1 AND d.review NOT IN ('running','queued')";
const decisionComplete=`EXISTS (SELECT 1 FROM post_decisions h WHERE h.scope=d.scope AND h.document_id=d.id)`;
const humanActionable='('+filters.open+' OR ('+filters.actionable+' AND (d.review_pending=1 OR NOT '+
  decisionComplete+')) OR ('+humanPending+')) AND '+notIrrelevant('d');
const humanPayments="("+filters.payments+") AND (d.review_pending=1 OR NOT "+decisionComplete+
  " OR EXISTS (SELECT 1 FROM post_tasks t WHERE t.scope=d.scope AND t.document_id=d.id AND t.kind='pay'))";
const today=()=>new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Berlin',year:'numeric',month:'2-digit',day:'2-digit'}).format();
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const error=(message,status=400)=>Object.assign(new Error(message),{status});
const isoNow=()=>new Date().toISOString();
const documentInput=({id,content,title,created,correspondent,document_type})=>({id,content,title,created,correspondent,document_type});
const revision=(row,raw)=>hash([row.updated,row.review,row.analysis,row.payment,row.paid_at,raw.modified,documentInput(raw)]);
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

function createWorkflow({db,atomic,paperless,approved,correspondence,config=process.env,garlic=createGarlic(config),automaticOverride,documentRouting,expenses,hasHomLink=()=>false}) {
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
  const documentColumns=new Set(db.prepare('PRAGMA table_info(post_documents)').all().map(row=>row.name));
  for (const [name,definition] of Object.entries({
    review_pending:'INTEGER NOT NULL DEFAULT 0', review_priority:'INTEGER NOT NULL DEFAULT 0', rule_key:'TEXT'
  })) {
    if (!documentColumns.has(name)) db.exec('ALTER TABLE post_documents ADD COLUMN '+name+' '+definition);
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS post_decisions (
      request_id TEXT PRIMARY KEY, scope TEXT NOT NULL, document_id INTEGER NOT NULL,
      revision TEXT NOT NULL, modified TEXT NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL,
      choice TEXT NOT NULL, request_hash TEXT NOT NULL, metadata TEXT, metadata_note TEXT, applied_modified TEXT,
      FOREIGN KEY(scope,document_id) REFERENCES post_documents(scope,id)
    );
    CREATE INDEX IF NOT EXISTS post_decision_document ON post_decisions(scope,document_id,at);
    CREATE TABLE IF NOT EXISTS post_ai_tasks (
      task_id INTEGER PRIMARY KEY REFERENCES post_tasks(id) ON DELETE CASCADE,
      decision_id TEXT NOT NULL REFERENCES post_decisions(request_id),
      state TEXT NOT NULL DEFAULT 'queued', attempts INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL DEFAULT 0, lease TEXT, lease_until INTEGER,
      error TEXT, gmail TEXT NOT NULL DEFAULT 'pending', updated TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS post_ai_task_queue ON post_ai_tasks(state,next_at,lease_until);
    CREATE TABLE IF NOT EXISTS post_irrelevant (
      scope TEXT NOT NULL, document_id INTEGER NOT NULL, reason TEXT NOT NULL, actor TEXT NOT NULL, at TEXT NOT NULL,
      learned INTEGER NOT NULL DEFAULT 0, closed_tasks TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY(scope,document_id), FOREIGN KEY(scope,document_id) REFERENCES post_documents(scope,id)
    );
  `);
  // Papierkorb-Status in Paperless: pending → trashed, oder kept (bleibt mit Begründung im Archiv).
  for (const [name,definition] of [['trash','TEXT'],['trash_note','TEXT'],['trash_at','TEXT']])
    if (!db.prepare('PRAGMA table_info(post_irrelevant)').all().some(column=>column.name===name))
      db.exec('ALTER TABLE post_irrelevant ADD COLUMN '+name+' '+definition);
  const irrelevantRow=db.prepare('SELECT reason,actor,at,learned,closed_tasks,trash,trash_note,trash_at FROM post_irrelevant WHERE scope=? AND document_id=?');
  const keptByPerson=db.prepare("SELECT 1 FROM post_events WHERE scope=? AND document_id=? AND event='marked_relevant' LIMIT 1");
  const trashedRow=db.prepare("SELECT d.* FROM post_irrelevant i JOIN post_documents d ON d.scope=i.scope AND d.id=i.document_id WHERE i.scope=? AND i.document_id=? AND i.trash='trashed'");
  // Marks a document as not relevant: open tasks are closed (and remembered for an undo),
  // pending proposals dropped and the review decision no longer requested.
  function markIrrelevant(row,reason,actor,learned=false){
    const open=db.prepare("SELECT id FROM post_tasks WHERE scope=? AND document_id=? AND status<>'done'").all(row.scope,row.id).map(task=>task.id);
    db.prepare("UPDATE post_tasks SET status='done' WHERE scope=? AND document_id=? AND status<>'done'").run(row.scope,row.id);
    db.prepare("INSERT INTO post_irrelevant(scope,document_id,reason,actor,at,learned,closed_tasks,trash) VALUES(?,?,?,?,?,?,?,'pending') "+
      "ON CONFLICT(scope,document_id) DO UPDATE SET reason=excluded.reason,actor=excluded.actor,at=excluded.at,learned=excluded.learned,"+
      "trash=CASE WHEN post_irrelevant.trash='trashed' THEN 'trashed' ELSE 'pending' END,trash_note=NULL")
      .run(row.scope,row.id,reason,actor,isoNow(),Number(learned),JSON.stringify(open));
    const analysis=JSON.parse(db.prepare('SELECT analysis FROM post_documents WHERE scope=? AND id=?').get(row.scope,row.id)?.analysis||'null');
    if (analysis?.proposals?.length) analysis.proposals=[];
    db.prepare('UPDATE post_documents SET review_pending=0,analysis=?,updated=? WHERE scope=? AND id=?')
      .run(analysis?JSON.stringify(analysis):null,isoNow(),row.scope,row.id);
    event(row.scope,row.id,actor,learned?'learned_irrelevant':'marked_irrelevant',reason);
  }
  const rules=createRules(db,atomic);
  const learning=require('./post-learning').createLearning(db);
  const learningOverview=()=>learning.overview(requireAccess(),documentRouting?.targets()||[]);
  function changeLearning(input){
    if(!learning.change(requireAccess(),input))throw error('Lernmuster nicht mehr vorhanden.',409);
    return learningOverview();
  }
  function routeFor(s,raw,analysis){
    const route=documentRouting?.proposal(raw,analysis);
    if(!documentRouting||route?.target||analysis?.type!=='invoice'||route?.origin==='scanner'&&!route.unmatched)return route;
    const ref=documentRouting.learningCandidate(raw,analysis);
    const stats=learning.route(s,raw,analysis,ref,documentRouting.targets());
    if(!stats)return route;
    const reason=stats.conflict?'Verschiedene Zuordnungen. Bitte selbst auswählen.':
      stats.inactive?'Gelerntes Ziel ist inaktiv.':stats.target?'Aus '+stats.count+' bestätigten Rechnungen gelernt':
        stats.count+' von '+learning.threshold+' passenden Rechnungen bestätigt';
    const advice=stats.suggestion?stats.basis+' · '+stats.count+' ähnliche Belege · bitte bestätigen':reason;
    return {...route,target:stats.target||null,suggestion:stats.suggestion,learned:true,reason:advice,
      confidence:stats.conflict?'Widerspruch':stats.target?'Hoch':stats.count>=3?'Mittel':'Gering'};
  }
  const reviewMode=config.HOM_POST_HUMAN_REVIEW==='1';
  const pilot=String(config.HOM_POST_REVIEW_IDS||'').trim();
  const pilotIds=new Set(pilot.split(',').map(Number).filter(id=>Number.isSafeInteger(id)&&id>0));
  const managed=id=>reviewMode&&(!pilot||pilotIds.has(id));
  const pendingReview=(pilot?humanPending+' AND d.id IN (SELECT value FROM json_each(\''+JSON.stringify([...pilotIds])+'\'))':humanPending)+
    ' AND '+notIrrelevant('d');
  const automaticPayment=id=>!managed(id)||config.HOM_POST_REVIEW_AUTO_PAY==='1';
  const currentDecision=db.prepare('SELECT * FROM post_decisions WHERE scope=? AND document_id=? ORDER BY rowid DESC LIMIT 1');
  const getJob=db.prepare('SELECT * FROM post_ai_tasks WHERE task_id=?');
  const documentFilter=category=>reviewMode&&category==='actionable'?humanActionable:filters[category];
  let jobsTimer,jobRun;
  const mailBusy=new Set();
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
      const known=db.prepare('SELECT id,modified,visible,paperless_type FROM post_documents WHERE scope=? ORDER BY id').all(s);
      const prior=new Map(known.map(doc=>[doc.id,doc]));
      const insert=db.prepare('INSERT INTO post_documents(scope,id,title,modified,archive,paperless_type,review_pending,review_priority) VALUES(?,?,?,?,?,?,?,?)');
      const markPilot=db.prepare(`UPDATE post_documents AS d SET review_pending=1 WHERE scope=? AND id=? AND NOT ${decisionComplete}`);
      const setType=db.prepare('UPDATE post_documents SET paperless_type=? WHERE scope=? AND id=?');
      const update=db.prepare(
        "UPDATE post_documents SET visible=1,title=?,modified=?,archive=?,review='queued',review_pending=?,attempts=0,retry_at=0,lease=NULL,lease_until=NULL,updated=? WHERE scope=? AND id=?"
      );
      for (const doc of found.values()) {
        const previous=prior.get(doc.id);
        if (!previous) {
          const incoming=Number(Boolean(known.length&&doc.id>known.at(-1).id));
          insert.run(s,doc.id,doc.title,doc.modified,archiveState(doc),doc.document_type,Number(managed(doc.id)),incoming);
          event(s,doc.id,'HOME','discovered');
        } else if (!previous.visible||previous.modified!==doc.modified) {
          update.run(doc.title,doc.modified,archiveState(doc),Number(managed(doc.id)),isoNow(),s,doc.id);
          event(s,doc.id,'HOME','queued_change');
        }
        if (previous&&managed(doc.id)&&pilotIds.has(doc.id)) markPilot.run(s,doc.id);
        if (previous&&previous.paperless_type!==doc.document_type) setType.run(doc.document_type,s,doc.id);
      }
      const trashed=new Set(db.prepare("SELECT document_id FROM post_irrelevant WHERE scope=? AND trash='trashed'").all(s).map(r=>r.document_id));
      for (const doc of known) if (full&&doc.visible&&!found.has(doc.id)&&!trashed.has(doc.id)) {
        db.prepare('UPDATE post_documents SET visible=0,lease=NULL,lease_until=NULL WHERE scope=? AND id=?').run(s,doc.id);
        event(s,doc.id,'HOME','access_removed');
      }
    });
  }

  let regularSinceRetry=0;
  function take(s) {
    return atomic(()=>{
      const now=Date.now();
      const row=db.prepare(
        "SELECT * FROM post_documents WHERE scope=? AND visible=1 AND "+notIrrelevant('post_documents')+" AND "+
        "((review='queued' AND retry_at<=?) OR (review='running' AND lease_until<=?) OR "+
        "(review='failed' AND retry_at<=? AND issue IN ('Garlic ist zurzeit nicht erreichbar.','Garlic hat das Zeitlimit überschritten.'))) "+
        "ORDER BY (review_priority=2) DESC,CASE WHEN ? THEN (review<>'failed') ELSE (review='failed') END,review_priority DESC,CASE WHEN review='failed' THEN retry_at END,id DESC LIMIT 1"
      ).get(s,now,now,now,Number(regularSinceRetry>=4));
      if (!row) return null;
      regularSinceRetry=row.review==='failed'?0:regularSinceRetry+1;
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
      'UPDATE post_documents SET review=?,archive=?,issue=?,digest=?,analysis=?,payment=?,attempts=0,retry_at=0,review_priority=0,lease=NULL,lease_until=NULL,updated=? WHERE scope=? AND id=?'
    ).run(review,archive,issue,digest,analysis,payment,isoNow(),row.scope,row.id);
  }

  // Amount for the payment form when no payment could be confirmed: the AI's unconfirmed figure, or else a
  // single explicit total line ("Gesamtbetrag: 119,00 €") read from the text. Only a suggestion: it
  // fills the form, and a person confirms it before HOM treats it as a payment.
  function paymentSuggestion(row,doc,result) {
    const data=result.data;
    if (result.payment||row.paid_at||data.type!=='invoice'||
        ['paid','direct_debit'].includes(data.invoice_facts?.payment_status?.value)) return null;
    if (data.payment_suggestion) return data.payment_suggestion;
    let parsed;
    try {parsed=receipt(doc,data);} catch {return null;}
    if (!parsed.amount||parsed.disputed) return null;
    return {amount_cents:parsed.amount,currency:'EUR',due:data.invoice_facts?.payment_due?.value||null,
      recipient:data.payment_recipient||data.sender||null,source:'text',reason:'Aus der Zeile „'+parsed.source.slice(0,120)+'“ gelesen.'};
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

    // Already marked by a person, or matching a pattern learned from three such decisions: no tasks.
    let irrelevant=irrelevantRow.get(s,row.id);
    const learnedReason=!irrelevant&&!issues.length&&learning.irrelevant(s,doc,result.data);
    if (learnedReason) {markIrrelevant(row,learnedReason,'HOM-Lernmuster',true);irrelevant=irrelevantRow.get(s,row.id);}
    // Die KI stuft das Dokument sicher als unwichtig ein (Grundriss, nackte Tabelle, ohne Inhalt, Werbung).
    // Hat jemand das Dokument schon einmal als „Doch relevant“ zurückgeholt, gilt das dauerhaft.
    if (!irrelevant&&result.data.relevance?.unimportant&&!keptByPerson.get(s,row.id)&&!row.paid_at&&!hasHomLink(row.id)&&
        !tasks.some(task=>task.custom||task.status!=='done')) {
      markIrrelevant(row,'content','KI-Bewertung');
      irrelevant=irrelevantRow.get(s,row.id);
    }
    if (!issues.length&&!irrelevant) {
      const insert=db.prepare(
        'INSERT INTO post_tasks(scope,document_id,kind,title,description,priority,due) VALUES(?,?,?,?,?,?,?) '+
        "ON CONFLICT(scope,document_id,kind) DO UPDATE SET description=excluded.description,priority=excluded.priority,due=excluded.due "+
        "WHERE post_tasks.custom=0 AND post_tasks.status<>'done' AND (post_tasks.description<>excluded.description OR post_tasks.priority<>excluded.priority OR post_tasks.due IS NOT excluded.due)"
      );
      for (const task of result.actions.filter(task=>task.kind==='pay'&&automaticPayment(row.id))) {
        if (row.paid_at||manuallyConfirmedPayment) continue;
        const changed=insert.run(s,row.id,task.kind,kinds[task.kind],task.description,task.priority,task.due);
        if (changed.changes) event(s,row.id,'HOME','task_upsert',task.kind);
      }
    }
    const review=issues.length?'manual':'passed';
    const archive=archiveState(doc);
    const dismissed_proposals=JSON.parse(row.analysis||'{}').dismissed_proposals||[];
    const candidates=[...result.actions];
    if (managed(row.id)&&result.data.cancellation?.draft_recommended&&!candidates.some(task=>task.kind==='cancel')) {
      const {assessment,priority,due}=result.data.cancellation;
      candidates.push({kind:'cancel',description:assessment,priority,due});
    }
    const documentDate=String(result.data.invoice_date||doc.created||'').slice(0,10);
    const settledOld=isoDate(documentDate)&&documentDate<oldCutoff()&&
      Boolean(row.paid_at||result.data.invoice_facts?.payment_status?.value==='paid'||!result.payment);
    const proposals=irrelevant?[]:candidates.filter(task=>(!settledOld||keepOldProposal(task.kind))&&
      (task.kind!=='pay'||!automaticPayment(row.id)&&!row.paid_at&&!issues.length)&&
      !dismissed_proposals.includes(task.kind)&&
      !tasks.some(existing=>existing.kind===task.kind||JSON.parse(existing.details||'{}').task_type===task.kind));
    const analysis={...result.data,payment_suggestion:paymentSuggestion(row,doc,result),document_created:isoDate(String(doc.created||'').slice(0,10))?String(doc.created).slice(0,10):null,proposals,dismissed_proposals};
    setResult(row,review,archive,issues.join(' ')||null,digest,JSON.stringify(analysis),
      issues.length||manuallyConfirmedPayment?row.payment:newPayment);
    event(s,row.id,'HOME',review,issues.join(' ')||null);
    return review;
  }

  function bookIfEligible(row,raw,analysis){
    if(!expenses||!documentRouting||analysis.type!=='invoice')return;
    const target=documentRouting.assigned(row.scope,row.id)?.target;
    const proposed=target&&routeFor(row.scope,raw,analysis)?.target;
    if(!proposed||target.kind!==proposed.kind||target.id!==proposed.id)return;
    db.exec('SAVEPOINT hom_booking');
    try{
      const invoice=expenses.automatic(row.scope,raw,analysis,target,today());
      if(invoice)event(row.scope,row.id,'HOM','expense_booked',String(invoice));
      db.exec('RELEASE hom_booking');
      return invoice;
    }catch{
      db.exec('ROLLBACK TO hom_booking; RELEASE hom_booking');
      event(row.scope,row.id,'HOM','expense_review');
    }
  }

  async function process(row) {
    track(null,row.id,'Dokument im Archiv prüfen');
    try {
      const raw=await paperless.workflowDocument(row.id);
      if (raw.modified&&row.modified!==raw.modified) {
        finish(row,()=>{
          db.prepare("UPDATE post_documents SET modified=?,title=?,review='queued',review_pending=?,lease=NULL,lease_until=NULL WHERE scope=? AND id=?")
            .run(raw.modified,raw.title,Number(managed(row.id)),row.scope,row.id);
          event(row.scope,row.id,'HOME','queued_change');
        });
        return;
      }
      const {content}=raw;
      const input=documentInput(raw);
      const digest=hash(input);
      const activeRules=managed(row.id)?rules.active(row.scope):[];
      const ruleKey=activeRules.length?hash(activeRules):null;
      if (row.digest===digest&&row.rule_key===ruleKey) {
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
      const cacheKey=hash({digest,prompts:reviewPrompts,date:reviewDate,model:garlic.model,version:7,ruleKey});
      db.prepare('DELETE FROM post_analysis_parts WHERE scope=? AND document_id=? AND cache_key<>?').run(row.scope,row.id,cacheKey);
      track(null,row.id,'Vollständigen Dokumentinhalt prüfen');
      const local=row.review_priority!==2&&!row.payment&&!row.paid_at&&(quickReview(input,reviewDate)||expenses?.recurring(row.scope,raw,reviewDate));
      let result=local||await analyzeDocument(garlic,input,reviewPrompts,reviewDate,()=>{
        if (!ready()||scope()!==row.scope) return false;
        return Boolean(db.prepare('UPDATE post_documents SET lease_until=? WHERE scope=? AND id=? AND visible=1 AND lease=?')
          .run(Date.now()+600000,row.scope,row.id,row.lease).changes);
      },{
        get(part){
          const saved=db.prepare('SELECT result FROM post_analysis_parts WHERE scope=? AND document_id=? AND cache_key=? AND part=?').get(row.scope,row.id,cacheKey,part);
          return saved?JSON.parse(saved.result):null;
        },
        async beforePart(index) {
          if (!index||!reviewMode) return true;
          if (Date.now()-lastDiscoveryAt>=interval) {
            await discover(row.scope,false);
            lastDiscoveryAt=Date.now();
          }
          if (!db.prepare(`SELECT 1 FROM post_documents WHERE scope=? AND visible=1 AND review='queued'
            AND ${notIrrelevant('post_documents')} AND retry_at<=? AND review_priority>? LIMIT 1`).get(row.scope,Date.now(),row.review_priority)) return true;
          finish(row,()=>db.prepare("UPDATE post_documents SET review='queued',lease=NULL,lease_until=NULL WHERE scope=? AND id=?")
            .run(row.scope,row.id));
          return false;
        },
        put(part,result){
          db.prepare('INSERT OR REPLACE INTO post_analysis_parts VALUES(?,?,?,?,?)').run(row.scope,row.id,cacheKey,part,JSON.stringify(result));
        }
      },row.review_priority===2?3:row.review_priority===1?2:0);
      if (!result) return;
      result=rules.apply(activeRules,raw,result);
      // Preserve overdue debts for review. Never silently discard an unpaid invoice.
      const historic=task=>task.due&&task.due<reviewDate&&task.kind!=='pay';
      if(result.actions.some(historic)){
        result.data.past_deadlines=result.actions.filter(historic);
        result.actions=result.actions.filter(task=>!historic(task));
      }
      if(result.data.cancellation?.due&&result.data.cancellation.due<reviewDate)
        result.data.cancellation.draft_recommended=false;
      if(result.payment&&result.data.invoice_date&&result.data.invoice_date.slice(0,4)<reviewDate.slice(0,4)&&
        (!result.payment.due||result.payment.due<reviewDate))
        result.issues.push('Altbeleg mit unklarem Zahlungsstand. Bitte vor einer neuen Zahlungsaufgabe prüfen.');
      const confirmed=await paperless.workflowDocument(row.id);
      if (confirmed.modified!==raw.modified||confirmed.content!==content) {
        finish(row,()=>{
          db.prepare("UPDATE post_documents SET modified=?,title=?,review='queued',review_pending=?,lease=NULL,lease_until=NULL WHERE scope=? AND id=?")
            .run(confirmed.modified,confirmed.title,Number(managed(row.id)),row.scope,row.id);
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
      if (!managed(row.id)&&result.data.type==='invoice') {
        archived=await paperless.applyInvoiceMetadata(confirmed,result.data,canWrite,{requireExistingType:result.issues.length>0});
      } else if (!managed(row.id)) {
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
        db.prepare('UPDATE post_documents SET modified=?,title=?,rule_key=? WHERE scope=? AND id=?')
          .run(archived.modified,archived.title,ruleKey,row.scope,row.id);
        const review=saveResult(row,archived,savedDigest,result);
        const irrelevant=Boolean(irrelevantRow.get(row.scope,row.id));
        if(documentRouting&&!irrelevant&&!documentRouting.assigned(row.scope,row.id)){
          const route=routeFor(row.scope,archived,result.data);
          if(route?.target&&(route.origin==='mail'||review==='passed'))
            documentRouting.assign(row.scope,row.id,route.target,route.learned?'HOM-Lernmuster':'HOM-Regel');
        }
        if(local)event(row.scope,row.id,'HOME','local_review');
        if(review==='passed'&&!irrelevant&&!managed(row.id))bookIfEligible(row,archived,result.data);
        track('analyzed',row.id,'Neue Dokumentenprüfung abgeschlossen');
        db.prepare('DELETE FROM post_analysis_parts WHERE scope=? AND document_id=?').run(row.scope,row.id);
        if (!managed(row.id)) event(row.scope,row.id,'HOME',archived.title!==confirmed.title?'title_updated':'title_skipped',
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
        const transient=['garlic_unreachable','garlic_timeout'].includes(err.code)||
          err.code==='garlic_http'&&/HTTP (?:429|5\d\d)\b/.test(err.message);
        // Ein Zeitlimit kostet die KI mehrere Minuten. Nach drei Versuchen pausiert das Dokument einen Tag,
        // statt den übrigen Rückstand immer wieder aufzuhalten.
        const review=!transient&&attempts>=4||err.code==='garlic_timeout'&&attempts>=3?'failed':'queued';
        const message=err.status||['configuration','invalid_response','garlic_http','garlic_timeout','garlic_unreachable'].includes(err.code)
          ? err.message : 'Interner Fehler bei der Dokumentenprüfung.';
        db.prepare('UPDATE post_documents SET review=?,issue=?,attempts=?,retry_at=?,lease=NULL,lease_until=NULL,updated=? WHERE scope=? AND id=?')
          .run(review,message,attempts,Date.now()+(review==='failed'?86400000:30000*2**Math.min(4,attempts-1)),isoNow(),row.scope,row.id);
        event(row.scope,row.id,'HOME',review==='failed'?'failed':'retry',message);
      });
    }
  }

  function sync(forceDiscovery=false,manual=true) {
    const mayRun=()=>ready()&&(manual||automatic);
    if (!mayRun()||current) return current;
    const s=scope();
    if (reviewMode) runJobs();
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
        await trashIrrelevant();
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
        const next=db.prepare("SELECT 1 FROM post_documents WHERE scope=? AND visible=1 AND "+notIrrelevant('post_documents')+" AND retry_at<=? AND ((review='queued' AND attempts=0) OR (review='failed' AND issue IN ('Garlic ist zurzeit nicht erreichbar.','Garlic hat das Zeitlimit überschritten.'))) LIMIT 1").get(s,Date.now());
        if(next){
          clearTimeout(backlogTimer);
          backlogTimer=setTimeout(()=>{backlogTimer=null;if(automatic)sync(false,false);},5000);
          backlogTimer.unref();
        }
      }
    });
    return current;
  }

  // Als nicht relevant markierte Dokumente in den Paperless-Papierkorb legen (wiederherstellbar).
  // Scheitert das Zurückholen, legt HOM nichts mehr in den Papierkorb, bis es wieder einmal geklappt hat.
  const restoreBlocked=()=>db.prepare("SELECT value FROM settings WHERE key='paperless_restore_failed'").get()?.value||null;
  let trashing=null;
  function trashIrrelevant() {
    if (trashing) return trashing;
    if (!paperless.irrelevantTrashEnabled||restoreBlocked()||!approved()||!scope()) return Promise.resolve();
    const s=scope();
    trashing=(async()=>{
      const rows=db.prepare("SELECT d.* FROM post_irrelevant i JOIN post_documents d ON d.scope=i.scope AND d.id=i.document_id "+
        "WHERE i.scope=? AND i.trash='pending' AND d.visible=1 ORDER BY i.at LIMIT 25").all(s);
      const note=db.prepare('UPDATE post_irrelevant SET trash=?,trash_note=?,trash_at=? WHERE scope=? AND document_id=?');
      for (const row of rows) {
        const keep=reason=>{note.run('kept',reason,null,s,row.id);event(s,row.id,'HOME','paperless_trash_skipped',reason);};
        if (row.paid_at) {keep('Zahlung bestätigt, bleibt im Archiv.');continue;}
        if (hasHomLink(row.id)) {keep('Mit einer HOM-Ausgabe verknüpft, bleibt im Archiv.');continue;}
        try {
          await paperless.workflowDocument(row.id);
          // Zwischenzeitlich wieder als relevant markiert oder Freigabe geändert: nichts verschieben.
          if (!approved()||scope()!==s||irrelevantRow.get(s,row.id)?.trash!=='pending') continue;
          await paperless.trashDocument(row.id);
          note.run('trashed',null,isoNow(),s,row.id);
          event(s,row.id,'HOME','paperless_trashed');
        } catch (err) {
          if (err.status===404) {keep('In Paperless nicht mehr gefunden.');continue;}
          note.run('pending',err.message||'Papierkorb nicht erreichbar.',null,s,row.id);
          break; // Paperless gestört: später erneut versuchen.
        }
      }
    })().finally(()=>{trashing=null;});
    return trashing;
  }
  async function restoreTrashed(row) {
    try {
      await paperless.restoreDocument(row.id);
    } catch (err) {
      // Bereits von Hand zurückgeholt? Dann ist es wieder lesbar.
      try {await paperless.workflowDocument(row.id);}
      catch {
        const cause=err.message||'Unbekannter Fehler.';
        db.prepare("INSERT INTO settings(key,value) VALUES('paperless_restore_failed',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(cause);
        throw error('Zurückholen fehlgeschlagen: '+cause+' Im Papierkorb von Paperless lässt es sich weiterhin direkt wiederherstellen, solange die Frist läuft. '+
          'HOM verschiebt bis zu einem erfolgreichen Zurückholen nichts mehr in den Papierkorb.',409);
      }
    }
    db.prepare("DELETE FROM settings WHERE key='paperless_restore_failed'").run();
    db.prepare("UPDATE post_irrelevant SET trash='restored',trash_note=NULL,trash_at=NULL WHERE scope=? AND document_id=?").run(row.scope,row.id);
    event(row.scope,row.id,'HOME','paperless_restored');
  }

  function status() {
    const queueCounts=scope()&&approved()?db.prepare(`SELECT
      COUNT(*) FILTER(WHERE review='queued') AS queued,
      COUNT(*) FILTER(WHERE review='failed') AS failed,
      COUNT(*) FILTER(WHERE review='manual') AS manual,
      MIN(retry_at) FILTER(WHERE review='queued' AND attempts>0) AS retry_at
      FROM post_documents WHERE scope=? AND visible=1`).get(scope()):null;
    return {queueCounts,enabled,automatic,human_review:reviewMode,configured:Boolean(scope()),approved:approved(),garlic_ready:garlic.ready,model:garlic.model,
      readable_archive:Boolean(paperless.readableWorkflow),interval_seconds:interval/1000,
      running:Boolean(current),last_sync:lastSync,error:lastError,progress:processingProgress(),activity:garlic.activity?.()};
  }

  function actionableCount() {
    if (!enabled||!scope()||!approved()) return 0;
    return db.prepare('SELECT COUNT(*) AS n FROM post_documents d WHERE scope=? AND visible=1 AND '+documentFilter('actionable'))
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
      const where=" FROM post_documents WHERE scope=? AND visible=1 AND review IN ('queued','running') AND "+notIrrelevant('post_documents')+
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
      page,page_size:limit,timing:documentsAllowed?require('./post-insights').timing(db,scope()):null,recent:recent.filter(matches),progress:processingProgress(),automatic,running:Boolean(current)};
  }

  function recheckAll(actor) {
    const s=requireAccess();
    if (!garlic.ready||!lastSync) throw error('Vor der Nachprüfung muss ein Paperless-Abgleich erfolgreich abgeschlossen sein.',503);
    const rows=atomic(()=>{
      const queued=db.prepare(
        "UPDATE post_documents SET review='queued',digest=NULL,retry_at=0,attempts=0,issue=NULL,updated=? "+
        "WHERE scope=? AND visible=1 AND review NOT IN ('running','queued') AND "+notIrrelevant('post_documents')+" RETURNING id"
      ).all(isoNow(),s);
      for (const row of queued) {
        if (managed(row.id)&&currentDecision.get(s,row.id))
          db.prepare('UPDATE post_documents SET review_pending=1 WHERE scope=? AND id=?').run(s,row.id);
        event(s,row.id,actor,'manual_retry');
      }
      return queued.length;
    });
    if (current) current.finally(()=>sync());
    else sync();
    return {queued:rows};
  }

  function viewDocument(row) {
    return {id:row.id,title:row.title,review:row.review,archive:row.archive,issue:row.issue,
      analysis:row.analysis?JSON.parse(row.analysis):null,payment:row.payment?JSON.parse(row.payment):null,paid_at:row.paid_at,updated:row.updated,
      irrelevant:irrelevantRow.get(row.scope,row.id)?.reason??null,trash:irrelevantRow.get(row.scope,row.id)?.trash??null};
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
    if (!(Object.hasOwn(filters,category)||reviewMode&&category==='human')||!Number.isSafeInteger(page)||page<1||page>100000)
      throw error('Ungültiger Filter.');
    const s=scope();
    const categories=reviewMode?{...filters,actionable:humanActionable,payments:humanPayments,human:pendingReview}:filters;
    const counts=Object.fromEntries(Object.entries(categories).map(([key,rule])=>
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
    const rows=db.prepare('SELECT *'+documentScope+categories[category]+order+' LIMIT 25 OFFSET ?').all(s,(page-1)*25);
    return {state,counts,items:rows.map(row=>({...viewDocument(row),tasks:tasksFor(s,row.id)})),
      page,total:counts[category],today:today()};
  }

  function reviewBatch() {
    const s=requireAccess();
    const rows=db.prepare('SELECT id'+documentScope+(reviewMode?pendingReview:filters.actionable)+newestUpdated).all(s);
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

  function currentAnalysis(row,raw){
    return ['passed','manual'].includes(row.review)&&row.modified===raw.modified&&row.digest===hash(documentInput(raw));
  }

  function trashedDetail(row) {
    const marked=irrelevantRow.get(row.scope,row.id);
    return {...viewDocument(row),trashed:true,trash_enabled:paperless.irrelevantTrashEnabled,
      irrelevant:{reason:marked.reason,label:irrelevantReasons[marked.reason],actor:marked.actor,at:marked.at,learned:Boolean(marked.learned),
        trash:marked.trash,trash_note:marked.trash_note,trash_at:marked.trash_at},
      url:null,tasks:tasksFor(row.scope,row.id),routing:null,hints:[],payment_revision:null,payment_qr:null,review_control:null,
      mail_contacts:[],mail_ready:false,mail_error:null,
      history:db.prepare('SELECT actor,event,detail,at FROM post_events WHERE scope=? AND document_id=? ORDER BY id DESC LIMIT 100').all(row.scope,row.id)};
  }

  async function detail(id) {
    const trashed=trashedRow.get(requireAccess(),positiveId(id));
    if (trashed) return trashedDetail(trashed);
    const {row,raw}=await accessible(id);
    const tasks=tasksFor(row.scope,row.id).map(task=>({...task,mail:correspondence?.history(task.id)||[],gmail_draft:Boolean(correspondence?.hasDraft(task.id))}));
    const doc=viewDocument(row);
    const decision=managed(row.id)?currentDecision.get(row.scope,row.id):null;
    const fresh=row.modified===raw.modified;
    const proposals=(doc.analysis?.proposals||[]).filter(proposal=>!tasks.some(task=>task.kind===proposal.kind||task.task_type===proposal.kind));
    if (managed(row.id)) for (const task of tasks) {
      const job=getJob.get(task.id);
      if (!job) continue;
      const stored=db.prepare('SELECT details FROM post_tasks WHERE id=?').get(task.id);
      task.ai={state:job.state,gmail:job.gmail,error:job.error,attempts:job.attempts,draft_revision:hash(stored.details)};
    }
    const current=currentAnalysis(row,raw);
    const version=revision(row,raw);
    const paymentQr=current&&!row.review_pending&&(!managed(row.id)||tasks.some(task=>task.kind==='pay'&&task.status!=='done'))
      ?await invoiceQr(doc,raw.content):null;
    const suggestion=routeFor(row.scope,raw,current?doc.analysis:null);
    const hints=current?learning.hints(row.scope,raw,doc.analysis).filter(h=>h.category!=='task'||
      !tasks.some(t=>(t.task_type||t.kind)===h.key)&&!proposals.some(p=>p.kind===h.key&&p.rule_id)):[];
    const assignment=documentRouting?.assigned(row.scope,row.id);
    const routing=documentRouting?{suggestion,assignment,targets:documentRouting.targets(),revision:raw.modified,analysis_revision:version}:null;
    if(routing&&current){
      routing.expense=documentRouting.expense(raw,doc.analysis,assignment??suggestion);
      routing.learning=documentRouting.learningCandidate(raw,doc.analysis);
      if(expenses&&row.review==='passed'&&!routing.expense&&!row.review_pending&&assignment?.target&&doc.analysis?.type==='invoice'){
        routing.booking=expenses.preview(row.scope,raw,doc.analysis,assignment.target);
        if(!routing.booking)routing.bookingNote='Für eine neue Ausgabe fehlen die Paperless-Freigabe oder eindeutige Rechnungsdaten, oder die Rechnung ist bereits erfasst.';
      }
    }
    const marked=irrelevantRow.get(row.scope,row.id);
    const irrelevant=marked?{reason:marked.reason,label:irrelevantReasons[marked.reason],actor:marked.actor,at:marked.at,learned:Boolean(marked.learned),
      trash:marked.trash,trash_note:marked.trash_note,trash_at:marked.trash_at}:null;
    return {...doc,irrelevant,trash_enabled:paperless.irrelevantTrashEnabled,relevance:doc.analysis?.relevance||null,url:raw.url,tasks,routing,hints,payment_revision:current?version:null,payment_qr:paymentQr,review_control:managed(row.id)?{
      pending:Boolean(row.review_pending)||!decision, stale:!fresh,
      decision:decision?{choice:decision.choice,actor:decision.actor,at:decision.at,stale:!fresh||decision.modified!==raw.modified||Boolean(row.review_pending),
        metadata:decision.metadata,metadata_note:decision.metadata_note}:null,
      revision:fresh?version:null,proposals
    }:null,mail_contacts:documentMailContacts(raw.content,doc.analysis?.sender),
      mail_ready:Boolean(correspondence?.ready),mail_error:correspondence?.status()||null,
      history:db.prepare('SELECT actor,event,detail,at FROM post_events WHERE scope=? AND document_id=? ORDER BY id DESC LIMIT 100').all(row.scope,row.id)};
  }

  async function bookExpense(body,actor){
    const {row,raw}=await accessible(body.id);
    if(!currentAnalysis(row,raw)||row.review!=='passed'||row.review_pending||revision(row,raw)!==body.analysis_revision)
      throw error('Die Dokumentenprüfung ist nicht mehr aktuell.',409);
    const target=documentRouting.assigned(row.scope,row.id)?.target;
    return atomic(()=>{
      const saved=expenses.book(row.scope,raw,viewDocument(row).analysis,target,body,actor);
      event(row.scope,row.id,actor,'expense_booked',String(saved.id));
      return saved;
    });
  }

  async function learnHistory(after=0){
    const s=requireAccess();
    if(!learning.enabled(s))throw error('Lernen ist pausiert.',409);
    if(!Number.isSafeInteger(after)||after<0)throw error('Ungültiger Startpunkt.');
    const batch=db.prepare("SELECT r.document_id AS id FROM post_document_routing r JOIN post_documents d ON d.id=r.document_id AND d.scope=r.scope "+
      "WHERE r.scope=? AND r.document_id>? AND d.visible=1 AND d.review IN ('passed','manual') AND json_extract(d.analysis,'$.type')='invoice' "+
      "AND r.actor NOT IN ('HOM-Regel','HOM-Lernmuster') AND NOT EXISTS (SELECT 1 FROM post_learning l WHERE l.scope=r.scope AND l.document_id=r.document_id AND l.topic='assignment') "+
      "ORDER BY r.document_id LIMIT 31").all(s,after);
    const result={added:0,skipped:0,next:batch.length>30?batch[29].id:null};
    for(const entry of batch.slice(0,30)){
      let doc;
      try{doc=await accessible(entry.id);}catch(e){if(![403,404].includes(e.status))throw e;}
      if(s!==requireAccess()||!learning.enabled(s))throw error('Freigabe oder Lernmodus geändert.',409);
      const assignment=documentRouting.assigned(s,entry.id);
      if(!doc||!assignment?.target||['HOM-Regel','HOM-Lernmuster'].includes(assignment.actor)||!currentAnalysis(doc.row,doc.raw)){
        result.skipped++;continue;
      }
      const a=viewDocument(doc.row).analysis;
      const ref=documentRouting.proposal(doc.raw,a)?.unmatched&&documentRouting.learningCandidate(doc.raw,a);
      if(learning.assign(doc.row,doc.raw,a,ref,assignment.target))result.added++;
      else result.skipped++;
    }
    return result;
  }

  function retryTechnical(actor){
    const s=requireAccess();
    if(!garlic.ready)throw error('Garlic ist nicht eingerichtet.',503);
    const queued=atomic(()=>{
      const rows=db.prepare("UPDATE post_documents SET review='queued',retry_at=0,attempts=0,issue=NULL,updated=?,review_priority=1 "+
        "WHERE scope=? AND id IN (SELECT id FROM post_documents WHERE scope=? AND visible=1 AND review='failed' AND "+notIrrelevant('post_documents')+" AND retry_at<=? "+
        "AND issue IN ('Garlic ist zurzeit nicht erreichbar.','Garlic hat das Zeitlimit überschritten.') ORDER BY retry_at,id LIMIT 20) RETURNING id").all(isoNow(),s,s,Date.now());
      for(const row of rows)event(s,row.id,actor,'manual_retry');
      return rows.length;
    });
    if(queued){if(current)current.finally(()=>sync());else sync();}
    return {queued};
  }

  function smartOverview(){
    const s=requireAccess();
    return require('./post-insights').overview(db,s,today(),reviewMode?humanPayments:filters.payments,learningOverview(),expenses.list(s));
  }
  const removeExpenseRule=key=>expenses.remove(requireAccess(),key);

  async function assignDocument(id,body,actor){
    if(!documentRouting)throw error('Belegzuordnung ist nicht eingerichtet.',503);
    const {row,raw}=await accessible(id);
    if(typeof body?.revision!=='string'||raw.modified!==body.revision)throw error('Der Paperless-Beleg hat sich geändert. Bitte neu laden.',409);
    if((body.remember===true||body.expense_id!=null)&&!currentAnalysis(row,raw)||
      body.analysis_revision!==undefined&&body.analysis_revision!==revision(row,raw))
      throw error('Die Dokumentenprüfung ist nicht mehr aktuell. Bitte neu laden.',409);
    const assignment=atomic(()=>{
      const selected=documentRouting.assign(row.scope,row.id,body.target,actor);
      const analysis=viewDocument(row).analysis;
      const ref=currentAnalysis(row,raw)&&body.analysis_revision===revision(row,raw)&&
        documentRouting.proposal(raw,analysis)?.unmatched&&documentRouting.learningCandidate(raw,analysis);
      const valid=currentAnalysis(row,raw)&&body.analysis_revision===revision(row,raw);
      learning.assign(row,raw,analysis,ref,valid&&body.remember!==true?selected.target:null);
      if(body.remember===true){
        documentRouting.learn(raw,analysis,body.target);
      }
      if(body.expense_id!=null){
        documentRouting.linkExpense(raw,analysis,selected,body.expense_id);
      }
      return selected;
    });
    return assignment;
  }

  async function preview(id) {
    const {row,raw}=await accessible(id);
    const binary=await paperless.workflowPreview(raw);
    if (requireAccess()!==row.scope) throw error('Die Paperless-Freigabe hat sich geändert.',409);
    return binary;
  }

  function requireReview(id) {
    const s=requireAccess();
    if (!(id===undefined?reviewMode:managed(id))) throw error('Die neue Dokumentenprüfung ist hier nicht aktiviert.',409);
    return s;
  }

  function listRules() { return rules.list(requireReview()); }
  function saveRule(input,actor) { return rules.save(requireReview(),input,actor); }

  function ruleCandidate(row,input,actor) {
    requireReview(row.id);
    const decision=currentDecision.get(row.scope,row.id);
    const task=db.prepare('SELECT * FROM post_tasks WHERE scope=? AND document_id=? AND id=?')
      .get(row.scope,row.id,positiveId(input.task_id,'Aufgabe'));
    if (!decision||row.review_pending||!task?.custom) throw error('Speichert zuerst die Prüfentscheidung und die korrigierte Aufgabe.',409);
    const analysis=JSON.parse(row.analysis||'{}');
    const {task_type}=JSON.parse(task.details||'{}');
    const rule=rules.save(row.scope,{
      name:task.title,position:100,active:false,document_type:analysis.type||'',field:'sender',
      contains_text:input.contains_text,kind:task_type||task.kind,description:task.description,priority:task.priority
    },actor,decision.request_id);
    return {notice:'Korrektur als inaktiven Regelentwurf vorgemerkt.',rule};
  }

  async function decide(row,raw,body,actor) {
    const s=requireReview(row.id),id=row.id;
    const {request_id,choice,task_types=[],review_revision,write_metadata=false}=body;
    if (typeof request_id!=='string'||!/^[a-f0-9-]{36}$/i.test(request_id)||!decisionChoices.includes(choice)||
        !Array.isArray(task_types)||task_types.length>Object.keys(kinds).length||
        task_types.some(type=>!Object.hasOwn(kinds,type))||new Set(task_types).size!==task_types.length||
        (choice==='tasks')!==Boolean(task_types.length)||typeof write_metadata!=='boolean'||write_metadata&&choice!=='archive')
      throw error('Wählt eine gültige Entscheidung und die dazugehörigen Aufgaben.');
    const requestHash=hash([choice,[...task_types].sort(),review_revision,write_metadata]);
    const decision=atomic(()=>{
      const previous=db.prepare('SELECT * FROM post_decisions WHERE request_id=?').get(request_id);
      if (previous) {
        if (previous.scope!==s||previous.document_id!==id||previous.actor!==actor||previous.request_hash!==requestHash)
          throw error('Diese Speichervorgangs-ID ist bereits vergeben.',409);
        return previous;
      }
      const latest=db.prepare('SELECT * FROM post_documents WHERE scope=? AND id=? AND visible=1').get(s,id);
      if (!latest||latest.modified!==raw.modified||revision(latest,raw)!==review_revision||
          ['queued','running'].includes(latest.review)||!latest.review_pending&&currentDecision.get(s,id))
        throw error('Die Prüfgrundlage hat sich geändert. Öffnet die aktuelle Dokumentfassung.',409);
      if (write_metadata&&latest.review!=='passed') throw error('Metadaten können nach erfolgreicher KI-Prüfung übernommen werden.',409);
      const data=JSON.parse(latest.analysis||'{}');
      const available=new Map((data.proposals||[]).map(proposal=>[proposal.kind,proposal]));
      const at=isoNow();
      const metadata=write_metadata?'pending':null;
      db.prepare(`INSERT INTO post_decisions(request_id,scope,document_id,revision,modified,actor,at,choice,request_hash,metadata)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(request_id,s,id,review_revision,raw.modified,actor,at,choice,requestHash,metadata);
      for (const kind of task_types) {
        const proposal=available.get(kind);
        if (!proposal||kind==='pay'&&(!latest.payment||latest.paid_at||latest.review!=='passed')||
            tasksFor(s,id).some(task=>task.kind===kind||task.task_type===kind))
          throw error('Ein gewählter Vorschlag ist nicht mehr verfügbar.',409);
        const details=JSON.stringify({task_type:kind});
        const added=db.prepare(`INSERT INTO post_tasks(scope,document_id,kind,title,description,priority,due,details,custom)
          VALUES(?,?,?,?,?,?,?,?,1)`).run(s,id,kind,kinds[kind],proposal.description,proposal.priority,proposal.due??null,details);
        if (draftKinds.has(kind))
          db.prepare('INSERT INTO post_ai_tasks(task_id,decision_id,updated) VALUES(?,?,?)').run(added.lastInsertRowid,request_id,at);
        event(s,id,actor,'task_created',String(added.lastInsertRowid));
      }
      if(currentAnalysis(latest,raw)){
        for(const kind of task_types)learning.task(latest,raw,data,kind,true);
      }
      data.proposals=[];
      db.prepare('UPDATE post_documents SET review_pending=0,analysis=?,updated=? WHERE scope=? AND id=?')
        .run(JSON.stringify(data),at,s,id);
      event(s,id,actor,'review_decision',choice);
      const booked=choice!=='none'&&latest.review==='passed'&&currentAnalysis(latest,raw)&&bookIfEligible(latest,raw,data);
      return {request_id,metadata,booked};
    });
    let notice='Prüfentscheidung gespeichert.';
    if (write_metadata&&decision.metadata==='pending') notice=await archiveMetadata(row,raw,request_id,actor);
    if(decision.booked)notice+=' Ausgabe automatisch gebucht.';
    return {ok:true,notice};
  }

  const archiveBusy=new Set();
  async function archiveMetadata(row,raw,requestId,actor) {
    if (archiveBusy.has(requestId)) return 'Prüfentscheidung gespeichert. Paperless wird aktualisiert.';
    archiveBusy.add(requestId);
    let status='failed',note;
    const decision=db.prepare('SELECT * FROM post_decisions WHERE request_id=?').get(requestId);
    const expectedModified=decision.applied_modified??decision.modified;
    const stillCurrent=()=>approved()&&scope()===row.scope&&currentDecision.get(row.scope,row.id)?.request_id===requestId&&
      Boolean(db.prepare(`SELECT 1 FROM post_documents WHERE scope=? AND id=? AND visible=1
        AND review_pending=0 AND review='passed' AND modified=?`).get(row.scope,row.id,expectedModified));
    try {
      if (!stillCurrent()||raw.modified!==expectedModified) throw error('Das Dokument muss erneut geprüft werden.',409);
      const data=JSON.parse(row.analysis||'{}');
      const result=data.type==='invoice'?await paperless.applyInvoiceMetadata(raw,data,stillCurrent):
        await paperless.applyDocumentTitle(raw,data,types[data.type],stillCurrent);
      if (!result||result.content!==raw.content||!stillCurrent()) throw error('Das Dokument hat sich während der Aktualisierung geändert.',409);
      note=result.naming_note||'Freigegebene Metadaten in Paperless aktualisiert.';
      status=result.metadata_partial?'partial':result.metadata_error||/deaktiviert|nicht freigegeben|fehlt|fehlen|nicht übernommen|nicht bestätigen/.test(note)?'failed':'saved';
      atomic(()=>{
        db.prepare('UPDATE post_documents SET title=?,modified=?,archive=?,digest=?,updated=? WHERE scope=? AND id=?')
          .run(result.title,result.modified,archiveState(result),hash(documentInput(result)),isoNow(),row.scope,row.id);
        db.prepare('UPDATE post_decisions SET applied_modified=? WHERE request_id=?').run(result.modified,requestId);
      });
    } catch (err) {
      note=err.status?err.message:'Paperless konnte nicht aktualisiert werden.';
    } finally {archiveBusy.delete(requestId);}
    db.prepare('UPDATE post_decisions SET metadata=?,metadata_note=? WHERE request_id=?').run(status,note,requestId);
    event(row.scope,row.id,actor,'review_metadata',note);
    return 'Prüfentscheidung gespeichert. '+note;
  }

  function listAiTasks(page=1) {
    const s=requireReview();
    if (!Number.isSafeInteger(page)||page<1||page>100000) throw error('Ungültige Seite.');
    const from=`FROM post_ai_tasks j JOIN post_tasks t ON t.id=j.task_id
      JOIN post_documents d ON d.scope=t.scope AND d.id=t.document_id WHERE t.scope=? AND d.visible=1`;
    const gmail=db.prepare("SELECT 1 FROM sqlite_schema WHERE name='post_gmail_drafts'").get()
      ?"CASE WHEN j.gmail='saved' AND NOT EXISTS (SELECT 1 FROM post_gmail_drafts WHERE task_id=j.task_id) THEN 'cleared' ELSE j.gmail END"
      :'j.gmail';
    const delivery=db.prepare("SELECT 1 FROM sqlite_schema WHERE name='post_correspondence_messages'").get()
      ?"(SELECT m.state FROM post_correspondence_messages m WHERE m.task_id=t.id AND m.direction='out' ORDER BY m.id DESC LIMIT 1)"
      :'NULL';
    const items=db.prepare(`SELECT j.task_id,j.state,j.attempts,j.error,${gmail} AS gmail,j.updated,t.title,t.document_id,d.title AS document_title,
      ${delivery} AS delivery
      ${from} ORDER BY j.updated DESC,j.task_id DESC LIMIT 25 OFFSET ?`).all(s,(page-1)*25);
    return {items,page,total:db.prepare('SELECT COUNT(*) AS n '+from).get(s).n};
  }

  function retryJob(row,raw,taskId) {
    requireReview(row.id);
    const task=db.prepare('SELECT id FROM post_tasks WHERE scope=? AND document_id=? AND id=?')
      .get(row.scope,row.id,positiveId(taskId,'Aufgabe'));
    const job=task&&getJob.get(task.id);
    if (!job) throw error('KI-Auftrag nicht gefunden.',404);
    const source=db.prepare('SELECT modified,applied_modified FROM post_decisions WHERE request_id=?').get(job.decision_id);
    if (![source.modified,source.applied_modified].includes(raw.modified)) {
      const decision=currentDecision.get(row.scope,row.id);
      if (!decision||row.review_pending||![decision.modified,decision.applied_modified].includes(raw.modified))
        throw error('Bestätigt zuerst die aktuelle Dokumentfassung.',409);
      if (!['failed','waiting_gmail'].includes(job.state)) throw error('Dieser Auftrag kann derzeit nicht erneut ausgeführt werden.',409);
      db.prepare('UPDATE post_ai_tasks SET decision_id=? WHERE task_id=?').run(decision.request_id,task.id);
      setJobMail(task.id,'waiting_input','incomplete','Prüft den vorhandenen Entwurf anhand der aktuellen Dokumentfassung und speichert ihn erneut.');
      return {notice:'Auftrag zur manuellen Entwurfsprüfung geöffnet.'};
    }
    if (!db.prepare(`UPDATE post_ai_tasks SET state='queued',attempts=0,next_at=0,error=NULL,updated=?
      WHERE task_id=? AND state IN ('failed','waiting_gmail')`).run(isoNow(),task.id).changes)
      throw error('Dieser Auftrag kann derzeit nicht erneut ausgeführt werden.',409);
    return {notice:'Auftrag zur Wiederholung vorgemerkt.'};
  }

  function runJobs() {
    if (jobRun||!reviewMode||!enabled||!scope()||!approved()) return jobRun;
    const s=scope();
    const start=Date.now();
    const job=atomic(()=>{
      const onlyPilot=pilot?' AND t.document_id IN (SELECT value FROM json_each(?))':'';
      const row=db.prepare(`SELECT j.*,t.document_id,t.title,t.description,t.kind
        FROM post_ai_tasks j JOIN post_tasks t ON t.id=j.task_id
        JOIN post_documents d ON d.scope=t.scope AND d.id=t.document_id
        WHERE t.scope=? AND d.visible=1 AND t.status<>'done' AND
          ((j.state='queued' AND j.next_at<=?) OR (j.state='running' AND j.lease_until<=?))${onlyPilot}
        ORDER BY j.updated,j.task_id LIMIT 1`).get(s,start,start,...(pilot?[JSON.stringify([...pilotIds])]:[]));
      if (!row||!managed(row.document_id)||mailBusy.has(row.task_id)) return null;
      row.lease=randomUUID();
      db.prepare("UPDATE post_ai_tasks SET state='running',attempts=attempts+1,lease=?,lease_until=?,updated=? WHERE task_id=?")
        .run(row.lease,start+600000,isoNow(),row.task_id);
      return row;
    });
    if (!job) return;
    mailBusy.add(job.task_id);
    jobRun=processJob(job,s).finally(()=>{mailBusy.delete(job.task_id);jobRun=null;});
    return jobRun;
  }

  async function verifyJob(job,s) {
    const {row,raw}=await accessible(job.document_id);
    const source=db.prepare('SELECT * FROM post_decisions WHERE request_id=? AND scope=?').get(job.decision_id,s);
    if (row.scope!==s||!source||![source.modified,source.applied_modified].includes(raw.modified))
      throw error('Das Original wurde nach der Freigabe geändert. Prüft es vor der weiteren Bearbeitung.',409);
    return {row,raw};
  }

  async function processJob(job,s) {
    const finish=(state,gmail,message=null,next=0)=>db.prepare(`UPDATE post_ai_tasks SET state=?,gmail=?,error=?,next_at=?,
      lease=NULL,lease_until=NULL,updated=? WHERE task_id=? AND lease=?`).run(state,gmail,message,next,isoNow(),job.task_id,job.lease);
    let gmail=job.gmail;
    try {
      const {row,raw}=await verifyJob(job,s);
      let task=db.prepare('SELECT * FROM post_tasks WHERE id=?').get(job.task_id);
      let details=JSON.parse(task.details||'{}');
      if (!details.draft) {
        if (!garlic.ready) throw error('Garlic ist nicht eingerichtet.',503);
        const data=JSON.parse(row.analysis||'{}');
        const result=await garlic.draftTask({kind:job.kind,description:job.description,title:raw.title,
          sender:data.sender,reference:data.invoice_number,subject:data.subject,summary:data.summary,
          cancellation:job.kind==='cancel'?data.cancellation:undefined});
        await verifyJob(job,s);
        task=db.prepare('SELECT * FROM post_tasks WHERE id=?').get(job.task_id);
        if (task.status==='done'||getJob.get(job.task_id)?.lease!==job.lease)
          throw error('Der Auftrag wurde zwischenzeitlich geändert.',409);
        details=JSON.parse(task.details||'{}');
        if (typeof result?.subject!=='string'||typeof result?.text!=='string'||!result.subject.trim()||!result.text.trim())
          throw error('Garlic hat keinen vollständigen Entwurf geliefert.',502);
        details.draft=parseDraft({...result,recipient:data.sender,email:documentMailContacts(raw.content,data.sender).suggested||''});
        db.prepare('UPDATE post_tasks SET details=? WHERE id=?').run(JSON.stringify(details),task.id);
      }
      if (!details.draft.email||!details.draft.subject||!details.draft.text) return finish('waiting_input','incomplete','Ergänzt Adresse, Betreff und Nachricht.');
      if (!correspondence?.ready) return finish('waiting_gmail','unavailable','Gmail ist für HOM noch nicht eingerichtet.');
      await verifyJob(job,s);
      task=db.prepare('SELECT * FROM post_tasks WHERE id=?').get(task.id);
      if (task.status==='done'||getJob.get(task.id)?.lease!==job.lease) throw error('Der Auftrag wurde zwischenzeitlich geändert.',409);
      const saved=await correspondence.saveDraft(task,{...details.draft,reply_id:details.draft.reply_id??undefined},()=>preview(job.document_id));
      gmail=saved.gmail_saved?'saved':'failed';
      if (!saved.gmail_saved) throw error(saved.notice,502);
      finish('ready',gmail,saved.notice);
    } catch (err) {
      const terminal=[403,404,409].includes(err.status)||job.attempts>=3;
      finish(terminal?'failed':'queued',gmail,err.status||err.code?.startsWith('garlic_')?err.message:'Der KI-Auftrag konnte nicht abgeschlossen werden.',
        terminal?0:Date.now()+30000*2**job.attempts);
    }
  }

  async function correspond(id,taskId,input,actor) {
    const {row}=await accessible(id);
    let task=db.prepare('SELECT * FROM post_tasks WHERE scope=? AND document_id=? AND id=?')
      .get(row.scope,row.id,positiveId(taskId,'Aufgabe'));
    if (!task) throw error('Aufgabe nicht gefunden.',404);
    if (!correspondence) throw error('Korrespondenz ist noch nicht eingerichtet.',503);
    const job=managed(row.id)?getJob.get(task.id):null;
    const changing=input?.action==='draft'||input?.action==='send';
    if (changing&&(mailBusy.has(task.id)||job?.state==='running'&&job.lease_until>Date.now())) throw error('Die Korrespondenz wird gerade bearbeitet.',409);
    if (changing) mailBusy.add(task.id);
    try {
      if (job&&changing) {
        await verifyJob({...job,document_id:row.id},row.scope);
        task=db.prepare('SELECT * FROM post_tasks WHERE id=?').get(task.id);
      }
      switch (input?.action) {
        case 'draft': {
          const details=JSON.parse(task.details||'{}');
          details.draft={...parseDraft(input),attachment:input.attachment===true,reply_id:input.reply_id??null};
          if (job&&input.draft_revision!==hash(task.details))
            throw error('Der Entwurf hat sich geändert. Öffnet die Aufgabe erneut.',409);
          db.prepare('UPDATE post_tasks SET details=?,custom=1 WHERE id=?').run(JSON.stringify(details),task.id);
          if (!details.draft.email||!details.draft.subject||!details.draft.text) {
            if (job) setJobMail(task.id,'waiting_input','incomplete','Ergänzt Adresse, Betreff und Nachricht.');
            return {notice:'Entwurf in HOM gespeichert. Gmail benötigt Adresse, Betreff und Nachricht.'};
          }
          if (!correspondence.ready) {
            if (job) setJobMail(task.id,'waiting_gmail','unavailable','Gmail ist für HOM noch nicht eingerichtet.');
            return {notice:'Entwurf in HOM gespeichert. Gmail ist zurzeit nicht eingerichtet.'};
          }
          if (job) setJobMail(task.id,'waiting_gmail','pending',null);
          const saved=await correspondence.saveDraft(task,input,()=>preview(row.id));
          if (job) setJobMail(task.id,saved.gmail_saved?'ready':'waiting_gmail',saved.gmail_saved?'saved':'failed',saved.notice);
          return saved;
        }
        case 'send': {
          if (job) {
            const saved=JSON.parse(task.details||'{}').draft;
            const supplied={...parseDraft(input),attachment:input.attachment===true,reply_id:input.reply_id??null};
            const current=saved&&{...parseDraft(saved),attachment:saved.attachment===true,reply_id:saved.reply_id??null};
            if (input.confirm_send!==true||input.draft_revision!==hash(task.details)||!current||hash(current)!==hash(supplied))
              throw error('Speichert die aktuelle Entwurfsfassung und bestätigt ihren Versand ausdrücklich.',409);
          }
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
    } finally {if (changing) mailBusy.delete(task.id);}
  }

  function setJobMail(id,state,gmail,message) {
    db.prepare(`UPDATE post_ai_tasks SET state=?,gmail=?,error=?,lease=NULL,lease_until=NULL,updated=?
      WHERE task_id=?`).run(state,gmail,message,isoNow(),id);
  }

  function parseTask(input) {
    const title=typeof input.title==='string'?input.title.trim():'';
    const description=typeof input.description==='string'?input.description.trim():'';
    const due=input.due||null;
    if (!title||title.length>140||description.length>1000||!priorities.includes(input.priority)||
        !statuses.includes(input.status)||due!==null&&!isoDate(due)) throw error('Aufgabenangaben sind ungültig.');
    return {title,description,due};
  }

  // Open proposals on old documents (see oldCutoff). Without apply it only counts. Nothing is
  // learned from this bulk step: it says "too old", not "never needed for this sender".
  function staleProposals(apply=false,actor='HOM') {
    const s=scope();
    if (!s) throw error('Paperless ist nicht eingerichtet.',409);
    const before=oldCutoff();
    const rows=db.prepare(`SELECT d.id,d.analysis FROM post_documents d WHERE d.scope=? AND d.visible=1
      AND d.review NOT IN ('queued','running') AND coalesce(json_array_length(d.analysis,'$.proposals'),0)>0
      AND coalesce(json_extract(d.analysis,'$.invoice_date'),json_extract(d.analysis,'$.document_created'),
        CASE WHEN d.title GLOB '[12][0-9][0-9][0-9]-[01][0-9]-[0-3][0-9]*' THEN substr(d.title,1,10) END)<? AND ${notIrrelevant('d')}`)
      .all(s,before).filter(row=>!managed(row.id));
    const found=rows.map(row=>{
      const analysis=JSON.parse(row.analysis);
      return {id:row.id,analysis,drop:analysis.proposals.filter(proposal=>!keepOldProposal(proposal.kind))};
    }).filter(item=>item.drop.length);
    const proposals=found.reduce((sum,item)=>sum+item.drop.length,0);
    if (apply&&found.length) atomic(()=>{
      const update=db.prepare('UPDATE post_documents SET analysis=?,updated=? WHERE scope=? AND id=?');
      for (const {id,analysis,drop} of found) {
        analysis.proposals=analysis.proposals.filter(proposal=>keepOldProposal(proposal.kind));
        analysis.dismissed_proposals=[...new Set([...(analysis.dismissed_proposals||[]),...drop.map(proposal=>proposal.kind)])];
        update.run(JSON.stringify(analysis),isoNow(),s,id);
        event(s,id,actor,'proposal_discarded','Altbestand vor '+before+': '+drop.map(proposal=>kinds[proposal.kind]||proposal.kind).join(', '));
      }
    });
    return {before,documents:found.length,proposals,applied:Boolean(apply)};
  }

  async function change(id,body,actor) {
    if (!body||typeof body!=='object'||Array.isArray(body)) throw error('Ungültige Änderung.');
    const inTrash=trashedRow.get(requireAccess(),positiveId(id));
    if (inTrash) {
      if (body.action!=='relevant') throw error('Das Dokument liegt im Paperless-Papierkorb. Zuerst mit „Doch relevant“ zurückholen.',409);
      await restoreTrashed(inTrash);
    }
    const {row,raw}=await accessible(id);
    const s=row.scope;
    id=row.id;
    if (body.action==='decision') return decide(row,raw,body,actor);
    if (body.action==='ai_retry') return retryJob(row,raw,body.task_id);
    if (body.action==='rule_candidate') {
      if (raw.modified!==row.modified) throw error('Das Original wurde geändert.',409);
      return ruleCandidate(row,body,actor);
    }
    if (body.action==='archive_retry') {
      requireReview(id);
      const decision=currentDecision.get(s,id);
      if (!decision?.metadata||decision.metadata==='saved') throw error('Keine offene Rückschreibung vorhanden.',409);
      return {notice:await archiveMetadata(row,raw,decision.request_id,actor)};
    }
    if (body.action==='rename') {
      if (managed(id)) throw error('Bestätigt die Rückschreibung im Rahmen der Archiventscheidung.',409);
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
    let notice=null;
    atomic(()=>{
      const latest=db.prepare('SELECT * FROM post_documents WHERE scope=? AND id=? AND visible=1').get(s,id);
      if (!latest) throw error('Dokument im Posteingang nicht verfügbar.',409);
      switch (body.action) {
        case 'retry':
          if (latest.review==='running') throw error('Die Prüfung läuft bereits.',409);
          db.prepare("UPDATE post_documents SET review='queued',digest=NULL,review_pending=?,review_priority=2,retry_at=0,attempts=0,issue=NULL,updated=? WHERE scope=? AND id=?")
            .run(Number(managed(id)),isoNow(),s,id);
          event(s,id,actor,'manual_retry');
          break;
        case 'approve':
          if (managed(id)) throw error('Wählt eine Entscheidung in der Dokumentenprüfung.');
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
          if(currentAnalysis(latest,raw)){
            const old=viewDocument(latest);
            learning.corrections(latest,raw,old.analysis,{invoice_number:old.analysis?.invoice_number,
              recipient:old.analysis?.payment_recipient,...old.payment,invoice_date:old.analysis?.invoice_date},
              {...payment,invoice_date:invoiceDate});
          }
          const analysis={...JSON.parse(latest.analysis||'{}'),invoice_number:invoice||null,invoice_date:invoiceDate,payment_recipient:recipient,payment_suggestion:undefined};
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
          if (!latest.payment||latest.review!=='passed'||!currentAnalysis(latest,raw)||
              body.payment_revision!==undefined&&body.payment_revision!==revision(latest,raw)||
              managed(id)&&!db.prepare("SELECT 1 FROM post_tasks WHERE scope=? AND document_id=? AND kind='pay'").get(s,id))
            throw error('Zahlungsangaben müssen vor der Bestätigung geprüft werden.',409);
          db.prepare('UPDATE post_documents SET paid_at=?,updated=? WHERE scope=? AND id=?').run(isoNow(),isoNow(),s,id);
          const completedPayments=db.prepare("SELECT id FROM post_tasks WHERE scope=? AND document_id=? AND kind='pay' AND status<>'done'").all(s,id);
          db.prepare("UPDATE post_tasks SET status='done' WHERE scope=? AND document_id=? AND kind='pay'").run(s,id);
          for(const task of completedPayments) correspondence?.queueCompletion?.(task.id);
          event(s,id,actor,'payment_confirmed','Zahlungsaufgabe abgeschlossen. Weitere Aufgaben bleiben ihrem jeweiligen Status zugeordnet.');
          break;
        case 'irrelevant': {
          if (!Object.hasOwn(irrelevantReasons,body.reason)) throw error('Wählt einen Grund: nicht für dieses Haus oder nur Information/AGB.');
          markIrrelevant(latest,body.reason,actor);
          const learned=currentAnalysis(latest,raw)&&learning.dismiss(latest,raw,JSON.parse(latest.analysis||'{}'),body.reason);
          notice=learned?'Als nicht relevant markiert. HOM merkt sich Absender und Dokumentart.':
            'Als nicht relevant markiert. Zum Mitlernen braucht HOM eine abgeschlossene KI-Prüfung mit erkanntem Absender.';
          break;
        }
        case 'relevant': {
          const marked=irrelevantRow.get(s,id);
          if (!marked) return;
          const closed=JSON.parse(marked.closed_tasks||'[]');
          if (closed.length) db.prepare("UPDATE post_tasks SET status='open' WHERE scope=? AND document_id=? AND status='done' AND id IN (SELECT value FROM json_each(?))")
            .run(s,id,JSON.stringify(closed));
          db.prepare('DELETE FROM post_irrelevant WHERE scope=? AND document_id=?').run(s,id);
          if (currentAnalysis(latest,raw)) learning.dismiss(latest,raw,JSON.parse(latest.analysis||'{}'),null);
          event(s,id,actor,'marked_relevant',marked.reason);
          notice='Wieder als relevant markiert.'+(closed.length?' Geschlossene Aufgaben sind wieder offen.':'');
          break;
        }
        case 'discard_proposal': {
          if (latest.review==='queued'||latest.review==='running'||raw.modified!==latest.modified)
            throw error('Die aktuelle Dokumentfassung muss zuerst geprüft werden.',409);
          const analysis=JSON.parse(latest.analysis||'{}');
          if (!analysis.proposals?.some(proposal=>proposal.kind===body.task_type)) return;
          analysis.proposals=analysis.proposals.filter(proposal=>proposal.kind!==body.task_type);
          analysis.dismissed_proposals=[...new Set([...(analysis.dismissed_proposals||[]),body.task_type])];
          db.prepare('UPDATE post_documents SET analysis=?,updated=? WHERE scope=? AND id=?').run(JSON.stringify(analysis),isoNow(),s,id);
          event(s,id,actor,'proposal_discarded',body.task_type);
          if(currentAnalysis(latest,raw))learning.task(latest,raw,analysis,body.task_type,false);
          break;
        }
        case 'task': {
          const fields=parseTask(body);
          const type=body.task_type||'other';
          if (!Object.hasOwn(kinds,type)) throw error('Ungültige Aufgabenart.');
          const analysis=JSON.parse(latest.analysis||'{}');
          if (body.proposal&&managed(id)) throw error('Wählt Folgeaufgaben in der Dokumentenprüfung aus.');
          if (body.proposal&&(latest.review==='queued'||latest.review==='running'||raw.modified!==latest.modified))
            throw error('Die aktuelle Dokumentfassung muss zuerst geprüft werden.',409);
          const address=String(body.draft_email??'').trim();
          if (type==='repair'&&address&&(address.length>254||!(/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/).test(address)))
            throw error('Die E-Mail-Adresse ist ungültig.');
          const draft=type==='repair'?{
            email:body.draft_email===undefined?undefined:address||null,
            recipient:String(body.draft_recipient||analysis.sender||'').trim().slice(0,180),
            subject:String(body.draft_subject||fields.title).trim().slice(0,180),
            text:String(body.draft_text||repairText(analysis,fields.description)).slice(0,6000)
          }:null;
          const details={task_type:type,draft};
          if (body.task_id!==undefined) {
            const taskId=positiveId(body.task_id,'Aufgabe');
            const previous=db.prepare('SELECT * FROM post_tasks WHERE scope=? AND document_id=? AND id=?').get(s,id,taskId);
            if (!previous) throw error('Aufgabe nicht gefunden.',404);
            if (latest.paid_at&&previous.kind==='pay'&&body.status!=='done') throw error('Diese Zahlung wurde bereits bestätigt.',409);
            const oldDraft=JSON.parse(previous.details||'{}').draft;
            const before=JSON.parse(previous.details||'{}').task_type||previous.kind;
            if(before!==type&&currentAnalysis(latest,raw))learning.task(latest,raw,analysis,before,null);
            if (getJob.get(taskId)) {
              if (type!==(JSON.parse(previous.details||'{}').task_type||previous.kind))
                throw error('Die Art eines bestätigten KI-Auftrags ist festgelegt.',409);
              details.draft=oldDraft??null;
            } else if (oldDraft&&body.draft_subject===undefined&&body.draft_text===undefined&&body.draft_email===undefined)
              details.draft=oldDraft;
            else if (draft&&draft.email===undefined) draft.email=oldDraft?.email;
            db.prepare('UPDATE post_tasks SET title=?,description=?,priority=?,due=?,status=?,details=?,custom=1 WHERE id=?')
              .run(fields.title,fields.description,body.priority,fields.due,body.status,JSON.stringify(details),taskId);
            if (body.status==='done'&&previous.status!=='done') correspondence?.queueCompletion?.(taskId);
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
          if(currentAnalysis(latest,raw))learning.task(latest,raw,analysis,type,true);
          break;
        }
        // One decision for all open proposals of a document, so a batch can move on in one click.
        case 'accept_proposals':
        case 'discard_proposals': {
          if (managed(id)) throw error('Wählt Folgeaufgaben in der Dokumentenprüfung aus.');
          if (latest.review==='queued'||latest.review==='running'||raw.modified!==latest.modified)
            throw error('Die aktuelle Dokumentfassung muss zuerst geprüft werden.',409);
          const analysis=JSON.parse(latest.analysis||'{}');
          const open=(analysis.proposals||[]).filter(proposal=>Object.hasOwn(kinds,proposal.kind));
          if (!open.length) {notice='Keine offenen Vorschläge mehr.';break;}
          const learn=currentAnalysis(latest,raw);
          if (body.action==='accept_proposals') {
            let created=0;
            for (const proposal of open) {
              if (proposal.kind==='pay'&&(!latest.payment||latest.paid_at||latest.review!=='passed')) continue;
              const description=String(proposal.description||'').slice(0,1000);
              const draft=proposal.kind==='repair'?{recipient:String(analysis.sender||'').trim().slice(0,180),subject:kinds.repair,text:repairText(analysis,description)}:null;
              const added=db.prepare('INSERT INTO post_tasks(scope,document_id,kind,title,description,priority,due,status,details,custom) VALUES(?,?,?,?,?,?,?,?,?,1) ON CONFLICT(scope,document_id,kind) DO NOTHING')
                .run(s,id,proposal.kind,kinds[proposal.kind],description,priorities.includes(proposal.priority)?proposal.priority:'normal',
                  isoDate(proposal.due)?proposal.due:null,'open',JSON.stringify({task_type:proposal.kind,draft}));
              if (added.changes) {created++;event(s,id,actor,'task_created',String(added.lastInsertRowid));}
              if (learn) learning.task(latest,raw,analysis,proposal.kind,true);
            }
            notice=created?(created===1?'Vorschlag als Aufgabe übernommen.':created+' Vorschläge als Aufgaben übernommen.'):'Keine neue Aufgabe nötig.';
          } else {
            analysis.dismissed_proposals=[...new Set([...(analysis.dismissed_proposals||[]),...open.map(proposal=>proposal.kind)])];
            for (const proposal of open) {
              event(s,id,actor,'proposal_discarded',proposal.kind);
              if (learn) learning.task(latest,raw,analysis,proposal.kind,false);
            }
            notice=learn?'Erledigt, nichts zu tun. HOM merkt sich das für ähnliche Dokumente.':'Erledigt, nichts zu tun.';
          }
          analysis.proposals=[];
          db.prepare('UPDATE post_documents SET analysis=?,updated=? WHERE scope=? AND id=?').run(JSON.stringify(analysis),isoNow(),s,id);
          break;
        }
        default: throw error('Unbekannte Änderung.');
      }
    });
    if (body.action==='retry') {
      if (current) current.finally(()=>sync());
      else sync();
    }
    if (body.action==='irrelevant'&&paperless.irrelevantTrashEnabled) {
      await trashIrrelevant().catch(()=>{});
      const state=irrelevantRow.get(s,id);
      notice=(notice||'Als nicht relevant markiert.')+(state?.trash==='trashed'?' In den Paperless-Papierkorb verschoben.':
        state?.trash==='kept'?' Bleibt in Paperless: '+state.trash_note:
        restoreBlocked()?' Bleibt vorerst in Paperless, weil das Zurückholen aus dem Papierkorb zuletzt fehlschlug.':' Wird beim nächsten Lauf in den Paperless-Papierkorb verschoben.');
    }
    if (body.action==='relevant'&&inTrash) notice=(notice||'Wieder als relevant markiert.')+' Aus dem Paperless-Papierkorb zurückgeholt.';
    return notice?{ok:true,notice}:{ok:true};
  }

  function start() {
    if (reviewMode&&!jobsTimer) {
      jobsTimer=setInterval(runJobs,5000);
      jobsTimer.unref();
      runJobs();
    }
    if (!automatic||timer) return;
    timer=setInterval(()=>sync(false,false),interval);
    timer.unref();
    sync(false,false);
  }

  function stopDiscovery() {clearInterval(timer);clearTimeout(backlogTimer);timer=null;backlogTimer=null;}
  function stop() {stopDiscovery();clearInterval(jobsTimer);jobsTimer=null;}

  function setAutomatic(value,persist) {
    if (value&&(!scope()||!approved()||!garlic.ready))
      throw error('Paperless-Freigabe und Garlic-Verbindung müssen zuerst eingerichtet sein.',503);
    if (value===automatic) return;
    persist(value);
    if (value) enabled=true;
    automatic=value;
    if (automatic) start();
    else stopDiscovery();
  }
  return {staleProposals,status,listRules,saveRule,learningOverview,changeLearning,learnHistory,retryTechnical,smartOverview,bookExpense,removeExpenseRule,listAiTasks,runJobs,actionableCount,queue,overview,memberTasks,reviewBatch,detail,assignDocument,preview,correspond,change,prompts,savePrompts,recheckAll,sync,start,stop,setAutomatic};
}

module.exports={createWorkflow,documentMailContacts};
