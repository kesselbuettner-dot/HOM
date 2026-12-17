'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const {validate}=require('../src/garlic');

const due='2026-12-15';
const totals='Netto 1.046,72 EUR MwSt 198,88 EUR Gesamt 1.245,60 EUR';
const text='Muster GmbH\nRechnung R-100 vom 01.12.2026.\n'+totals+'\nBitte überweisen Sie den Betrag bis 15. Dezember 2026.';
function invoice(payment){
  return {type:'invoice',confidence:'high',action_required:true,no_action_evidence:null,review_note:null,sender:'Muster GmbH',recipient:null,
    invoice_number:'R-100',invoice_date:'2026-12-01',invoice_date_evidence:'Rechnung R-100 vom 01.12.2026.',
    payment_status:'due',payment_status_evidence:'Bitte überweisen Sie den Betrag bis 15. Dezember 2026.',payment_recipient:'Muster GmbH',
    summary:'Die Rechnung ist offen.',payment,
    actions:[{kind:'pay',description:'Betrag überweisen.',priority:'normal',due,evidence:'Bitte überweisen Sie den Betrag bis 15. Dezember 2026.'}]};
}

test('Ein nicht eindeutig belegter Betrag bleibt als Vorschlag erhalten, ohne Zahlung zu werden',()=>{
  const result=validate(invoice({amount_cents:124560,currency:'EUR',due,evidence:totals}),text);
  assert.equal(result.payment,null,'keine bestätigte Zahlung');
  assert.match(result.issues.join(' '),/Zahlbetrag/);
  const s=result.data.payment_suggestion;
  assert.equal(s.amount_cents,124560);
  assert.equal(s.currency,'EUR');
  assert.equal(s.due,due);
  assert.equal(s.recipient,'Muster GmbH');
  assert.equal(s.source,'ai');
  assert.match(s.reason,/mehrere Beträge/);
});

test('Erfundene oder bereits beglichene Beträge werden nicht vorgeschlagen',()=>{
  const invented=validate(invoice({amount_cents:99900,currency:'EUR',due,evidence:totals}),text);
  assert.equal(invented.data.payment_suggestion,undefined,'999,00 steht nirgends im Dokument');
  const debit='Der Betrag von 1.245,60 EUR wird per Lastschrift eingezogen.';
  const settled=validate(invoice({amount_cents:124560,currency:'EUR',due:null,evidence:debit}),text+'\n'+debit);
  assert.equal(settled.data.payment_suggestion,undefined);
});

test('Das Zahlungsformular übernimmt den Vorschlag sichtbar als Vorschlag',()=>{
  const ctx=vm.createContext({Intl,Date,Math,console,document:{getElementById:()=>({innerHTML:''}),addEventListener(){}}});
  vm.runInContext(fs.readFileSync(path.join(__dirname,'..','public','app.js'),'utf8').replace(/register\(\);refresh\(\);\s*$/,''),ctx);
  vm.runInContext(fs.readFileSync(path.join(__dirname,'..','public','post-ui.js'),'utf8'),ctx);
  const doc=`{id:5,title:'Rechnung',review:'manual',history:[],tasks:[],archive:'present',payment:null,
    analysis:{type:'invoice',payment_recipient:'Muster GmbH',payment_suggestion:{amount_cents:124560,currency:'EUR',due:'2026-12-15',recipient:'Muster GmbH',source:'text',reason:'Aus der Zeile „Gesamtbetrag: 1.245,60 €“ gelesen.'}}}`;
  const html=vm.runInContext('postDetail('+doc+')',ctx);
  assert.match(html,/name="amount"[^>]*value="1245.60"/);
  assert.match(html,/name="due" type="date" value="2026-12-15"/);
  assert.match(html,/Vorschlag aus dem Dokumenttext, bitte mit dem Original vergleichen/);
  assert.match(html,/<details class="post-details" open><summary>Zahlbetrag prüfen: 1\.245,60\s€ \(Vorschlag\)/);
  const confirmed=vm.runInContext('postDetail({...'+doc+',payment:{amount_cents:5000,currency:"EUR",due:null,recipient:"X"}})',ctx);
  assert.match(confirmed,/name="amount"[^>]*value="50.00"/,'eine bestätigte Zahlung hat Vorrang');
  assert.doesNotMatch(confirmed,/Vorschlag aus dem Dokumenttext/);
});

test('Ohne KI-Betrag liest HOM eine eindeutige Gesamtbetragszeile als Vorschlag',async t=>{
  const {DatabaseSync}=require('node:sqlite');
  const {createWorkflow}=require('../src/post');
  const {createDocumentRouting}=require('../src/document-routing');
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);
    CREATE TABLE households(id INTEGER PRIMARY KEY,name TEXT,active INTEGER);
    CREATE TABLE auth_users(id INTEGER PRIMARY KEY,display_name TEXT,active INTEGER,role TEXT);
    CREATE TABLE invoices(id INTEGER PRIMARY KEY,provider TEXT,invoice_number TEXT,household_id INTEGER,paperless_document_id INTEGER);`);
  const routing=createDocumentRouting(db);
  routing.save({mail_tag:2,scanner_tag:31,mappings:[],rules:[]});
  const atomic=fn=>{db.exec('BEGIN');try{const result=fn();db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}};
  const content='Muster GmbH\nRechnungsnummer: R-7\nRechnung R-7 vom 01.12.2026.\nGesamtbetrag: 119,00 €\nZahlbar innerhalb von 14 Tagen.';
  const raw={id:7,title:'Rechnung 7',modified:'1',created:'2026-12-01',tags:[31],owner:7,correspondent:null,document_type:null,content};
  const workflow=createWorkflow({db,documentRouting:routing,atomic,approved:()=>true,config:{HOM_POST_ENABLED:'1'},
    paperless:{workflowScope:()=>'archive',workflowPage:async()=>({documents:[raw],next:false}),workflowDocument:async()=>({...raw}),
      applyInvoiceMetadata:async d=>d,applyDocumentTitle:async d=>d},
    garlic:{ready:true,model:'fixture',async analyze(){
      return {type:'invoice',confidence:'high',sender:'Muster GmbH',recipient:null,invoice_number:'R-7',invoice_date:'2026-12-01',
        invoice_date_evidence:'Rechnung R-7 vom 01.12.2026.',action_required:false,summary:'Rechnung',payment_recipient:'Muster GmbH',
        payment_status:null,payment_status_evidence:null,no_action_evidence:null,actions:[],payment:null};
    }}});
  await workflow.sync(true);
  const doc=await workflow.detail(7);
  assert.equal(doc.payment,null);
  assert.deepEqual({...doc.analysis.payment_suggestion},{amount_cents:11900,currency:'EUR',due:null,recipient:'Muster GmbH',source:'text',
    reason:'Aus der Zeile „Gesamtbetrag: 119,00 €“ gelesen.'});
  await workflow.change(7,{action:'payment',amount_cents:11900,currency:'EUR',recipient:'Muster GmbH',invoice_number:'R-7',invoice_date:'2026-12-01',due:null},'Eric');
  const confirmed=await workflow.detail(7);
  assert.equal(confirmed.payment.amount_cents,11900);
  assert.equal(confirmed.analysis.payment_suggestion,undefined,'nach der Bestätigung ist der Vorschlag erledigt');
});
