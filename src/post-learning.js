'use strict';
const {createHash}=require('node:crypto');
const {types,kinds}=require('./garlic');
const {profile}=require('./receipt');

const threshold=3;
const reasons={foreign:'Nicht für dieses Haus',info:'Nur Information oder AGB',content:'Kein wichtiger Inhalt (KI)'};
const normalize=s=>String(s??'').normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim();
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fields={due:'Zahlungsziel',invoice_date:'Rechnungsdatum',amount_cents:'Betrag',recipient:'Zahlungsempfänger',invoice_number:'Rechnungsnummer',currency:'Währung'};
function present(text,value){
  const literal=value.replace(/[.*+?^\x24{}()|[\]\\]/g,'\\$&');
  return new RegExp('(?:^|[^\\p{L}\\p{N}])'+literal+'(?=$|[^\\p{L}\\p{N}])','u').test(text);
}

// Only user actions call record(). The pattern contains the sender and, for
// scans, the reference. Never persist full OCR text or payment values here.
function createLearning(db){
  db.exec(`CREATE TABLE IF NOT EXISTS post_learning(
    scope TEXT NOT NULL, document_id INTEGER NOT NULL, topic TEXT NOT NULL,
    pattern TEXT NOT NULL, sample TEXT NOT NULL, digest TEXT NOT NULL, choice TEXT NOT NULL,
    PRIMARY KEY(scope,document_id,topic),
    FOREIGN KEY(scope,document_id) REFERENCES post_documents(scope,id) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS learning_lookup ON post_learning(scope,pattern,topic);`);
  const paused=db.prepare('SELECT value FROM settings WHERE key=?');
  const enabled=s=>paused.get('learning_paused_'+s)?.value!=='1';
  const upsert=db.prepare('INSERT OR REPLACE INTO post_learning(scope,document_id,topic,pattern,sample,digest,choice) VALUES(?,?,?,?,?,?,?)');
  const erase=db.prepare('DELETE FROM post_learning WHERE scope=? AND document_id=? AND topic=?');
  const aggregate=`SELECT l.topic,l.pattern,count(DISTINCT l.sample) AS n,
    count(DISTINCT l.choice) AS options,min(l.choice) AS choice
    FROM post_learning l JOIN post_documents d ON d.scope=l.scope AND d.id=l.document_id
    WHERE l.scope=? AND d.visible=1 AND d.digest=l.digest AND d.review IN ('passed','manual')`;
  const group=' GROUP BY l.topic,l.pattern';
  const all=db.prepare(aggregate+group+' ORDER BY options DESC,n DESC,l.pattern,l.topic');
  const matches=db.prepare(aggregate+' AND l.pattern=? AND l.document_id<>? AND l.sample<>?'+group);
  const duplicate=db.prepare('SELECT 1 FROM post_learning l JOIN post_documents d ON d.scope=l.scope AND d.id=l.document_id '+
    "WHERE l.scope=? AND l.pattern=? AND l.sample=? AND l.document_id<>? AND d.visible=1 AND d.digest=l.digest AND d.review IN ('passed','manual') LIMIT 1");

  function evidence(raw,analysis,ref){
    const sender=normalize(analysis?.sender);
    if(sender.length<3||sender.length>150||!Object.hasOwn(types,analysis?.type))return;
    const text=normalize(raw.content);
    if(!present(text,sender))return;
    const number=normalize(analysis.invoice_number);
    const verified=analysis.type==='invoice'&&number.length>=3&&number.length<=180&&/\d/.test(number)&&present(text,number);
    if(ref&&ref.reference_kind!=='profile'&&!verified)return;
    const pattern=JSON.stringify([sender,analysis.type,ref?.reference_kind,ref?.reference,...(ref?.reference_kind==='profile'?[ref.label]:[])]);
    return {pattern,sample:hash(verified?['invoice',number]:['text',text])};
  }
  function record(row,raw,analysis,topic,choice,ref){
    erase.run(row.scope,row.id,topic);
    if(!enabled(row.scope)||!row.digest||choice==null)return;
    const key=evidence(raw,analysis,ref);
    if(key){upsert.run(row.scope,row.id,topic,key.pattern,key.sample,row.digest,JSON.stringify(choice));return true;}
  }
  function history(scope,raw,analysis,ref){
    if(!enabled(scope))return [];
    const key=evidence(raw,analysis,ref);
    if(!key||duplicate.get(scope,key.pattern,key.sample,raw.id))return [];
    return matches.all(scope,key.pattern,raw.id,key.sample);
  }
  function assign(row,raw,analysis,ref,target){
    if(!target)return record(row,raw,analysis,'assignment',null);
    const match=ref&&evidence(raw,analysis,ref)?ref:profile(raw,analysis);
    return record(row,raw,analysis,'assignment',match?{kind:target.kind,id:target.id}:null,match);
  }
  function route(scope,raw,analysis,ref,targets){
    if(!ref)ref=profile(raw,analysis);
    if(!ref)return null;
    const [stats]=history(scope,raw,analysis,ref);
    if(!stats)return null;
    if(stats.options>1)return {conflict:true,count:stats.n};
    const value=JSON.parse(stats.choice);
    const target=targets.find(t=>t.kind===value.kind&&t.id===value.id);
    const weak=ref.reference_kind==='profile';
    return {count:stats.n,target:stats.n>=threshold&&!weak?target:null,inactive:!target,
      suggestion:weak?target:null,basis:ref.label};
  }
  function task(row,raw,analysis,kind,accepted){
    if(kind!=='pay'&&Object.hasOwn(kinds,kind))record(row,raw,analysis,'task:'+kind,accepted);
  }
  // A person marked the document as not relevant (reason) or undid that (null).
  function dismiss(row,raw,analysis,reason){
    return record(row,raw,analysis,'irrelevant',reason??null);
  }
  // Same sender and document type marked not relevant at least `threshold` times, never contradicted.
  function irrelevant(scope,raw,analysis){
    const stats=history(scope,raw,analysis).find(x=>x.topic==='irrelevant');
    if(!stats||stats.options!==1||stats.n<threshold)return null;
    const reason=JSON.parse(stats.choice);
    return Object.hasOwn(reasons,reason)?reason:null;
  }
  function corrections(row,raw,analysis,previous,payment){
    for(const field of Object.keys(fields)){
      if((previous[field]??null)!==(payment[field]??null))record(row,raw,analysis,'field:'+field,true);
    }
  }
  function describe(stats,targets){
    const [sender,type,kind,reference,basis]=JSON.parse(stats.pattern);
    const [category,key]=stats.topic.split(':');
    const choice=JSON.parse(stats.choice);
    const target=category==='assignment'?targets.find(t=>t.kind===choice.kind&&t.id===choice.id):null;
    const label=kind==='profile'?'Ähnlichkeit · '+basis:category==='assignment'?(kind==='contract'?'Vertrag':'Kunde')+' …'+reference.slice(-4):
      category==='field'?fields[key]:category==='irrelevant'?'Nicht relevant':kinds[key];
    const result=stats.options>1?'Bitte prüfen':category==='assignment'?target?.name||'Ziel inaktiv':
      category==='field'?'Korrigiert':category==='irrelevant'?reasons[choice]||'Nicht relevant':choice?'Übernommen':'Verworfen';
    return {id:hash([stats.pattern,stats.topic]),sender,type,category,key,label,result,count:stats.n,
      accepted:category==='task'&&choice===true&&stats.options===1,
      advisory:kind==='profile',conflict:stats.options>1,ready:stats.options===1&&stats.n>=threshold&&(category!=='assignment'||!!target)};
  }
  function hints(scope,raw,analysis){
    return history(scope,raw,analysis).filter(x=>x.n>=threshold&&x.options===1)
      .map(x=>describe(x,[])).filter(x=>x.category!=='task'||!analysis.dismissed_proposals?.includes(x.key));
  }
  function overview(scope,targets){
    return {enabled:enabled(scope),threshold,items:all.all(scope).map(x=>describe(x,targets))};
  }
  function change(scope,input){
    if(typeof input?.enabled==='boolean'){
      db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run('learning_paused_'+scope,input.enabled?'0':'1');
      return true;
    }
    const match=all.all(scope).find(x=>hash([x.pattern,x.topic])===input?.forget);
    if(!match)return false;
    db.prepare('DELETE FROM post_learning WHERE scope=? AND pattern=? AND topic=?').run(scope,match.pattern,match.topic);
    return true;
  }
  return {assign,route,task,dismiss,irrelevant,corrections,hints,overview,change,threshold,enabled};
}
module.exports={createLearning,reasons};
