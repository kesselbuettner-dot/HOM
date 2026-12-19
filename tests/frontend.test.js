'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
function pageRender(){
 const src=fs.readFileSync(path.join(__dirname,'..','public','app.js'),'utf8').replace(/register\(\);refresh\(\);\s*$/,'');
 const ctx=vm.createContext({Intl,Date,Math,console,document:{getElementById:()=>({innerHTML:''})}});vm.runInContext(src,ctx);
 vm.runInContext(`db={households:[{id:1,name:'EG',area_m2:72,occupants:2,active:1}],meters:[],readings:[],tariffs:[],invoices:[],payments:[]};report={year:2026,households:[{id:1,name:'EG',area_m2:72,occupants:2,cost_cents:9800,paid_cents:9000,balance_cents:800,by_kind:{strom:9800}}],invoices:[],warnings:[],totals:{cost_cents:9800,paid_cents:9000,balance_cents:800},kinds:{strom:9800}};year=2026;`,ctx);
 return ctx;
}
test('Menü und Dokumentfunktionen sind vor dem ersten Abruf der Startseite geladen',()=>{
 const html=fs.readFileSync(path.join(__dirname,'..','public','index.html'),'utf8');
 const order=[...html.matchAll(/<script src="\/(.*?)" defer>/g)].map(m=>m[1]);
 for(const dependency of ['navigation.js','post-ui.js','smart.js']){
   assert.ok(order.includes(dependency)&&order.indexOf(dependency)<order.indexOf('app.js'));
 }
});

test('Dashboard und Jahresabrechnung erzeugen die erwarteten HTML-Ansichten',()=>{
 const ctx=pageRender();const dashboard=vm.runInContext('dashboard()',ctx);const report=vm.runInContext('reportPage()',ctx);assert.match(dashboard,/Alles im Blick/);assert.match(dashboard,/EG/);assert.match(report,/Jahresabrechnung/);assert.match(report,/\bPDF\b/);assert.match(report,/Excel/);
});
test('Übersicht zeigt alle Kategorien, verlinkt Kennzahlen und nennt einen ausgeglichenen Saldo',()=>{
 const ctx=pageRender();
 const html=vm.runInContext(`
   report.kinds={gas:8000,strom:7000,wasser:6000,abwasser:5000,heizung:4000,muell:3000,internet:2000,versicherung:1000};
   report.totals.balance_cents=0;
   dashboard()`,ctx);
 assert.match(html,/Versicherung/);
 assert.match(html,/Ausgeglichen/);
 for(const name of ['invoices','payments','report','households'])
   assert.match(html,new RegExp('class="card stat( stat-main)?" data-nav="'+name+'"'));
 assert.match(html,/class="card stat stat-main" data-nav="report"/,'Saldo ist die hervorgehobene Hauptzahl');
});

test('Einstellungsbereiche haben eindeutige Ziele und laden den Updatebereich zuerst',()=>{
 const ctx=pageRender();
 const html=vm.runInContext("account={role:'admin'};settingsPage()",ctx);
 const areas=[...html.matchAll(/aria-controls="(area-[a-z]+)"/g)].map(m=>m[1]);
 assert.equal(new Set(areas).size,6);
 assert.match(html,/id="area-learning" hidden>/);
 for(const id of areas)assert.equal(html.split('id="'+id+'"').length,2);
 assert.match(html,/id="area-house"><section [^>]+id="webUpdate"/);
 assert.match(html,/id="area-routing" hidden>/);
 assert.doesNotMatch(vm.runInContext("account.role='user';settingsPage()",ctx),/data-area|webUpdate/);
});

test('Mobile KI- und Dokumentansicht behalten Überschriften, beide Raten und die Aktion zum Öffnen',()=>{
 const ctx=pageRender();
 ctx.document.addEventListener=()=>{};
 vm.runInContext(fs.readFileSync(path.join(__dirname,'..','public','post-ui.js'),'utf8'),ctx);
 const html=vm.runInContext(`postOverview({
   state:{enabled:true,configured:true,approved:true,garlic_ready:true,
     preview:[{kind:'document',status:'done',duration_ms:54000,request_tokens_per_second:4.372,generation_tokens_per_second:8.7}]},
   counts:{actionable:1},items:[{id:7,title:'Beleg <A>',review:'manual',tasks:[]}],total:1
 })`,ctx);
 assert.match(html,/data-title="Gesamtdauer">54 s/);
 assert.match(html,/data-title="Token\/s · HOM berechnet"><span [^>]+>4,372/);
 assert.match(html,/data-title="Token\/s · Garlic-Generierung">8,7/);
 assert.match(html,/data-title="Dokument"><strong>Beleg &lt;A&gt;/);
 assert.match(html,/data-post-command="open" data-post-value="7"/);
});

test('Lernhinweise sind unverbindlich und zeigen keine fremden Zahlungsdaten',()=>{
 const ctx=pageRender();
 ctx.document.addEventListener=()=>{};
 vm.runInContext(fs.readFileSync(path.join(__dirname,'..','public','post-ui.js'),'utf8'),ctx);
 const html=vm.runInContext(`learningHints({hints:[
   {category:'field',sender:'A&B <test>',label:'Zahlungsziel',count:3},
   {category:'task',key:'reply',accepted:true,label:'Antwort',result:'Übernommen',sender:'A&B',count:4}
 ]})`,ctx);
 assert.match(html,/A&amp;B &lt;test&gt;/);
 assert.match(html,/Zahlungsziel prüfen/);
 assert.match(html,/Aufgabe vorbereiten/);
 assert.doesNotMatch(html,/data-post-form="payment"|data-post-command="paid"/);
});

test('Benutzerformular sendet neue und bearbeitete Konten über die API',async()=>{
 const ctx=pageRender(),listeners={},calls=[];
 ctx.document={getElementById:()=>({add(){},addEventListener(){}}),addEventListener:(type,fn)=>{listeners[type]=fn;}};
 ctx.Option=class {};
 ctx.FormData=class {constructor(form){this.values=form.values;}get(name){return this.values[name];}};
 ctx.api=async(url,options)=>calls.push({url,method:options.method});
 vm.runInContext("notify=()=>{};refresh=async()=>{};register();account={role:'admin'}",ctx);
 const html=vm.runInContext('usersPage()',ctx);
 assert.match(html,/<form id="manageUserForm" method="post"/);
 assert.doesNotMatch(html,/name="id"/);
 for(const editId of ['', '7']){
   let prevented=false;
   const form={id:{},getAttribute:()=>'manageUserForm',values:{managed_user_id:editId,password:'Testpasswort',username:'testmitglied',role:'user'}};
   await listeners.submit({target:form,preventDefault:()=>{prevented=true;}});
   assert.equal(prevented,true);
 }
 assert.deepEqual(calls,[{url:'/api/users',method:'POST'},{url:'/api/users/7',method:'PATCH'}]);
});

test('Formulare für Rechnungen und Zähler lassen sich generieren',()=>{
 const ctx=pageRender();const invoice=vm.runInContext("modalFields('invoice')",ctx),meter=vm.runInContext("modalFields('meter')",ctx);assert.match(invoice,/PDF-Rechnung/);assert.match(invoice,/Umlageschlüssel/);assert.match(meter,/Zählerfaktor/);
});

test('Hausname und Benutzerverwaltung sind im Frontend sichtbar',()=>{
 const ctx=pageRender();
 vm.runInContext("houseTitle='Haus am Garten';account={id:1,username:'hom',display_name:'Administrator',role:'admin'};users=[{id:1,username:'hom',display_name:'Administrator',role:'admin',active:1}];",ctx);
 assert.match(vm.runInContext('dashboard()',ctx),/Haus am Garten/);
 assert.match(vm.runInContext('settingsPage()',ctx),/Haus am Garten/);
 assert.match(vm.runInContext('usersPage()',ctx),/Benutzerverwaltung/);
 assert.match(vm.runInContext('profilePage()',ctx),/Passwort ändern/);
 vm.runInContext("account.role='user'",ctx);
 assert.match(vm.runInContext('usersPage()',ctx),/Kein Zugriff/);
});

test('Post-Stapel zeigt das PDF und wechselt erst nach erfolgreicher Bestätigung',async()=>{
 const ctx=pageRender();
 const listeners={};
 Object.assign(ctx,{
  clearTimeout(){},setTimeout(){},window:{scrollTo(){}},confirm:()=>true,
  document:{addEventListener:(type,handler)=>{listeners[type]=handler;}}
 });
 vm.runInContext(fs.readFileSync(path.join(__dirname,'..','public','post-ui.js'),'utf8'),ctx);
 vm.runInContext(`
  view='post';
  notify=()=>{};
  refreshPostBadge=()=>{};
  let rejectApproval=true;
  const changes=[];
  api=async (url,options)=>{
    if (url==='/api/post/review-batch') return {ids:[101,102,103]};
    if (url.startsWith('/api/post?')) return {state:{},counts:{},items:[],total:0};
    const id=Number(url.split('/').at(-1));
    if (options?.method==='PATCH') {
      if (rejectApproval) throw new Error('Konflikt');
      changes.push({id,...JSON.parse(options.body)});
      return {ok:true};
    }
    return {id,title:'Testdokument',review:'passed',tasks:[],history:[]};
  };
 `,ctx);
 async function click(command,value=''){
  const button={dataset:{postCommand:command,postValue:value}};
  await listeners.click({target:{closest:selector=>selector==='[data-post-command]'?button:null}});
 }
 const html=()=>vm.runInContext('root.innerHTML',ctx);
 await click('open','102');
 assert.match(html(),/Dokument 2 von 3/);
 assert.match(html(),/src="\/api\/post\/documents\/102\/preview"/);
 await click('approve','passed');
 assert.match(html(),/Dokument 2 von 3/);
 vm.runInContext('rejectApproval=false',ctx);
 await click('approve','passed');
 assert.match(html(),/Dokument 3 von 3/);
 assert.match(html(),/src="\/api\/post\/documents\/103\/preview"/);
 await click('skip-batch');
 assert.match(html(),/Dokumente & Aufgaben/);
 assert.equal(vm.runInContext('JSON.stringify(changes)',ctx),'[{"id":102,"action":"approve"}]');
});

test('Die Korrespondenz liegt direkt neben dem Dokument und maskiert Mail-Inhalte',()=>{
 const ctx=pageRender();
 ctx.document.addEventListener=()=>{};
 vm.runInContext(fs.readFileSync(path.join(__dirname,'..','public','post-ui.js'),'utf8'),ctx);
 const html=vm.runInContext(`postDetail({id:12,title:'Beleg',review:'passed',history:[],mail_ready:true,
   tasks:[{id:7,title:'Reparatur',task_type:'repair',status:'open',mail:[
    {id:9,direction:'in',email:'service@example.test',subject:'Angebot',body:'<script>test</script>',unread:1}
   ]}]})`,ctx);
 assert.match(html,/Dokumentvorschau/);
 assert.match(html,/Versand pr\u00fcfen/);
 assert.match(html,/Neue Antwort/);
 assert.match(html,/&lt;script&gt;test&lt;\/script&gt;/);
 assert.doesNotMatch(html,/<script>test<\/script>/);
});

test('Gmail zeigt Gesamtfortschritt, dauerhafte Verschiebungen und den aktuellen Stapel',()=>{
 const ctx=pageRender();
 ctx.mailFixture={ready:true,mode:'quarantine',automatic:true,running:true,counts:{},mailRules:{rules:{enabled:true},progress:{stage:'KI prüft 4 Mails',total:1000,scanned:1000,processed:600,remaining:400,checked:24,moved:3,updatedAt:Date.now()},totals:{moved:17},ai:{active:{kind:'document'}}}};
 const status=vm.runInContext('mailTriageStatus(mailFixture)',ctx);
 assert.match(status,/600 von 1000/);assert.match(status,/60 %/);assert.match(status,/400 noch offen/);assert.match(status,/24 geprüft, 3 verschoben/);assert.match(status,/Insgesamt 17/);assert.match(status,/wartet auf/);
 vm.runInContext("account={role:'admin'}",ctx);
 assert.match(vm.runInContext('settingsPage()',ctx),/id="mailRuleProgress"/);
});

test('HOM 2.0 behält die Aufgabenauswahl beim Zurückgehen und bei einem Speicherkonflikt',async()=>{
 const ctx=pageRender(),listeners={},requests=[];
 const entries=[['choice','tasks'],['task_types','cancel']];
 Object.assign(ctx,{
   crypto:require('node:crypto').webcrypto,
   window:{scrollTo(){}},clearTimeout(){},setTimeout(){},
   document:{addEventListener:(type,handler)=>{listeners[type]=handler;}},
   FormData:class {
     constructor(form){this.entries=form.entries;}
     [Symbol.iterator](){return this.entries.values();}
     get(key){return this.entries.find(([name])=>name===key)?.[1];}
     getAll(key){return this.entries.filter(([name])=>name===key).map(([,value])=>value);}
     has(key){return this.get(key)!==undefined;}
   }
 });
 vm.runInContext(fs.readFileSync(path.join(__dirname,'..','public','post-ui.js'),'utf8'),ctx);
 vm.runInContext("view='post';postFilter='human';postHuman=true;notify=()=>{};refreshPostBadge=()=>{}",ctx);
 ctx.api=async(url,options)=>{
   if (url==='/api/post/review-batch') return {ids:[1,2]};
   const id=Number(url.split('/').at(-1));
   if (options?.method==='PATCH') {
     requests.push(JSON.parse(options.body));
     if (requests.length===1) throw Error('Konflikt');
     return {ok:true};
   }
   return {id,title:'Vertrag '+id,review:'passed',tasks:[],history:[],review_control:{
     revision:'revision-'+id,pending:true,proposals:[{kind:'cancel',description:'Vertrag kündigen.'}]
   }};
 };
 const click=async command=>{
   const button={dataset:{postCommand:command}};
   await listeners.click({target:{closest:selector=>selector==='[data-post-command]'?button:null}});
 };
 const form={dataset:{postForm:'decision',revision:'revision-1'},entries,querySelectorAll:()=>[]};
 const submit=()=>listeners.submit({target:form,preventDefault(){},submitter:{}});
 const html=()=>vm.runInContext('root.innerHTML',ctx);
 await click('start-batch');
 listeners.change({target:{form}});
 await click('skip-batch');
 assert.match(html(),/Dokument 2 von 2/);
 await click('previous-batch');
 assert.match(html(),/name="task_types" value="cancel" checked/);
 await submit();
 assert.match(html(),/Dokument 1 von 2/);
 await submit();
 assert.match(html(),/Dokument 2 von 2/);
 assert.equal(requests[0].request_id,requests[1].request_id);
 assert.deepEqual(requests[1].task_types,['cancel']);
});

test('Browser-Update zeigt nur bei einem Angebot einen Knopf und bleibt beim Neustart im Fortschritt',async()=>{
 const ctx=pageRender(),scheduled=[];
 const progress={hidden:true,removeAttribute(name){delete this[name];}};
 const offer={hidden:true,dataset:{}};
 const status={textContent:'',append(value){this.textContent+=value;}};
 const panel={isConnected:true,querySelector(selector){
  return selector==='progress'?progress:selector==='[role="status"]'?status:offer;
 }};
 let response={configured:true,available:false};
 Object.assign(ctx,{
  clearTimeout(){},setTimeout(fn,delay){scheduled.push(delay);},
  AbortSignal,webUpdateFixture:panel,api:async()=>{if(response instanceof Error)throw response;return response;}
 });
 vm.runInContext("account={role:'admin'};view='settings';window={};",ctx);
 ctx.document.getElementById=()=>panel;
 const load=()=>vm.runInContext('loadWebUpdate()',ctx);
 await load();
 assert.equal(offer.hidden,true);
 assert.equal(status.textContent,'Auf dem neuesten Stand');
 response={configured:true,available:true,target:'sha256:test'};
 await load();
 assert.equal(offer.hidden,false);
 response={configured:true,operation:{phase:'downloading'}};
 await load();
 assert.equal(progress.hidden,false);
 assert.equal(status.textContent,'Wird geladen');
 response=new Error('Gateway unavailable');
 await load();
 assert.equal(progress.hidden,false);
 assert.match(status.textContent,/Warte auf die Verbindung/);
 assert.equal(scheduled.at(-1),2000);
 response={configured:true,available:false,operation:{phase:'done',updated:new Date().toISOString()}};
 await load();
 assert.equal(progress.value,100);
 assert.equal(status.textContent,'Update fertig');
});
test('Saldo erscheint ohne Vorzeichen als Guthaben oder Nachzahlung und Tabellenzellen tragen ihre Spaltentitel',()=>{
 const ctx=pageRender();
 const credit=vm.runInContext('report.totals.balance_cents=-256000;dashboard()',ctx);
 assert.match(credit,/Guthaben/);
 assert.match(credit,/2\.560,00/);
 assert.doesNotMatch(credit,/-2\.560,00/);
 const due=vm.runInContext('report.totals.balance_cents=12000;reportPage()',ctx);
 assert.match(due,/Nachzahlung/);
 assert.match(due,/class="balance-due"/);
 const html=vm.runInContext("table(['Name','Betrag',''],[tr(['A','1 €','<button class=\"btn\">x</button>'])])",ctx);
 assert.match(html,/class="data-table stacked"/);
 assert.match(html,/<td data-title="Name">A<\/td><td data-title="Betrag">1 €<\/td><td>/);
});
test('Übersicht ordnet Status, Hauptzahl, Diagramme und Rechnungen und färbt Kostenarten einheitlich',()=>{
 const ctx=pageRender();
 const html=vm.runInContext(`account={role:'admin'};report.kinds={gas:8000,strom:7000};
   db.invoices=[{id:1,provider:'Gaswerk',kind:'gas',period_start:'2026-01-01',period_end:'2026-12-31',amount_cents:8000}];dashboard()`,ctx);
 const order=['stat-main','id="homInbox"','id="homSystem"','data-slot="month"','Kosten nach Kategorie','data-slot="activity"','Kosten je Haushalt','Aktuelle Rechnungen'].map(x=>html.indexOf(x));
 assert.ok(order.every(i=>i>=0),'alle Bereiche vorhanden');
 assert.deepEqual([...order].sort((a,b)=>a-b),order,'Reihenfolge');
 assert.match(html,/background:var\(--kind-gas\)/);
 assert.match(html,/<span class="pill kind-gas">Gas<\/span>/);
 assert.equal(vm.runInContext("kindBadge('<x>')",ctx),'<span class="pill kind-sonstiges">&lt;x&gt;</span>');
});
test('Navigation oben: keine Sidebar, Posteingang mit Unterbereichen, Themes vor allen anderen Skripten',()=>{
 const html=fs.readFileSync(path.join(__dirname,'..','public','index.html'),'utf8');
 assert.doesNotMatch(html,/class="sidebar"/);
 const scripts=[...html.matchAll(/<script src="\/(.*?)"( defer)?>/g)];
 assert.equal(scripts[0][1],'theme.js');
 assert.equal(scripts[0][2],undefined,'theme.js läuft vor dem ersten Zeichnen');
 // IDs, die app.js und post-ui.js setzen, gibt es genau einmal.
 for(const id of ['navPost','navPostCount','navMyTasks','navSettings','navUsers','navKi','navDocumentCleanup','shortPost','shortTasks','crumbLabel','headerHouseTitle','brandHouseTitle','accountName','yearPick','moreMenu'])
   assert.equal(html.split('id="'+id+'"').length,2,id);
 assert.match(html,/id="subnav"[^>]*>[\s\S]*data-nav="ki"[\s\S]*data-nav="documentCleanup"/);
 for(const type of ['invoice','reading','payment'])assert.match(html,new RegExp('data-add="'+type+'"'));
});
test('Posteingang-Karte verlinkt Filter und zeigt die Zahlen aus dem Systemstatus',()=>{
 const ctx=pageRender();
 const html=vm.runInContext("account={role:'admin'};dashboard()",ctx);
 assert.match(html,/id="homInbox"/);
 assert.match(html,/class="dash-top"/);
 assert.doesNotMatch(vm.runInContext("account={role:'user'};dashboard()",ctx),/homInbox/,'Mitglieder sehen keinen Posteingang');
 const card={querySelector:()=>card.status,status:{outerHTML:''}};
 vm.runInContext('inboxRows',ctx)(card,{docs:{counts:{manual:2,failed:1,queued:22}},mail:{ready:true,mode:'quarantine',remaining:38}},3);
 const rows=card.status.outerHTML;
 for(const [filter,count] of [['actionable',3],['review',2],['technical',1]])
   assert.match(rows,new RegExp('data-post-filter="'+filter+'"[\\s\\S]*?class="n">'+count+'<'));
 assert.match(rows,/data-nav="ki"[\s\S]*?class="n">22</);
 assert.match(rows,/data-settings-area="mail"[\s\S]*?class="n">38</);
});
test('Übersicht zeigt den laufenden KI-Auftrag kompakt mit Fortschritt',()=>{
 const ctx=pageRender();
 ctx.document.addEventListener=()=>{};
 vm.runInContext(fs.readFileSync(path.join(__dirname,'..','public','post-ui.js'),'utf8'),ctx);
 const html=vm.runInContext(`postActivityCompact({enabled:true,configured:true,approved:true,garlic_ready:true,model:'Qwen',
   activity:{waiting:2},preview:[{kind:'document',status:'running',title:'Jahresrechnung <S>',section:{number:4,total:6},duration_ms:54000,generation_tokens_per_second:8.7}]})`,ctx);
 assert.match(html,/Jahresrechnung &lt;S&gt;/);
 assert.match(html,/Abschnitt 4 von 6/);
 assert.match(html,/aria-valuenow="50"/);
 assert.match(html,/54 s/);
 assert.match(html,/8,7 Token\/s/);
 assert.match(html,/Danach: 2 weitere Aufträge/);
 assert.match(vm.runInContext('postActivityCompact({enabled:true,configured:true,approved:true,garlic_ready:true,preview:[]})',ctx),/Gerade läuft kein KI-Auftrag/);
});
test('Rechnungsdialog zeigt Pflichtangaben zuerst und klappt optionale Angaben ein',()=>{
 const ctx=pageRender();
 const html=vm.runInContext("modalFields('invoice',{})",ctx);
 const more=html.indexOf('id="invoiceMore"');
 for(const name of ['provider','kind','amount_eur','period_start','period_end','distribution'])
   assert.ok(html.indexOf('data-field="'+name+'"')<more,name+' steht vor den weiteren Angaben');
 for(const name of ['invoice_number','attachment','note'])
   assert.ok(html.indexOf('data-field="'+name+'"')>more,name+' ist eingeklappt');
 assert.match(html,/class="drop-zone"/);
 assert.match(html,/data-paperless-clear hidden>/,'ohne Verknüpfung kein Entfernen-Knopf');
});
test('Offene Vorschläge stehen oben mit zwei Entscheidungsknöpfen und ehrlich in der Liste',()=>{
 const ctx=pageRender();
 ctx.document.addEventListener=()=>{};
 vm.runInContext(fs.readFileSync(path.join(__dirname,'..','public','post-ui.js'),'utf8'),ctx);
 const doc=`{id:12,title:'Telekom',review:'passed',history:[],tasks:[],archive:'present',
   analysis:{type:'invoice',proposals:[{kind:'pay',description:'Rechnung <b>zahlen</b>',priority:'high',due:'2026-12-20'}]}}`;
 const html=vm.runInContext('postDetail('+doc+')',ctx);
 assert.match(html,/Was ist zu tun\?/);
 assert.match(html,/data-post-command="accept-proposals"/);
 assert.match(html,/data-post-command="discard-proposals"/);
 assert.match(html,/Rechnung &lt;b&gt;zahlen&lt;\/b&gt;/);
 assert.match(html,/<strong>Vorschlag offen<\/strong>/,'Vorgangsstatus statt „Kein Handlungsbedarf“');
 assert.ok(html.indexOf('Was ist zu tun?')<html.indexOf('Betrifft dieses Dokument das Haus nicht?'));
 const batch=vm.runInContext("postBatch={ids:[12,13],index:0,human:false};postDetail("+doc+")",ctx);
 assert.match(batch,/Nichts zu tun &amp; weiter|Nichts zu tun & weiter/);
 assert.doesNotMatch(batch,/Prüfung bestätigen und weiter/,'die Stapelleiste bietet keinen wirkungslosen Bestätigen-Knopf');
 assert.match(batch,/Überspringen/);
 vm.runInContext('postBatch=null',ctx);
 const none=vm.runInContext("postDetail({id:13,title:'Alt',review:'passed',history:[],tasks:[],archive:'present',analysis:{type:'invoice',proposals:[]}})",ctx);
 assert.doesNotMatch(none,/Was ist zu tun\?/);
 assert.equal(vm.runInContext("postProposalNames([{kind:'pay'},{kind:'monitor'},{kind:'pay'}])",ctx),'Zahlung, Wiedervorlage');
});

test('Nicht-relevant-Karte erklärt Papierkorb, Zurückholen und KI-Begründung',()=>{
 const ctx=pageRender();
 ctx.document.addEventListener=()=>{};
 vm.runInContext(fs.readFileSync(path.join(__dirname,'..','public','post-ui.js'),'utf8'),ctx);
 const card=doc=>vm.runInContext('postRelevanceCard('+JSON.stringify(doc)+')',ctx);
 assert.match(card({trash_enabled:true}),/Papierkorb und lässt sich von dort zurückholen/);
 assert.match(card({trash_enabled:false}),/In Paperless wird nichts gelöscht/);
 const trashed=card({trash_enabled:true,relevance:{reason:'Nur ein Grundriss'},irrelevant:{label:'Kein wichtiger Inhalt (KI)',actor:'KI-Bewertung',at:'2026-12-18T10:00:00Z',trash:'trashed',trash_at:'2026-12-18T10:05:00Z'}});
 assert.match(trashed,/Von der KI als unwichtig eingestuft: Nur ein Grundriss/);
 assert.match(trashed,/im Paperless-Papierkorb/);
 assert.match(trashed,/Doch relevant, zurückholen/);
 assert.match(card({trash_enabled:true,irrelevant:{label:'x',actor:'Eric',at:'2026-12-18T10:00:00Z',trash:'kept',trash_note:'Zahlung bestätigt, bleibt im Archiv.'}}),/Es bleibt in Paperless: Zahlung bestätigt/);
 assert.match(vm.runInContext('postPreview({id:4,trashed:true})',ctx),/liegt im Paperless-Papierkorb/);
});

test('Update-Zeichen in der Leiste: nur für Admins bei verfügbarem oder laufendem Update',()=>{
 const html=fs.readFileSync(path.join(__dirname,'..','public','index.html'),'utf8');
 assert.match(html,/id="updateBadge"[^>]*data-settings-area="house"[^>]*data-focus-update[^>]*hidden/);
 const ctx=pageRender();
 vm.runInContext(`
  var badge={hidden:true,title:'',attrs:{},classes:new Set(),span:{textContent:''},
   setAttribute(k,v){this.attrs[k]=v},querySelector(){return this.span},
   classList:{toggle:(c,on)=>on?badge.classes.add(c):badge.classes.delete(c)}};`,ctx);
 ctx.document.getElementById=id=>id==='updateBadge'?vm.runInContext('badge',ctx):null;
 const run=code=>JSON.parse(vm.runInContext(code+';JSON.stringify({hidden:badge.hidden,label:badge.attrs["aria-label"],text:badge.span.textContent,busy:badge.classes.has("busy")})',ctx));
 assert.deepEqual(run("account={role:'admin'};setUpdateBadge({configured:true,available:true})"),{hidden:false,label:'Update verfügbar',text:'Update',busy:false});
 assert.equal(run("setUpdateBadge({configured:true,available:false})").hidden,true);
 assert.deepEqual(run("setUpdateBadge({configured:true,operation:{phase:'restarting'}})"),{hidden:false,label:'Update wird installiert',text:'Läuft …',busy:true});
 assert.equal(run("setUpdateBadge({configured:true,operation:{phase:'done'}})").hidden,true);
 assert.equal(run("account={role:'user'};setUpdateBadge({configured:true,available:true})").hidden,true);
});

test('Seitenanimation läuft nur beim Seitenwechsel, Beträge enden auf dem genauen Wert',()=>{
 const ctx=pageRender();
 const run=code=>vm.runInContext(code,ctx);
 run(`var log=[];root.classList={add:()=>log.push('an'),remove:()=>{}};var setTimeout=()=>1,clearTimeout=()=>{};`);
 assert.deepEqual([run('playEnter()'),run('playEnter()')],[true,false]);
 run("view='invoices'");assert.equal(run('playEnter()'),true);
 assert.equal(run('log.length'),2);
 run(`var frames=[];var requestAnimationFrame=f=>frames.push(f);var node={children:[],textContent:'-1.234,56 €'};countUp(node);`);
 assert.equal(run('node.textContent'),'-1.234,56 €','ohne laufende Animation bleibt der Wert stehen');
 run('frames.shift()(0)');assert.equal(run('node.textContent'),'-0,00 €');
 run('frames.shift()(300)');assert.match(run('node.textContent'),/^-1\.\d{3},\d\d €$/);
 run('frames.shift()(700)');assert.equal(run('node.textContent'),'-1.234,56 €');
 assert.equal(run('frames.length'),0);
 run(`var late;setTimeout=f=>{late=f;return 1;};countUp(node);`);
 run('frames.shift()(0)');run('late()');run('frames.shift()(50)');
 assert.equal(run('node.textContent'),'-1.234,56 €','ohne weitere Bilder steht nach der Frist der richtige Betrag');
 const css=fs.readFileSync(path.join(__dirname,'..','public','motion.css'),'utf8');
 assert.match(css,/prefers-reduced-motion:no-preference/);
});
