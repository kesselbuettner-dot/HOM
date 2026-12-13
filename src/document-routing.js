'use strict';

const normalize=value=>String(value??'').normalize('NFKC').toLocaleLowerCase('de').replace(/\s+/g,' ').trim();
const key='paperless_document_routing';
const empty={mail_tag:null,scanner_tag:null,mappings:[],rules:[]};
function bad(message,status=400){throw Object.assign(new Error(message),{status});}
function id(value){
  if(!Number.isSafeInteger(value)||value<1)bad('Ungültige ID für die Belegzuordnung.');
  return value;
}

function createDocumentRouting(db){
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
      return {sender,reference,target:target(rule.target)};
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
    const matches=cfg.rules.filter(rule=>{
      const reference=rule.reference.replace(/[.*+?^\x24{}()|[\]\\]/g,'\\$&');
      return active(rule.target)&&rule.sender===sender&&text.includes(sender)&&new RegExp('(?:^|[^\\p{L}\\p{N}])'+reference+'(?=$|[^\\p{L}\\p{N}])','u').test(text);
    });
    if(matches.length!==1)return {origin:'scanner',target:null,reason:matches.length?'Widersprüchliche Scannerregeln':'Keine passende Scannerregel'};
    const match=matches[0];
    return {origin:'scanner',target:display(match.target),reason:'Bestätigter Anbieter und Kunden- oder Vertragsmerkmal'};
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
  return {settings,save,proposal,expense};
}

module.exports={createDocumentRouting};
