'use strict';
const {createHash}=require('node:crypto');
const {isoDate,validate}=require('./garlic');
const {parseMoney}=require('./money');
const norm=x=>String(x??'').normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim();
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const unique=values=>new Set(values).size===1?values[0]:null;
const costTypes={
  strom:/\bstrom(?:rechnung|lieferung|verbrauch|kosten|tarif)?\b/i,
  gas:/\b(?:erdgas|gas(?:rechnung|lieferung|verbrauch|kosten)?)\b/i,
  wasser:/\b(?:trinkwasser|wasserversorgung|wasserkosten)\b/i,
  abwasser:/\babwasser(?:gebühr)?\b/i,heizung:/\b(?:fernwärme|heizkosten)\b/i,
  internet:/\b(?:internet|dsl|glasfaser|festnetz)\b/i,
  versicherung:/versicherung(?:sbeitrag)?\b/i,grundsteuer:/\bgrundsteuer\b/i,
  lebensmittel:/\b(?:lebensmittel|rewe|edeka|aldi|lidl)\b/i,muell:/\b(?:müllabfuhr|abfallgebühr)\b/i
};
function category(text){
  return unique(Object.keys(costTypes).filter(key=>costTypes[key].test(text)));
}
function date(value){
  const iso=value.includes('.')?value.split('.').reverse().join('-'):value;
  return isoDate(iso)?iso:null;
}
// Only explicit gross totals qualify. A balance due is not an invoice total.
function receipt(raw,analysis){
  const text=raw.content||'';
  const lines=text.split(/\r?\n/).map(x=>x.trim().replace(/\s+/g,' '));
  const totals=lines.filter(x=>/^(?:rechnungsbetrag|gesamtbetrag|bruttobetrag|gesamtsumme)\b/i.test(x));
  const amount=totals.length===1&&totals[0].match(/^(?:rechnungsbetrag|gesamtbetrag|bruttobetrag|gesamtsumme)(?: brutto)?\s*:?\s*(\d{1,9}|\d{1,3}(?:\.\d{3}){1,2}),(\d\d)\s*(?:EUR|€)$/i);
  const periods=lines.filter(x=>/^(?:leistungs|abrechnungs|liefer)zeitraum\b/i.test(x));
  const period=periods.length===1&&periods[0].match(/^\w+zeitraum\s*:?\s*(?:(?:von|vom) )?(\d\d\.\d\d\.\d{4}|\d{4}-\d\d-\d\d)\s*(?:bis|[-–])\s*(\d\d\.\d\d\.\d{4}|\d{4}-\d\d-\d\d)$/i);
  const start=period&&date(period[1]),end=period&&date(period[2]);
  const no=lines.map(l=>l.match(/^rechnung(?:snummer|s[- ]?nr\.?)\s*:?\s*([a-z0-9][a-z0-9./-]{2,99})$/i)?.[1]).filter(Boolean);
  return {amount:amount?parseMoney(amount[1].replaceAll('.','')+'.'+amount[2]):null,
    source:amount?totals[0]:null,start:start&&end&&start<=end?start:null,end:start&&end&&start<=end?end:null,
    kind:category(text),numberVerified:no.length===1&&norm(no[0])===norm(analysis.invoice_number)&&/\d/.test(no[0]),
    disputed:/gutschrift|storn[oie]|mahnung|abschlagsplan|proforma|zahlungserinnerung|teilrechnung|restbetrag|guthaben|\b(?:CHF|USD)\b/i.test(text)};
}

// Closed, whole-document formats only. Unrecognised text goes to Garlic unchanged.
function quickReview(raw,today){
  const lines=raw.content.trim().split(/\r?\n/).map(l=>l.trim()).filter(Boolean);
  if(lines.length===2&&/^(Eingangsbestätigung|Empfangsbestätigung|Versandbestätigung)$/i.test(lines[0])&&
    /^(?:Diese Nachricht dient nur zu Ihrer Information|Es ist keine weitere Aktion erforderlich)\.?$/i.test(lines[1])){
    return {data:{type:'information',summary:lines[0],local:true},payment:null,actions:[],issues:[]};
  }
  if(lines.length<5||lines.length>9||!/^Absender: [\p{L}\d .&-]{3,100}$/u.test(lines[0]))return null;
  const no=lines[1].match(/^Rechnungsnummer: ([a-z0-9./-]{3,80})$/i);
  const stamp=lines[2].match(/^Rechnungsdatum: (\d\d\.\d\d\.\d{4}|\d{4}-\d\d-\d\d)$/);
  const status=lines.at(-1);
  if(!no||!stamp||!date(stamp[1])||date(stamp[1])>today||
     !/^Der Betrag (?:wird per Lastschrift eingezogen|wurde bereits bezahlt)\.$/.test(status))return null;
  const info={type:'invoice',sender:lines[0].slice(10),invoice_number:no[1],invoice_date:date(stamp[1]),
    invoice_date_evidence:lines[2],recipient:null,summary:'Rechnung · '+status,confidence:'high',payment:null,
    payment_recipient:null,payment_status:status.includes('Lastschrift')?'direct_debit':'paid',payment_status_evidence:status,
    no_action_evidence:status,action_required:false,actions:[]};
  const parsed=receipt(raw,info);
  if(!parsed.amount||!parsed.numberVerified||parsed.disputed)return null;
  for(const line of lines.slice(3,-1)){
    if(line===parsed.source||parsed.start&&/^Leistungszeitraum: /.test(line)||
      /^(?:Kunden|Vertrags)nummer: [a-z0-9./-]{5,60}$/i.test(line)||/^Leistung: (Strom|Gas|Internet|Trinkwasser)$/i.test(line))continue;
    return null;
  }
  const result=validate(info,raw.content,today);
  if(result.issues.length)return null;
  result.data.local=true;
  return result;
}

function profile(raw,analysis){
  if(analysis?.type!=='invoice'||!analysis.sender)return null;
  const text=norm(raw.content),recipient=norm(analysis.recipient);
  const name=recipient.length>=3&&text.includes(recipient)?recipient:'';
  const address=unique((raw.content||'').split(/\r?\n/).map(norm).filter(l=>
    /^(?:lieferanschrift|rechnungsanschrift|verbrauchsstelle|leistungsort|lieferstelle):\s*.{6,150}$/.test(l)&&/\d/.test(l)));
  const kind=category(raw.content);
  return {reference_kind:'profile',reference:hash([name,address,kind]),label:[name&&'Empfänger',address&&'Anschrift',kind&&'Kostenart'].filter(Boolean).join(', ')||'Anbieter'};
}

// An explicitly confirmed format can vary only in these four labelled fields.
function recurringFormat(raw,day){
  if(!raw.content||raw.content.length>6000||/skonto|frist|fällig|zahlbar|überweisen|widerruf|kündig|aufgabe|rückmeldung|zahlungserinnerung/i.test(raw.content))return null;
  const lines=raw.content.split(/\r?\n/).map(x=>x.trim());
  const only=re=>unique(lines.map(l=>l.match(re)).filter(Boolean));
  const sender=only(/^(?:Absender|Rechnungssteller): ([\p{L}\d .&-]{3,100})$/iu);
  const number=only(/^Rechnung(?:snummer|s[- ]?nr\.?): ([a-z0-9./-]{3,80})$/i);
  const stamp=only(/^Rechnungsdatum: (\d\d\.\d\d\.\d{4}|\d{4}-\d\d-\d\d)$/i);
  const status=only(/^(?:(?:Der )?(?:Rechnungsbetrag|Betrag) (?:ist bereits bezahlt|wurde (?:bereits )?bezahlt|wird (?:per (?:SEPA-)?Lastschrift )?(?:eingezogen|abgebucht))|Zahlung (?:bereits )?erhalten)\.?$/i);
  if(!sender||!number||!stamp||!status||!date(stamp[1])||date(stamp[1])>day)return null;
  const info={type:'invoice',sender:sender[1],invoice_number:number[1],invoice_date:date(stamp[1]),
    invoice_date_evidence:stamp[0],recipient:null,summary:'Rechnung · '+status[0],confidence:'high',payment:null,
    payment_recipient:null,payment_status:/wird/i.test(status[0])?'direct_debit':'paid',payment_status_evidence:status[0],
    no_action_evidence:status[0],action_required:false,actions:[]};
  const parsed=receipt(raw,info);
  if(!parsed.start||!parsed.amount||!parsed.numberVerified||parsed.disputed)return null;
  const result=validate(info,raw.content,day);
  if(result.issues.length||result.data.invoice_facts.payment_status.value!==info.payment_status)return null;
  result.data.local=true;
  const template=lines.map(l=>l===number[0]?['number']:l===stamp[0]?['date']:l===parsed.source?['total']:
    /^(?:leistungs|abrechnungs|liefer)zeitraum\b/i.test(l)?['period']:l);
  return {signature:hash([raw.owner,raw.tags,template]),result};
}
module.exports={norm,hash,category,receipt,quickReview,profile,recurringFormat};
