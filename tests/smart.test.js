
'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {receipt,quickReview,category}=require('../src/receipt');
const {createExpenses}=require('../src/post-expenses');
const {parseMoney}=require('../src/money');
const {createDocumentRouting}=require('../src/document-routing');
const {createWorkflow}=require('../src/post');
const day='2026-12-10';
const doc=id=>({id,document_type:null,correspondent:null,owner:7,modified:'2026-10-10',tags:[2],title:'Test',created:'2026-10-10',
  content:['Absender: Muster GmbH','Rechnungsnummer: R-10'+id,'Rechnungsdatum: 01.10.2026',
    'Leistung: Strom','Leistungszeitraum: 01.0'+id+'.2026 bis 20.0'+id+'.2026',
    'Gesamtbetrag: 125,00 EUR','Der Betrag wurde bereits bezahlt.'].join('\n')});

test('Schnellprüfung nur für vollständige Formate und belegte Zahlungsarten',()=>{
  const raw=doc(1);
  assert.equal(quickReview(raw,day).data.invoice_facts.payment_status.value,'paid');
  const dd=quickReview({...raw,content:raw.content.replace('wurde bereits bezahlt','wird per Lastschrift eingezogen')},day);
  assert.equal(dd.data.invoice_facts.payment_status.value,'direct_debit');
  assert.equal(dd.data.invoice_facts.payment_due,null);
  assert.equal(dd.payment,null);
  assert.equal(quickReview({content:'Versandbestätigung\nEs ist keine weitere Aktion erforderlich.'},day).data.type,'information');
  for(const line of ['Zahlbar in 10 Tagen','Gutschrift','Gesamtbetrag: 222,00 EUR','Kündigen bis morgen'])
    assert.equal(quickReview({...raw,content:raw.content.replace('Leistung: Strom',line)},day),null);
  assert.equal(category('REWE · Lebensmittel'),'lebensmittel');
  assert.equal(category('Gas und Strom'),null);
  assert.equal(receipt({...raw,content:raw.content.replace('Gesamtbetrag','Restbetrag')},{}).amount,null);
});
function fixture(t){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec("CREATE TABLE households(id INTEGER PRIMARY KEY,name TEXT,active INTEGER);INSERT INTO households VALUES(1,'Nord',1);"+
    "CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);CREATE TABLE auth_users(id INTEGER PRIMARY KEY,display_name TEXT,role TEXT,active INTEGER);"+
    "CREATE TABLE tariffs(kind TEXT,recurring_cost_mode TEXT,valid_from TEXT);"+
    "CREATE TABLE invoices(id INTEGER PRIMARY KEY,provider TEXT,invoice_number TEXT,household_id INTEGER,paperless_document_id INTEGER,kind TEXT,period_start TEXT,period_end TEXT,amount_cents INTEGER,distribution TEXT)");
  const routing=createDocumentRouting(db);
  const target={kind:'household',id:1};
  routing.save({mail_tag:2,scanner_tag:31,mappings:[{owner:7,target}],rules:[]});
  const expenses=createExpenses({db,routing,allowed:raw=>raw.tags.includes(2),
    validate:(_,c)=>({...c,amount_cents:parseMoney(c.amount_eur)}),
    insert:(_,c)=>db.prepare("INSERT INTO invoices VALUES(NULL,?,?,?,?,?,?,?,?,?)").run(c.provider,c.invoice_number,c.household_id,c.paperless_document_id,c.kind,c.period_start,c.period_end,c.amount_cents,c.distribution).lastInsertRowid});
  return {db,expenses,routing,target:{...target,name:'Nord'}};
}
test('Vorschau, Freigabe und Grenzen für Folgebuchungen',t=>{
  const {db,expenses:e,target}=fixture(t);
  db.exec("CREATE TABLE post_documents(id INTEGER,scope TEXT);INSERT INTO post_documents VALUES(2,'a')");
  const raw=doc(1),a=quickReview(raw,day).data;
  const plan=e.preview('a',raw,a,target);
  assert.deepEqual(plan.reasons,[]);
  assert.equal(plan.candidate.amount_eur,'125.00');
  const auto=r=>e.automatic('a',r,quickReview(r,day).data,target,day);
  assert.equal(auto(raw),undefined);
  assert.throws(()=>e.book('a',raw,a,target,{revision:'alt'},'Eric'),/geändert/);
  const body={revision:plan.revision,remember:true};
  e.book('a',raw,a,target,body,'Eric');
  assert.throws(()=>e.book('a',raw,a,target,body,'Eric'),/gebucht/);
  assert.equal(auto(doc(2)),undefined);
  assert.equal(auto(doc(4)),2);
  assert.equal(auto(doc(4)),undefined);
  assert.equal(e.recurring('a',doc(5),day).data.invoice_number,'R-105');
  assert.equal(e.recurring('a',{...doc(5),content:doc(5).content+'\nZusätzliche Angabe'},day),null);
  assert.equal(auto({...doc(3),owner:8}),undefined);
  assert.equal(auto({...doc(3),content:doc(3).content.replace('125,00','999,99')}),undefined);
  assert.equal(auto({...doc(3),content:doc(3).content.replaceAll('.03.','.04.')}),undefined);
  assert.equal(auto({...doc(3),tags:[]}),undefined);
  assert.equal(db.prepare('SELECT sum(amount_cents) n FROM invoices WHERE household_id=1').get().n,25000);
  db.exec("INSERT INTO tariffs VALUES('strom','fixed_monthly','2026-01-01')");
  assert.equal(auto(doc(3)),undefined);
  e.remove('a',plan.key);
  assert.equal(e.list('a').length,0);
});
test('HOM verarbeitet lokal, bietet die Ausgabe an und prüft den Originalstand vor dem Buchen',async t=>{
  const {db,expenses,routing}=fixture(t);
  const raw=doc(1);
  raw.content=raw.content.replaceAll('2026','2024');
  const workflow=createWorkflow({db,expenses,documentRouting:routing,atomic:fn=>fn(),approved:()=>true,
    config:{HOM_POST_ENABLED:'1'},garlic:{ready:true,model:'fixture',async analyze(){throw Error('unerwarteter KI-Aufruf');}},
    paperless:{workflowScope:()=>'a',workflowPage:async()=>({documents:[raw],next:false}),workflowDocument:async()=>({...raw}),applyInvoiceMetadata:async d=>d}});
  await workflow.sync(true);
  assert.equal(workflow.status().error,null);
  const first=await workflow.detail(1);
  assert.equal(first.review,'passed',first.issue);
  const smart=workflow.smartOverview();
  assert.equal(smart.timing.local,1);
  assert.equal(smart.pending.length,1);
  assert.equal(smart.payments.n,0);
  const body={id:1,analysis_revision:first.routing.analysis_revision,revision:first.routing.booking.revision};
  const text=raw.content;
  raw.content+=' Korrektur';
  await assert.rejects(workflow.bookExpense(body,'Eric'),/aktuell/);
  raw.content=text;
  await workflow.bookExpense(body,'Eric');
  assert.equal(workflow.smartOverview().pending.length,0);
  assert.equal((await workflow.detail(1)).routing.expense.linked,true);
});

test('Monatsübersicht trennt Anteile, Direktkosten, Monatspauschalen und Ausreißer',()=>{
  const vm=require('node:vm');
  const scope=vm.createContext({document:{addEventListener(){}}});
  vm.runInContext(require('node:fs').readFileSync(require.resolve('../public/smart.js'),'utf8'),scope);
  const invoices=[1,2,3,4].map(id=>({id,provider:'Versorger',kind:'strom',household_id:null,amount_cents:id===4?18000:10000,
    period_start:'2026-0'+id+'-01',period_end:'2026-0'+id+'-25',shares:{1:9000,2:9000}}));
  invoices.push({id:5,provider:'Markt',kind:'lebensmittel',household_id:1,amount_cents:900,period_end:'2026-04-04',shares:{1:900}});
  const report=[...invoices,{id:5,source:'monthly_contract',amount_cents:400,period_end:'2026-04-30',shares:{1:200,2:200}}];
  const home=scope.monthlyCosts(report,invoices,'2026-04','1');
  assert.equal(home.shared,9200);
  assert.equal(home.direct,900);
  assert.equal(home.alerts.length,1);
  assert.equal(scope.monthlyCosts(report,invoices,'2026-04','2').direct,0);
  assert.equal(scope.monthlyCosts(report,invoices,'2026-04','').shared,18400);
});
test('Hausgemeinschaft mit freigegebenem Schlüssel, Ausgabensperre nach Deaktivieren',t=>{
  const {db,expenses:e,routing}=fixture(t);
  const target={kind:'house',name:'Hausgemeinschaft'};
  routing.save({mail_tag:2,scanner_tag:31,mappings:[{owner:7,target:{kind:'house'}}],rules:[]});
  db.exec("CREATE TABLE post_documents(id INTEGER,scope TEXT)");
  const raw=doc(1),a=quickReview(raw,day).data,plan=e.preview('a',raw,a,target);
  assert.equal(plan.candidate.household_id,null);
  assert.throws(()=>e.book('a',raw,a,target,{revision:plan.revision},'Eric'),/Umlage/);
  e.book('a',raw,a,target,{revision:plan.revision,remember:true,distribution:'persons'},'Eric');
  assert.equal(e.automatic('a',doc(2),quickReview(doc(2),day).data,target,day),2);
  assert.equal(db.prepare("SELECT count(*) n FROM invoices WHERE distribution='persons' AND household_id IS NULL").get().n,2);
  e.remove('a',plan.key);
  assert.equal(e.automatic('a',doc(3),quickReview(doc(3),day).data,target,day),undefined);
});
test('Monatsübersicht verteilt Jahresrechnungen anteilig statt alles im letzten Monat',()=>{
  const vm=require('node:vm');
  const scope=vm.createContext({document:{addEventListener(){}}});
  vm.runInContext(require('node:fs').readFileSync(require.resolve('../public/smart.js'),'utf8'),scope);
  const year={id:1,provider:'Muster-Gas GmbH',kind:'gas',household_id:null,amount_cents:365000,
    period_start:'2026-01-01',period_end:'2026-12-31',shares:{1:182500,2:182500}};
  const quarter={id:2,provider:'Wasser',kind:'wasser',household_id:2,amount_cents:9000,
    period_start:'2026-10-15',period_end:'2026-11-14',shares:{2:9000}};
  const rows=[year,quarter];
  assert.equal(scope.monthlyCosts(rows,rows,'2026-12','').shared,31000,'Dezember: 31 von 365 Tagen');
  assert.equal(scope.monthlyCosts(rows,rows,'2026-02','').shared,28000);
  assert.equal(scope.monthlyCosts(rows,rows,'2026-02','1').shared,14000);
  assert.equal(scope.monthlyCosts(rows,rows,'2026-10','2').direct,4935,'17 von 31 Tagen');
  assert.equal(scope.monthlyCosts(rows,rows,'2026-11','2').direct,4065);
  const all=['01','02','03','04','05','06','07','08','09','10','11','12'].reduce((sum,m)=>sum+scope.monthlyCosts(rows,rows,'2026-'+m,'').shared,0);
  assert.equal(all,365000,'über das Jahr summiert ergibt sich der volle Betrag');
});
