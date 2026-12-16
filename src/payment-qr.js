'use strict';

const lengths={AT:20,BE:16,CH:21,DE:22,ES:24,FR:27,IT:27,LU:20,NL:18};

function validIban(iban){
  if(iban.length!==lengths[iban.slice(0,2)])return false;
  let remainder=0;
  for(const char of iban.slice(4)+iban.slice(0,4)){
    const digits=/^[A-Z]$/.test(char)?String(char.charCodeAt(0)-55):char;
    for(const digit of digits)remainder=(remainder*10+Number(digit))%97;
  }
  return remainder===1;
}

function transferConflict(content){
  const text=String(content||'').normalize('NFKC').replace(/\s+/g,' ');
  return /\b(?:bereits\s+(?:vollständig\s+)?(?:bezahlt|beglichen|überwiesen)|zahlung.{0,30}(?:dankend )?erhalten|(?:wird|werden).{0,35}(?:eingezogen|abgebucht)|per lastschrift.{0,30}(?:eingezogen|abgebucht))\b/i.test(text);
}

function invoiceQrData(doc,content){
  const payment=doc.payment;
  const status=doc.analysis?.invoice_facts?.payment_status;
  if(doc.review!=='passed'||doc.paid_at||doc.analysis?.type!=='invoice'||
    status?.value!=='due'||!status.evidence||payment?.currency!=='EUR'||
    !Number.isSafeInteger(payment.amount_cents)||payment.amount_cents<1||payment.amount_cents>99999999999)return null;
  const recipient=String(payment.recipient||'').trim();
  if(!recipient||recipient.length>70||/[\r\n\x00-\x1f]/.test(recipient))return null;
  const source=String(content||'').normalize('NFKC');
  if(transferConflict(source))return null;
  const candidates=new Set();
  for(const match of source.matchAll(/\bIBAN[ \t]*:?[ \t]*([A-Z]{2})(?=[ \t]*\d{2})/gi)){
    const country=match[1].toUpperCase();
    const length=lengths[country];
    if(!length)return null;
    const rest=source.slice(match.index+match[0].length);
    const number=rest.match(new RegExp('^[ \\t]*\\d{2}(?:[ \\t]*[A-Z0-9]){'+(length-4)+'}(?![A-Z0-9])','i'));
    const iban=country+(number?.[0]||'').replace(/[ \t]/g,'').toUpperCase();
    if(!/^[A-Z]{2}\d{2}[A-Z0-9]+$/.test(iban)||!validIban(iban))return null;
    candidates.add(iban);
  }
  if(candidates.size!==1)return null;
  const [iban]=candidates;
  const references=[...new Set([...source.matchAll(/^\s*(?:verwendungszweck|zahlungsreferenz)[ \t]*:[ \t]*([^\r\n]+)$/gim)]
    .map(match=>match[1].trim()).filter(Boolean))];
  if(references.length>1)return null;
  const reference=references[0]||'';
  if(reference.length>140||/[\x00-\x1f]/.test(reference))return null;
  const amount=(payment.amount_cents/100).toFixed(2);
  const payload=['BCD','002','1','SCT','',recipient,iban,'EUR'+amount,'','',reference].join('\n').trimEnd();
  if(Buffer.byteLength(payload,'utf8')>331)return null;
  return {recipient,iban,amount,reference,payload};
}

async function invoiceQr(doc,content){
  const data=invoiceQrData(doc,content);
  if(!data)return null;
  const {payload,...display}=data;
  const image=await require('qrcode').toDataURL(payload,{errorCorrectionLevel:'M',margin:4,width:224});
  return {...display,image};
}

module.exports={invoiceQrData,invoiceQr,transferConflict};
