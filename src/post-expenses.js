'use strict';
const {receipt,hash,norm,recurringFormat}=require('./receipt');
const {isoDate}=require('./garlic');
function fail(message){throw Object.assign(new Error(message),{status:409});}

function duplicate(db,invoice,except=0){
  return db.prepare('SELECT id,provider,invoice_number,paperless_document_id FROM invoices WHERE id<>?').all(except)
    .some(i=>invoice.paperless_document_id&&i.paperless_document_id===invoice.paperless_document_id||
      invoice.invoice_number&&norm(i.invoice_number)===norm(invoice.invoice_number)&&norm(i.provider)===norm(invoice.provider));
}

function createExpenses({db,validate,insert,allowed,routing}){
  db.exec('CREATE TABLE IF NOT EXISTS expense_rules(scope TEXT,key TEXT,provider TEXT,kind TEXT,distribution TEXT,amount INTEGER,target TEXT,after_id INTEGER,template TEXT,PRIMARY KEY(scope,key));'+
    'CREATE TABLE IF NOT EXISTS expense_history(scope TEXT,document_id INTEGER,invoice_id INTEGER,automatic INTEGER,actor TEXT,created TEXT DEFAULT CURRENT_TIMESTAMP,PRIMARY KEY(scope,document_id))');
  const list=s=>db.prepare('SELECT key,provider,kind,distribution,amount,target FROM expense_rules WHERE scope=? ORDER BY provider').all(s);
  function remove(s,key){
    if(!db.prepare('DELETE FROM expense_rules WHERE scope=? AND key=?').run(s,key).changes)fail('Buchungsregel nicht gefunden.');
  }
  function preview(s,raw,a,target){
    if(a?.type!=='invoice'||!target||!allowed(raw))return null;
    const parsed=receipt(raw,a);
    const provider=a.sender,number=a.invoice_number,date=a.invoice_date;
    if(!provider||!number||duplicate(db,{paperless_document_id:raw.id,provider,invoice_number:number}))return null;
    const source=routing.proposal(raw,a);
    const ref=routing.learningCandidate(raw,a);
    const identity=source?.origin==='mail'&&source.target&&raw.owner?['mail',raw.owner]:
      ref?['scan',ref.reference_kind,ref.reference]:null;
    const key=identity&&hash([norm(provider),identity,target.kind,target.id,parsed.kind]);
    const rule=key&&db.prepare('SELECT * FROM expense_rules WHERE scope=? AND key=?').get(s,key);
    const reasons=[];
    if(source?.target&&(source.target.kind!==target.kind||source.target.id!==target.id))reasons.push('Abweichende Eingangsregel prüfen');
    if(!identity)reasons.push('Eingangsweg oder Vertragsmerkmal unklar');
    if(!parsed.numberVerified||!norm(raw.content).includes(norm(provider)))reasons.push('Anbieter oder Rechnungsnummer prüfen');
    if(!date||!isoDate(date)||a.invoice_facts?.invoice_date?.value!==date)reasons.push('Rechnungsdatum prüfen');
    if(!parsed.amount||parsed.disputed)reasons.push('Gesamtbetrag prüfen');
    if(a.invoice_facts?.payment_status?.value==='due'){
      const pay=db.prepare('SELECT payment FROM post_documents WHERE scope=? AND id=?').get(s,raw.id);
      const payment=JSON.parse(pay?.payment||'null');
      if(!payment||payment.currency!=='EUR'||payment.amount_cents!==parsed.amount)reasons.push('Offenen Betrag mit Gesamtbetrag vergleichen');
    }
    if(!parsed.kind)reasons.push('Kostenart auswählen');
    if(!parsed.start||!parsed.end)reasons.push('Leistungszeitraum auswählen');
    if(target.kind==='person')reasons.push('Haushalt auswählen');
    if(!db.prepare('SELECT 1 FROM households WHERE active=1').get())reasons.push('Haushalt fehlt');
    const candidate={provider,invoice_number:number,kind:parsed.kind||'',period_start:parsed.start||'',
      period_end:parsed.end||'',amount_eur:parsed.amount&&!parsed.disputed?(parsed.amount/100).toFixed(2):'',
      household_id:target.kind==='household'?target.id:null,paperless_document_id:raw.id};
    return {candidate,reasons,source:parsed.source,rule:rule?.distribution||null,
      revision:hash([raw.modified,raw.content,candidate,target,key,rule]),key};
  }
  function book(s,raw,a,target,body,actor){
    const plan=preview(s,raw,a,target);
    if(!plan||plan.revision!==body.revision)fail('Buchungsvorschlag geändert oder schon gebucht. Bitte neu laden.');
    if(plan.reasons.length)fail('Bitte die Ausgabe manuell prüfen.');
    const {candidate,key}=plan;
    const distribution=target.kind==='household'?'area':body.distribution;
    if(!['area','persons','equal'].includes(distribution))fail('Umlageschlüssel auswählen.');
    const clean=validate('invoices',{...candidate,distribution,note:'Paperless #'+raw.id});
    if(!clean.amount_cents)fail('Gesamtbetrag fehlt.');
    const id=insert('invoices',clean);
    db.prepare('INSERT OR REPLACE INTO expense_history(scope,document_id,invoice_id,automatic,actor) VALUES(?,?,?,?,?)')
      .run(s,raw.id,id,0,actor);
    if(body.remember===true){
      const last=db.prepare('SELECT max(id) AS id FROM post_documents WHERE scope=?').get(s);
      const format=recurringFormat(raw,a.invoice_date);
      const template=format&&norm(format.result.data.sender)===norm(a.sender)&&format.result.data.invoice_date===a.invoice_date&&
        format.result.data.invoice_facts.payment_status.value===a.invoice_facts.payment_status?.value?format.signature:null;
      db.prepare('INSERT OR REPLACE INTO expense_rules VALUES(?,?,?,?,?,?,?,?,?)')
        .run(s,key,clean.provider,clean.kind,distribution,clean.amount_cents,target.name,Math.max(last.id||0,raw.id),template);
    }
    return {id};
  }
  function recurring(s,raw,day){
    if(!allowed(raw)||!db.prepare('SELECT 1 FROM expense_rules WHERE scope=? AND template IS NOT NULL AND after_id<?').get(s,raw.id))return null;
    const match=recurringFormat(raw,day);
    if(match&&db.prepare('SELECT 1 FROM expense_rules WHERE scope=? AND template=? AND after_id<?').get(s,match.signature,raw.id))return match.result;
    return null;
  }
  function automatic(s,raw,a,target,day){
    if(a.type!=='invoice'||!target||!allowed(raw)||!db.prepare('SELECT 1 FROM expense_rules WHERE scope=?').get(s))return;
    if(db.prepare('SELECT 1 FROM expense_history WHERE scope=? AND document_id=?').get(s,raw.id))return;
    const proposed=routing.proposal(raw,a);
    if(proposed?.origin==='mail'&&(!proposed.target||proposed.target.kind!==target.kind||proposed.target.id!==target.id))return;
    const plan=preview(s,raw,a,target);
    if(!plan?.rule||plan.reasons.length||a.invoice_date>day||a.invoice_date.slice(0,4)!==day.slice(0,4))return;
    if(!['due','paid','direct_debit'].includes(a.invoice_facts?.payment_status?.value))return;
    const c=plan.candidate;
    if(c.period_end>day||c.period_end.slice(0,4)!==day.slice(0,4))return;
    const rule=db.prepare('SELECT amount,after_id FROM expense_rules WHERE scope=? AND key=?').get(s,plan.key);
    if(raw.id<=rule.after_id||c.period_start.slice(0,4)!==day.slice(0,4))return;
    if(Math.abs(Math.round(Number(c.amount_eur)*100)-rule.amount)>rule.amount*0.5)return;
    const overlaps=db.prepare('SELECT provider FROM invoices WHERE kind=? AND household_id IS ? AND period_start<=? AND period_end>=?')
      .all(c.kind,c.household_id,c.period_end,c.period_start);
    if(overlaps.some(x=>norm(x.provider)===norm(c.provider)))return;
    if(db.prepare("SELECT 1 FROM tariffs WHERE kind=? AND recurring_cost_mode='fixed_monthly' AND valid_from<=?").get(c.kind,c.period_end))return;
    const clean=validate('invoices',{...c,distribution:plan.rule,note:'Automatisch · Paperless #'+raw.id});
    const id=insert('invoices',clean);
    db.prepare("INSERT INTO expense_history(scope,document_id,invoice_id,automatic,actor) VALUES(?,?,?,1,'HOM')").run(s,raw.id,id);
    return id;
  }
  return {list,remove,preview,book,automatic,recurring};
}
module.exports={createExpenses,duplicate};
