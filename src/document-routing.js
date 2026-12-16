'use strict';

const normalize=value=>String(value??'').normalize('NFKC').toLocaleLowerCase('de').replace(/\s+/g,' ').trim();
const key='paperless_document_routing';
const empty={mail_tag:null,scanner_tag:null,mappings:[],rules:[]};
const referenceLabels={contract:'Vertragsnummer',customer:'Kundennummer'};
function references(content){
  const found={contract:new Set(),customer:new Set()};
  const pattern=/\b(vertrags|kunden)[ \t-]*(?:nummer|nr\.?)(?:[ \t]*[:=][ \t]*|[ \t]+)([a-z0-9][a-z0-9./-]{4,59})(?![a-z0-9/-])/gi;
  for(const [,label,value] of String(content??'').matchAll(pattern)){
    const ref=normalize(value.replace(/\.+$/,''));
    if(ref.length>=5&&/\d/.test(ref))found[label.toLowerCase()==='vertrags'?'contract':'customer'].add(ref);
  }
  return found;
}
function bad(message,status=400){throw Object.assign(new Error(message),{status});}
function id(value){
  if(!Number.isSafeInteger(value)||value<1)bad('Ungültige ID für die Belegzuordnung.');
  return value;
}

function createDocumentRouting(db){
  db.exec(`CREATE TABLE IF NOT EXISTS post_document_routing (
    scope TEXT NOT NULL, document_id INTEGER NOT NULL, kind TEXT NOT NULL,
    target_id INTEGER, actor TEXT NOT NULL, changed_at TEXT NOT NULL,
    PRIMARY KEY(scope,document_id))`);
  const load=db.prepare('SELECT value FROM settings WHERE key=?');
  const store=db.prepare('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const household=db.prepare('SELECT id,name FROM households WHERE id=? AND active=1');
  const person=db.prepare('SELECT id,display_name AS name FROM auth_users WHERE id=? AND active=1');
  function settings(){const row=load.get(key);return row?JSON.parse(row.value):structuredClone(empty);}
  function target(value){
    if(value?.kind==='house')return {kind:'house'};
    if(!['household','person'].includes(value?.kind))bad('Wähle Hausgemeinschaft, Haushalt oder Person.');
    const targetId=id(value.id);
    if(!(value.kind==='household'?household:person).get(targetId))bad('Das Zuordnungsziel ist nicht aktiv.');
    return {kind:value.kind,id:targetId};
  }
  function save(input){
    if(!Array.isArray(input?.mappings)||!Array.isArray(input?.rules)||input.mappings.length>100||input.rules.length>200)
      bad('Ungültige oder zu umfangreiche Zuordnungseinstellungen.');
    const mail_tag=input.mail_tag===null?null:id(input.mail_tag);
    const scanner_tag=input.scanner_tag===null?null:id(input.scanner_tag);
    if(mail_tag&&mail_tag===scanner_tag)bad('Mail und Scanner benötigen unterschiedliche Paperless-Tags.');
    const mappings=input.mappings.map(row=>({owner:id(row?.owner),target:target(row?.target)}));
    if(new Set(mappings.map(row=>row.owner)).size!==mappings.length)bad('Ein Paperless-Konto darf nur einem Ziel zugeordnet sein.');
    const rules=input.rules.map(rule=>{
      const sender=normalize(rule?.sender),reference=normalize(rule?.reference);
      if(sender.length<3||sender.length>150||reference.length<5||reference.length>100)bad('Scannerregeln brauchen Anbieter und ein eindeutiges Vertrags- oder Kundenmerkmal.');
      const reference_kind=Object.hasOwn(referenceLabels,rule.reference_kind)?rule.reference_kind:undefined;
      return {sender,reference,target:target(rule.target),...(reference_kind?{reference_kind}:{})};
    });
    const result={mail_tag,scanner_tag,mappings,rules};
    store.run(key,JSON.stringify(result));
    return result;
  }
  function proposal(doc,analysis){
    const cfg=settings();
    if(!cfg.mail_tag&&!cfg.scanner_tag)return null;
    const mail=cfg.mail_tag&&doc.tags?.includes(cfg.mail_tag);
    const scan=cfg.scanner_tag&&doc.tags?.includes(cfg.scanner_tag);
    if(Boolean(mail)===Boolean(scan))return {origin:null,target:null,reason:'Eingangsweg unklar'};
    if(mail){
      const mapping=cfg.mappings.find(row=>row.owner===doc.owner&&active(row.target));
      return {origin:'mail',target:mapping?display(mapping.target):null,reason:mapping?'Paperless-Eigentümer':'Paperless-Eigentümer ohne Zuordnung'};
    }
    const text=normalize(doc.content);
    const sender=normalize(analysis?.sender);
    const found=references(doc.content);
    const matches=cfg.rules.filter(rule=>{
      if(rule.reference_kind){
        const refs=found[rule.reference_kind];
        return rule.sender===sender&&text.includes(sender)&&refs?.size===1&&refs.has(rule.reference)&&
          (rule.reference_kind!=='customer'||found.contract.size===0);
      }
      const reference=rule.reference.replace(/[.*+?^\x24{}()|[\]\\]/g,'\\$&');
      return rule.sender===sender&&text.includes(sender)&&new RegExp('(?:^|[^\\p{L}\\p{N}])'+reference+'(?=$|[^\\p{L}\\p{N}])','u').test(text);
    });
    if(matches.length!==1)return {origin:'scanner',target:null,unmatched:!matches.length,reason:matches.length?'Widersprüchliche Scannerregeln':'Keine passende Scannerregel'};
    const match=matches[0];
    if(!active(match.target))return {origin:'scanner',target:null,reason:'Das Ziel der Scannerregel ist inaktiv'};
    return {origin:'scanner',target:display(match.target),reason:'Bestätigter Anbieter und Kunden- oder Vertragsmerkmal'};
  }
  function learningCandidate(doc,analysis){
    if(analysis?.type!=='invoice'||proposal(doc,analysis)?.origin!=='scanner')return null;
    const sender=normalize(analysis.sender);
    if(sender.length<3||sender.length>150||!normalize(doc.content).includes(sender))return null;
    const found=references(doc.content);
    const reference_kind=found.contract.size?'contract':'customer';
    if(found[reference_kind].size!==1)return null;
    return {sender,reference_kind,reference:[...found[reference_kind]][0],label:referenceLabels[reference_kind]};
  }
  function learn(doc,analysis,value){
    const candidate=learningCandidate(doc,analysis);
    if(!candidate)bad('Keine eindeutige Kunden- oder Vertragsnummer für eine Scannerregel gefunden.',409);
    const cfg=settings();
    const existing=cfg.rules.filter(rule=>rule.sender===candidate.sender&&rule.reference===candidate.reference);
    const selected=target(value);
    if(existing.some(rule=>rule.target.kind!==selected.kind||rule.target.id!==selected.id))
      bad('Für diesen Anbieter und diese Nummer besteht bereits eine andere Regel. Prüfe sie in den Einstellungen.',409);
    if(!existing.length)save({...cfg,rules:[...cfg.rules,{...candidate,target:selected}]});
  }
  function active(value){
    return value.kind==='house'||Boolean((value.kind==='household'?household:person).get(value.id));
  }
  function display(value){
    return {...value,name:value.kind==='house'?'Hausgemeinschaft':(value.kind==='household'?household:person).get(value.id)?.name};
  }
  function expense(doc,analysis,routing){
    if(!routing?.target||analysis?.type!=='invoice')return null;
    const linked=db.prepare('SELECT id,provider,invoice_number FROM invoices WHERE paperless_document_id=? LIMIT 2').all(doc.id);
    if(linked.length===1)return {...linked[0],linked:true};
    if(linked.length||!analysis.invoice_number||!analysis.sender||routing.target.kind==='person')return null;
    const householdId=routing.target.kind==='household'?routing.target.id:null;
    const candidates=db.prepare('SELECT id,provider,invoice_number,paperless_document_id FROM invoices WHERE invoice_number=? AND household_id IS ?')
      .all(analysis.invoice_number,householdId).filter(row=>normalize(row.provider)===normalize(analysis.sender));
    if(candidates.length!==1||candidates[0].paperless_document_id!==null)return null;
    const {id,provider,invoice_number}=candidates[0];
    return {id,provider,invoice_number,linked:false};
  }
  function assigned(scope,documentId){
    const row=db.prepare('SELECT kind,target_id,actor,changed_at FROM post_document_routing WHERE scope=? AND document_id=?').get(scope,id(documentId));
    if(!row)return null;
    const value={kind:row.kind,...(row.target_id===null?{}:{id:row.target_id})};
    return {target:active(value)?display(value):null,actor:row.actor,changed_at:row.changed_at};
  }
  function assign(scope,documentId,value,actor){
    const selected=target(value);
    db.prepare(`INSERT INTO post_document_routing VALUES (?,?,?,?,?,?)
      ON CONFLICT(scope,document_id) DO UPDATE SET kind=excluded.kind,target_id=excluded.target_id,
      actor=excluded.actor,changed_at=excluded.changed_at`)
      .run(scope,id(documentId),selected.kind,selected.id??null,actor,new Date().toISOString());
    return assigned(scope,documentId);
  }
  function targets(){
    return [display({kind:'house'}),...db.prepare('SELECT id,name FROM households WHERE active=1 ORDER BY name').all().map(row=>({...row,kind:'household'})),
      ...db.prepare("SELECT id,display_name AS name FROM auth_users WHERE active=1 AND role<>'admin' ORDER BY display_name").all().map(row=>({...row,kind:'person'}))];
  }
  function linkExpense(doc,analysis,routing,expectedId){
    const candidate=expense(doc,analysis,routing);
    if(!candidate||candidate.id!==id(expectedId)||candidate.linked)bad('Der vorgeschlagene Ausgabenposten hat sich geändert.',409);
    const changed=db.prepare(`UPDATE invoices SET paperless_document_id=? WHERE id=? AND paperless_document_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM invoices WHERE paperless_document_id=?)`).run(doc.id,candidate.id,doc.id);
    if(!changed.changes)bad('Der Beleg oder die Ausgabe ist bereits verknüpft.',409);
    return {...candidate,linked:true};
  }
  return {settings,save,proposal,expense,assigned,assign,targets,linkExpense,learningCandidate,learn};
}

// Paperless IDs can remain linked after a change of workflow scope.
function createLinkCheck(db){
  const sources=[
    ['invoices','paperless_document_id'],['tariffs','paperless_document_id'],
    ['post_tasks','document_id'],['post_document_routing','document_id'],
    ['post_decisions','document_id'],['post_documents','id','payment IS NOT NULL OR paid_at IS NOT NULL']
  ];
  const checks=sources.map(([table,column,condition])=>{
    const where=condition?' AND ('+condition+')':'';
    db.exec(`CREATE INDEX IF NOT EXISTS ${table}_paperless_link ON ${table}(${column}) WHERE ${column} IS NOT NULL${where}`);
    return db.prepare(`SELECT 1 FROM ${table} WHERE ${column}=?${where} LIMIT 1`);
  });
  return id=>checks.some(check=>Boolean(check.get(id)));
}

module.exports={createDocumentRouting,createLinkCheck};
