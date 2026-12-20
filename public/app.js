'use strict';
const $=id=>document.getElementById(id);
const E=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&quot;'}[c]));
const currency=c=>new Intl.NumberFormat('de-DE',{style:'currency',currency:'EUR'}).format((c||0)/100);
const number=n=>new Intl.NumberFormat('de-DE',{maximumFractionDigits:3}).format(n||0);
const dateDE=s=>s?new Date(`${s}T12:00:00`).toLocaleDateString('de-DE'):'–';
const moneyInput=n=>((n||0)/100).toFixed(2);
const kindKey=kind=>Object.hasOwn(kinds,kind)?kind:'sonstiges';
// Every cost type has one fixed colour (styles.css --kind-*) used in bars, labels and meters.
function kindBadge(kind){return '<span class="pill kind-'+kindKey(kind)+'">'+E(kinds[kind]||kind)+'</span>';}
function kindColor(kind){return 'var(--kind-'+kindKey(kind)+')';}
const kinds={strom:'Strom',gas:'Gas',wasser:'Wasser',abwasser:'Abwasser',heizung:'Heizung',warmwasser:'Warmwasser',muell:'Müll',versicherung:'Versicherung',grundsteuer:'Grundsteuer',internet:'Internet & Telefon',lebensmittel:'Lebensmittel',sonstiges:'Sonstige Kosten'};
const methods={meter:'Nach Unterzählern',area:'Wohnfläche',persons:'Personen',equal:'Gleichmäßig',custom:'Individuelle Gewichte'};
const labels={dashboard:'Übersicht',households:'Haushalte',meters:'Zähler & Stände',tariffs:'Tarife',invoices:'Rechnungen',payments:'Abschläge',report:'Jahresabrechnung',forecast:'Kostenprognose',backup:'Datensicherung',users:'Benutzerverwaltung',settings:'Hauseinstellungen',profile:'Mein Konto',post:'Dokumente & Aufgaben'};
const KindsOptions=Object.entries(kinds).map(([value,label])=>({value,label}));
labels.ki='KI-Warteschlange';
labels.documentCleanup='Dokumente aufräumen';
labels.myTasks='Meine Aufgaben';
let db={households:[],meters:[],readings:[],tariffs:[],invoices:[],payments:[],standing_orders:[],provider_installments:[],household_changes:[]},report=null;
let account=null, houseTitle='Villa Kunterbunt', users=[], authEnabled=false, updateBadgeStarted=false, focusWebUpdate=false;
let view='dashboard', year=new Date().getFullYear(), modalType='', editingID=null, forecastResult=null, timer;
const root=$('content');
function notify(message,error=false){const toast=$('toast');toast.textContent=message;toast.style.background=error?'#a34242':'#14343e';toast.classList.add('show');clearTimeout(timer);timer=setTimeout(()=>toast.classList.remove('show'),5000);}
async function api(url,options={}) { const r=await fetch(url,{...options,headers:{'Content-Type':'application/json',...(options.headers||{})}}); if(!r.ok){let msg;try{msg=(await r.json()).error;}catch{msg=r.statusText;}throw new Error(msg||'Unbekannter Serverfehler.');}return r.json();}
function isAdmin(){return account?.role==='admin';}
function updateHouseShell(){
  $('headerHouseTitle').textContent=houseTitle;
  $('brandHouseTitle').textContent=houseTitle;
  $('accountName').textContent=account?.display_name||'';
  $('navUsers').hidden=!isAdmin();
  $('navSettings').hidden=!isAdmin();
  $('navDocumentCleanup').hidden=!isAdmin();
  $('navPost').hidden=!isAdmin();
  $('navMyTasks').hidden=account?.role!=='user';
  refreshPostBadge();
  $('navKi').hidden=!isAdmin();
  $('shortPost').hidden=$('navPost').hidden;
  $('shortTasks').hidden=$('navMyTasks').hidden;
  menu.filter();
  document.title=houseTitle+' · Hauskosten-Manager';
}
async function loadUsers(){const response=await api('/api/users');users=response.users;}
async function refresh(){try{const [data,result,session]=await Promise.all([api('/api/state'),api(`/api/report?year=${year}`),api('/api/auth/me')]);db=data;report=result;account=session.user;authEnabled=Boolean(session.auth_enabled);houseTitle=session.house_title||'Villa Kunterbunt';if(!updateBadgeStarted&&isAdmin()&&authEnabled){updateBadgeStarted=true;checkUpdateBadge();}if(view==='users'&&isAdmin())await loadUsers();updateHouseShell();render();}catch(err){notify(err.message,true);root.innerHTML=`<div class="notice error">${E(err.message)}</div>`;}}
function go(name){
  if(!account||!Object.hasOwn(labels,name))return;
  if(['users','settings','post','ki','documentCleanup'].includes(name)&&!isAdmin()){
    notify('Nur Administratoren.',true);return;
  }
  if(name==='myTasks'&&account.role!=='user')return;
  const area=name==='settings' && menu.destination;
  const keepForm=view==='settings'&&name==='settings'&&root.querySelector('.settings-menu');
  view=name;
  menu.select(name);
  $('crumbLabel').textContent=labels[name];
  if(name==='users')loadUsers().then(()=>{if(view==='users')render();}).catch(e=>notify(e.message,true));
  else if(!keepForm)render();
  if(area)root.querySelector('[data-area="'+area+'"]')?.click();
  window.scrollTo({top:0,behavior:'instant'});
}
function page(title,subtitle,actions=''){return `<div class="page-head"><div><div class="eyebrow">${E(houseTitle)} · ${year}</div><h1>${title}</h1><p>${subtitle}</p></div><div class="head-actions">${actions}</div></div>`;}
function addButton(type,label='Neuer Eintrag'){return `<button class="btn primary" data-add="${type}">＋ ${E(label)}</button>`;}
function empty(icon,title,detail,button=''){return `<div class="empty"><div class="empty-icon">${icon}</div><h3>${title}</h3><p>${detail}</p>${button}</div>`;}
// Every cell carries its column title, so narrow screens can show each row as a card
// with labelled values instead of a table that hides amounts and actions off screen.
function labelCells(row,head){
  let index=0;
  return row.replace(/<td\b([^>]*)>/g,(cell,attributes)=>{
    const title=head[index++];
    return title&&!/data-title=/.test(attributes)?'<td'+attributes+' data-title="'+E(title)+'">':cell;
  });
}
function table(head,rows,none){return rows.length?`<div class="table-wrap"><table class="data-table stacked"><thead><tr>${head.map(h=>`<th>${E(h)}</th>`).join('')}</tr></thead><tbody>${rows.map(row=>labelCells(row,head)).join('')}</tbody></table></div>`:(none||empty('◇','Noch keine Einträge','Mit „Neuer Eintrag“ beginnen.'));}
function tr(cells,headers){
  return '<tr>'+cells.map((c,i)=>'<td'+(headers?.[i]?' data-title="'+E(headers[i])+'"':'')+'>'+c+'</td>').join('')+'</tr>';
}
function badge(label,kind=''){return `<span class="pill ${kind}">${E(label)}</span>`;}
function editBtn(type,id){return `<button class="btn secondary small" data-edit="${type}" data-id="${id}">Bearbeiten</button>`;}
function delBtn(type,id){return `<button class="btn danger small" data-del="${type}" data-id="${id}" title="Diesen Eintrag löschen">Löschen</button>`;}
// Cost minus advance payments: positive means the house still owes, negative is a credit.
// Shown without a sign and with a matching title, because "-2.560 €" reads like debt.
function balanceView(cents){
  return cents===0?{label:'Saldo',value:currency(0),detail:'Ausgeglichen',tone:''}:
    cents>0?{label:'Nachzahlung',value:currency(cents),detail:'Noch auszugleichen',tone:'due'}:
    {label:'Guthaben',value:currency(-cents),detail:'Mehr gezahlt als verbraucht',tone:'credit'};
}
// Main figure: the balance with how much of the cost the advance payments cover.
function heroStat(){
  const m=report.totals,b=balanceView(m.balance_cents);
  const cover=m.cost_cents>0?Math.min(100,Math.round(m.paid_cents/m.cost_cents*1000)/10):null;
  return '<button class="card stat stat-main" data-nav="report"><span class="stat-label">'+E(b.label)+' '+year+' <span class="hero-pill">'+E(b.detail)+'</span></span>'+
    '<span class="stat-value">'+b.value+'</span>'+
    (cover===null?'':'<span class="hero-meter"><span class="track"><i style="width:'+cover+'%"></i></span>'+
      '<span class="legend"><span><b>'+number(cover)+' %</b> der Kosten durch Abschläge gedeckt</span><span>Jahresabrechnung →</span></span></span>')+
    '<span class="hero-kpis"><span>Kosten<b>'+currency(m.cost_cents)+'</b></span><span>Abschläge<b>'+currency(m.paid_cents)+'</b></span>'+
    '<span>Ø pro Monat<b>'+currency(Math.round(m.cost_cents/12))+'</b></span></span></button>';
}
function topStats(){
  const m=report.totals;
  const stats=[
    ['Abgerechnete Kosten',currency(m.cost_cents),'invoices','Rechnungen im Jahr '+year],
    ['Erhaltene Abschläge',currency(m.paid_cents),'payments','Gebuchte Zahlungen'],
    ['Haushalte',String(db.households.filter(h=>h.active).length),'households','Aktive Wohneinheiten']
  ];
  return '<div class="stat-grid tiles">'+stats.map(([label,value,dest,detail])=>
    '<button class="card stat" data-nav="'+dest+'"><span class="stat-label">'+label+'</span>'+
    '<span class="stat-value">'+value+'</span><span class="stat-meta">'+detail+
    '<svg class="symbol" aria-hidden="true"><use href="#i-'+dest+'"/></svg></span></button>').join('')+'</div>';
}
// Inbox summary for administrators; filled by loadSystemStatus() from the same status request.
function inboxCard(){
  return '<section class="card inbox-card" id="homInbox"><div class="card-head"><div><h2>Posteingang</h2><p>Was eine Entscheidung braucht</p></div>'+
    '<button class="btn secondary small" data-nav="post">Öffnen →</button></div><div role="status" class="muted tiny">Wird geladen …</div></section>';
}
function inboxRows(card,{docs,mail},actionable){
  const c=docs.counts||{};
  const rows=[
    ['Zu bearbeiten',actionable,'Vorschläge, Zahlungen und Aufgaben','i-eye','warn','data-post-filter="actionable"'],
    ['Manuell prüfen',c.manual||0,'Die KI war sich unsicher','i-alert','warn','data-post-filter="review"'],
    ['Fehlgeschlagen',c.failed||0,'Technisch nicht geprüft','i-alert','bad','data-post-filter="technical"'],
    ['Wartet auf die KI',c.queued||0,docs.running?'Abgleich läuft':'In der Warteschlange','i-clock','info','data-nav="ki"']
  ];
  if(mail.ready&&mail.mode!=='off'&&mail.remaining!=null)
    rows.push(['Gmail',mail.remaining,'Mails noch nicht geprüft','i-mail','neutral','data-settings-area="mail"']);
  card.querySelector('[role=status]').outerHTML='<ul class="inbox-list">'+rows.map(([title,count,detail,icon,tone,action])=>
    '<li class="'+(count?'':'zero')+'"><button type="button" '+action+'><span class="ic '+(count?'tone-'+tone:'tone-neutral')+'"><svg class="symbol" aria-hidden="true"><use href="#'+icon+'"/></svg></span>'+
    '<span class="t"><b>'+E(title)+'</b><small>'+E(detail)+'</small></span><span class="n">'+number(count)+'</span></button></li>').join('')+'</ul>';
}
function dateDiffDays(a,b){
 return Math.round((Date.parse(a+'T00:00:00Z')-Date.parse(b+'T00:00:00Z'))/86400000);
}
function contractReminders(){
 const today=new Date(),day=[today.getFullYear(),String(today.getMonth()+1).padStart(2,'0'),String(today.getDate()).padStart(2,'0')].join('-');
 return (db.tariffs||[]).filter(t=>t.cancellation_deadline&&!t.cancellation_done)
 .map(t=>({...t,days_left:dateDiffDays(t.cancellation_deadline,day)}))
 .filter(t=>t.days_left<=Number(t.reminder_days??42))
 .sort((a,b)=>a.days_left-b.days_left);
}
function remindersCard(){
 const reminders=contractReminders();
 if(!reminders.length)return '';
 return '<section class="card contract-reminders"><div class="card-head"><div><h2>Vertragskündigungen</h2><p>Fällige Termine aus Euren Tarifen</p></div>'+badge(String(reminders.length)+' Hinweise','warn')+'</div>'+
 reminders.map(t=>'<div class="contract-reminder"><span class="contract-icon">'+(t.days_left<0?'!':'◷')+'</span><div><b>'+E(t.provider)+' – '+E(kinds[t.kind]||t.kind)+'</b><div class="tiny muted">Kündigungstermin: '+dateDE(t.cancellation_deadline)+(t.contract_end?' · Ende '+dateDE(t.contract_end):'')+'</div></div><strong class="'+(t.days_left<0?'overdue-text':'')+'">'+(t.days_left<0?Math.abs(t.days_left)+' Tage überfällig':t.days_left===0?'Heute fällig':'Noch '+t.days_left+' Tage')+'</strong></div>').join('')+
 '<p class="muted tiny" style="margin-top:12px">Nur Erinnerungen im HOM-Dashboard, keine automatische Kündigung oder E-Mail.</p><button class="btn secondary small" data-nav="tariffs">Tarife prüfen</button></section>';
}
function gasInfo(i){
 if(i.kind!=='gas')return '';
 if(i.gas)return '<div class="tiny muted">'+number(i.gas.total_volume_m3)+' m³ ≈ '+number(i.gas.total_energy_kwh)+' kWh</div>';
 return '<div class="tiny muted">Gasumrechnung nicht hinterlegt</div>';
}
let systemStatusTimer;
function outageNotice(outage,docs){
  const time=value=>new Date(value).toLocaleString('de-DE',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'});
  return '<b>Die KI ist ausgefallen.</b> '+E(outage.message)+
    '<div class="tiny">Keine Verbindung seit '+E(time(outage.since))+' Uhr'+(outage.last_success?', letzte Antwort '+E(time(outage.last_success))+' Uhr':'')+
    ' · Adresse '+E(outage.address)+(docs.counts?.queued?' · '+number(docs.counts.queued)+' Dokumente warten':'')+
    '. Es geht nichts verloren, HOM versucht es laufend erneut.</div>';
}
async function loadSystemStatus(panel){
  clearTimeout(systemStatusTimer);
  const output=panel.querySelector('[role=status]');
  const button=panel.querySelector('button');
  button.disabled=true;
  button.onclick=()=>loadSystemStatus(panel);
  try{
    const [status,actionable]=await Promise.all([api('/api/system-status'),api('/api/post/actionable-count').then(r=>r.count).catch(()=>0)]);
    const {paperless,garlic,docs,mail}=status;
    if(!panel.isConnected)return;
    const warning=$('aiOutage');
    if(warning){
      const html=garlic.outage?outageNotice(garlic.outage,docs):'';
      if(warning.dataset.html!==html){warning.innerHTML=html;warning.dataset.html=html;}
      warning.hidden=!html;
    }
    const inbox=$('homInbox');
    if(inbox?.querySelector('[role=status]'))inboxRows(inbox,status,actionable);
    const c=docs.counts;
    const mode=item=>item.running?'läuft':item.automatic?'Automatik an':'pausiert';
    const stamp=value=>value?' · zuletzt '+new Date(value).toLocaleString('de-DE'):'';
    const rows=[
      ['Paperless',!paperless.configured?'nicht eingerichtet':paperless.approved?'freigegeben':'Freigabe fehlt'],
      ['Garlic',!garlic.configured?'nicht eingerichtet':garlic.outage?'ausgefallen':(garlic.model||'KI')+' · '+(garlic.busy?'beschäftigt':'kein laufender Auftrag')+' · '+garlic.waiting+' wartend'],
      ['Dokumente',mode(docs)+(c?' · '+c.queued+' wartend · '+c.manual+' zu prüfen · '+c.failed+' fehlgeschlagen':'')+stamp(docs.last)],
      ['Gmail',!mail.ready||mail.mode==='off'?'nicht aktiv':mode(mail)+(mail.remaining!=null?' · '+mail.remaining+' ausstehend':'')+stamp(mail.last)]
    ];
    if(c?.retry_at&&docs.automatic)rows.push(['Erneuter Versuch','ab '+new Date(c.retry_at).toLocaleString('de-DE')]);
    // Traffic light per service: green = working, amber = needs attention, grey = off or not set up.
    const tone={
      Paperless:!paperless.configured?'off':paperless.approved?'ok':'warn',
      Garlic:!garlic.configured?'off':garlic.outage?'bad':'ok',
      Dokumente:docs.error||c?.failed?'warn':docs.running||docs.automatic?'ok':'off',
      Gmail:mail.error?'warn':!mail.ready||mail.mode==='off'?'off':'ok'
    };
    output.innerHTML='<ul class="status-items">'+rows.map(([name,value])=>'<li><i class="status-dot '+(tone[name]||'warn')+'" aria-hidden="true"></i><strong>'+E(name)+'</strong> <span>'+E(value)+'</span></li>').join('')+'</ul>'+
      [docs.error,garlic.outage&&/KI|Qwen/.test(mail.error||'')?null:mail.error].filter(Boolean).map(err=>'<div class="notice error">'+E(err)+'</div>').join('');
  }catch(err){output.textContent=err.message;}
  finally{
    button.disabled=false;
    // Ein Ausfall soll auch auf einer offen stehenden Startseite erscheinen und wieder verschwinden.
    clearTimeout(systemStatusTimer);
    if(panel.isConnected)systemStatusTimer=setTimeout(()=>{if(panel.isConnected)loadSystemStatus(panel);},60000);
  }
}
function dashboard(){
  const costs=Object.entries(report.kinds).sort((a,b)=>b[1]-a[1]);
  const max=Math.max(...costs.map(x=>x[1]),1);
  const overdue=report.warnings.length;
  const noHouse=db.households.length===0;
  return page('Alles im Blick','Verbräuche, Kosten und die Verteilung auf Eure Haushalte.','<button class="btn secondary" data-nav="report"><svg class="symbol" aria-hidden="true"><use href="#i-report"/></svg>Jahresabrechnung '+year+'</button>')+
  (isAdmin()?'<div class="notice error" id="aiOutage" role="alert" hidden></div>':'')+
  (noHouse?`<div class="notice info"><b>Willkommen!</b> Legt zunächst Eure Haushalte an oder ladet fiktive Beispieldaten, um die Anwendung zu erkunden. <button class="btn secondary small" data-demo>Beispieldaten laden</button></div>`:'')+
  (overdue?`<div class="notice error">⚠ <b>Abrechnung unvollständig:</b> ${E(report.warnings[0])} <button class="btn secondary small" data-nav="report">Details ansehen</button></div>`:'')+
  '<div class="dash-top'+(isAdmin()?'':' solo')+'">'+heroStat()+(isAdmin()?inboxCard():'')+'</div>'+
  (isAdmin()?'<section class="status-strip" id="homSystem" aria-label="Systemstatus"><div role="status">Status wird geladen …</div><button class="btn secondary small" type="button">Aktualisieren</button></section>':'')+
  topStats()+'<div data-slot="month"></div><div data-slot="today"></div>'+remindersCard()+
  `<div class="dashboard-grid"><section class="card">
  <div class="card-head"><div><h2>Kosten nach Kategorie</h2><p>Rechnungen mit Periodenende in ${year}</p></div></div>
  ${costs.length?`<div class="category-costs">${costs.map(([kind,c])=>
    `<div><div class="split-line"><span><i class="kind-dot" style="background:${kindColor(kind)}"></i>${E(kinds[kind]||kind)}</span><b>${currency(c)}</b></div>
      <div class="meter-track"><span style="width:${Math.max(0,Math.round(c/max*100))}%;background:${kindColor(kind)}"></span></div></div>`).join('')}</div>`:
    empty('▤','Noch keine Kosten','Erfasst Rechnungen, um die Auswertung zu starten.')}</section>
  <div class="stack"><div data-slot="activity"></div><section class="card"><div class="card-head"><div><h2>Kosten je Haushalt</h2><p>Abrechnungsjahr ${year}</p></div><button class="btn secondary small" data-nav="report">Jahresabrechnung →</button></div>${report.households.length?`<div class="meter-stack">${report.households.map(h=>`<div><div class="split-line"><span class="name">${E(h.name)}</span><span class="value">${currency(h.cost_cents)}</span></div><div class="meter-track" style="margin-top:10px"><span style="width:${report.totals.cost_cents?Math.max(1,Math.round(h.cost_cents/report.totals.cost_cents*100)):0}%"></span></div></div>`).join('')}</div><div class="mini-stat"><span class="muted">Gesamtkosten</span><b>${currency(report.totals.cost_cents)}</b></div>`:empty('⌂','Keine Haushalte','Legt zunächst Wohneinheiten an.')}</section>
  ${noHouse||!db.meters.length||!db.invoices.length?`<section class="card"><div class="card-head"><h2>In drei Schritten starten</h2></div><div class="legend-list"><div>① <b>Haushalte</b> mit Fläche und Personen anlegen</div><div>② <b>Zähler</b> und Ablesewerte erfassen</div><div>③ <b>Rechnungen</b> samt Umlageschlüssel hinterlegen</div></div><p class="report-footnote">Danach erzeugt die Jahresabrechnung automatisch Kostenanteile, Nachzahlungen und Guthaben.</p></section>`:''}</div></div>
  <section class="card dashboard-wide"><div class="card-head"><div><h2>Aktuelle Rechnungen</h2><p>Die letzten erfassten Belege</p></div><button class="btn secondary small" data-nav="invoices">Alle anzeigen</button></div>${table(['Lieferant','Kategorie','Zeitraum','Betrag'],db.invoices.slice(0,5).map(i=>tr([`<b>${E(i.provider)}</b>`,kindBadge(i.kind),`${dateDE(i.period_start)} – ${dateDE(i.period_end)}`,`<b>${currency(i.amount_cents)}</b>`])),empty('▤','Keine Rechnungen','Erfasst Eure erste Rechnung.'))}</section>`;
}
function households(){
 const changes=(db.household_changes||[]).slice().sort((a,b)=>a.household_id-b.household_id||b.valid_from.localeCompare(a.valid_from));
 const history=changes.map(c=>{const h=db.households.find(x=>x.id===c.household_id);const base=c.valid_from<='1900-01-01';
   return tr([`<strong>${E(h?.name||'?')}</strong>`,base?'<span class="muted">Ausgangswerte</span>':dateDE(c.valid_from),`${number(c.area_m2)} m²`,number(c.occupants),E(c.note||''),
   base?'':`<div class="table-actions">${delBtn('household_changes',c.id)}</div>`]);});
 return page('Haushalte','Wohneinheiten, Wohnfläche und Personenzahl verwalten.',addButton('household','Haushalt anlegen'))+
 `<section class="card">${table(['Haushalt','Wohnfläche','Personen','Status','Aktion'],db.households.map(h=>tr([`<strong>${E(h.name)}</strong>`,`${number(h.area_m2)} m²`,number(h.occupants),badge(h.active?'Aktiv':'Inaktiv',h.active?'':'neutral'),`<div class="table-actions"><button class="btn secondary small" data-add="household_change" data-household="${h.id}">Wechsel erfassen</button>${editBtn('household',h.id)}${delBtn('households',h.id)}</div>`])),empty('⌂','Noch keine Haushalte','Für die Kostenverteilung zunächst Haushalte anlegen.',addButton('household','Haushalt anlegen')))}</section>`+
 `<section class="card" style="margin-top:20px" id="householdHistory"><div class="card-head"><div><h2>Ein- und Auszüge, Flächenänderungen</h2><p>Werte gelten ab dem Datum bis zur nächsten Änderung</p></div></div>${history.length?table(['Haushalt','Gültig ab','Wohnfläche','Personen','Bemerkung','Aktion'],history):empty('⇄','Noch keine Änderungen','Zieht jemand ein oder aus oder ändert sich die Fläche, hier über „Wechsel erfassen“ eintragen.')}</section>`+
 `<div class="notice info" style="margin-top:18px">Umlagen nach Personen oder Wohnfläche werden tagesgenau anteilig gerechnet: Zieht im Juli jemand ein, zählt die Person für die Jahresrechnung nur für die Monate ab Einzug. Die Tabelle oben zeigt die heute gültigen Werte.</div>`;}
function meters(){
  const rows=db.meters.map(m=>{const hs=db.households.find(h=>h.id===m.household_id);const entries=db.readings.filter(r=>r.meter_id===m.id).sort((a,b)=>b.date.localeCompare(a.date));return tr([`<strong>${E(m.name)}</strong><div class="tiny muted">${E(m.code)}</div>`,kindBadge(m.kind),m.role==='main'?badge('Hauptzähler','neutral'):E(hs?.name||'–'),entries.length?`${number(entries[0].value_milli/1000)} ${E(m.unit)}<div class="tiny muted">${dateDE(entries[0].date)}</div>`:'–',`<div class="table-actions"><button class="btn secondary small" data-add="reading" data-meter="${m.id}">Ablesen</button>${editBtn('meter',m.id)}${delBtn('meters',m.id)}</div>`]);});
  const rd=db.readings.slice().sort((a,b)=>b.date.localeCompare(a.date)).slice(0,12).map(r=>{const m=db.meters.find(m=>m.id===r.meter_id);return tr([dateDE(r.date),E(m?.name||'?'),`${number(r.value_milli/1000)} ${E(m?.unit||'')}`+(r.old_final_milli!=null?`<div class="tiny muted">Zählerwechsel · alter Zähler endete bei ${number(r.old_final_milli/1000)}</div>`:''),`<div class="table-actions">${editBtn('reading',r.id)}${delBtn('readings',r.id)}</div>`]);});
  return page('Zähler & Verbräuche','Haupt- und Unterzähler anlegen und Ablesungen dokumentieren.',addButton('meter','Zähler anlegen')+addButton('reading','Stand eintragen'))+`<section class="card"><div class="card-head"><div><h2>Zählerübersicht</h2><p>Zähler mit den letzten gespeicherten Ständen</p></div></div>${table(['Zähler','Art','Zuordnung','Letzter Stand','Aktion'],rows)}</section><section class="card" style="margin-top:20px"><div class="card-head"><h2>Letzte Ablesungen</h2></div>${table(['Datum','Zähler','Stand','Aktion'],rd)}</section><div class="notice info" style="margin-top:20px">Für eine verbrauchsbasierte Abrechnung sind Ablesungen am Anfang und Ende des Rechnungszeitraums nötig. Zwischenwerte können interpoliert werden; nach außen wird nie extrapoliert. Wird ein Zähler getauscht oder beginnt er wieder bei 0, die Ablesung am Wechseltag mit „Zählerwechsel oder Überlauf“ eintragen.</div>`;
}
function tariffs(){
 return page('Tarife & Verträge','Auch Internet-/Telefonverträge, monatliche Anbieterrechnungen und Kündigungstermine verwalten.',
    addButton('tariff','Tarif oder Vertrag erfassen'))+
 '<section class="card">'+table(['Versorger','Kostenart','Gültigkeit / Laufzeit','Preis / Grundgebühr','Gasfaktoren','Kündigung','Aktion'],
 (db.tariffs||[]).map(t=>tr([
   '<b>'+E(t.provider)+'</b>',kindBadge(t.kind),
   'Ab '+dateDE(t.valid_from)+'<div class="tiny muted">Abrechnung: '+({monthly:'monatlich',annual:'jährlich',other:'abweichend'}[t.billing_frequency]||'jährlich')+'</div>'+(t.contract_start?'<div class="tiny muted">Start '+dateDE(t.contract_start)+'</div>':'')+
   (t.contract_end?'<div class="tiny muted">Ende '+dateDE(t.contract_end)+'</div>':''),
   t.kind==='internet'?'<strong>'+number(t.base_month_eur)+' € / Monat</strong><div class="tiny muted">Vertragspauschale'+
      (t.recurring_cost_mode==='fixed_monthly'?' · automatisch umgelegt':' · nur nach Rechnung')+'</div>':
   number(t.unit_price_eur)+' € / Einheit<div class="tiny muted">'+number(t.base_month_eur)+' € Grundpreis/Monat'+
   (t.recurring_cost_mode==='fixed_monthly'?' · monatlich als Kosten':'')+'</div>',
   t.kind==='gas'?(t.gas_calorific_kwh_m3?number(t.gas_calorific_kwh_m3)+' kWh/m³ × '+number(t.gas_condition_factor):'Nicht hinterlegt'):'–',
   t.cancellation_deadline?(dateDE(t.cancellation_deadline)+(t.cancellation_done?' ✓ Erledigt':'')+'<div class="tiny muted">Erinnerung '+Number(t.reminder_days??42)+' Tage vorher</div>'):'–',
   '<div class="table-actions">'+paperlessPreviewLink(t.paperless_document_id)+editBtn('tariff',t.id)+delBtn('tariffs',t.id)+'</div>'
 ])))+'</section>'+
 '<div class="notice info" style="margin-top:18px">Gas: m³ am Zähler ablesen; Brennwert und Zustandszahl hier eintragen. Bei der Gasrechnung wird der Tarif gewählt, die Faktoren bleiben in der Rechnung historisch gespeichert. Die Gesamtkosten ergeben sich weiterhin aus dem tatsächlichen Rechnungsbetrag.</div>'+
 '<section class="card" style="margin-top:18px"><div class="card-head"><h2>Vertragsvergleich</h2></div><p class="muted">CHECK24 bietet einen externen Strom- und Gasvergleich. Eine automatische Tarifpreis-API ist derzeit nicht angebunden.</p><a href="https://www.check24.de/strom-gas/" target="_blank" rel="noopener noreferrer" class="btn secondary">Strom und Gas bei CHECK24 vergleichen ↗</a></section>';
}
function invoices(){return page('Rechnungen & Belege','Lieferantenrechnungen mit Abrechnungszeitraum, Umlage und optionaler PDF-Anlage.',addButton('invoice','Rechnung erfassen'))+`<section class="card">${table(['Rechnungssteller','Kategorie','Zeitraum','Umlage','Betrag','Beleg','Aktion'],db.invoices.map(i=>tr([`<b>${E(i.provider)}</b><div class="tiny muted">${E(i.invoice_number)}</div>`,kindBadge(i.kind),`${dateDE(i.period_start)}<br>${dateDE(i.period_end)}`,E(i.household_id?'Direkt':methods[i.distribution]||i.distribution),`<strong>${currency(i.amount_cents)}</strong>${i.kind==='gas'&&i.gas_calorific_kwh_m3?'<div class="tiny muted">Brennwert '+number(i.gas_calorific_kwh_m3)+' × '+number(i.gas_condition_factor)+'</div>':''}`,(i.attachment_file?`<a href="/api/attachment?id=${i.id}" class="inline-link">PDF ↧</a>`:'')+(i.paperless_document_id?paperlessPreviewLink(i.paperless_document_id):'')||'–',`<div class="table-actions">${editBtn('invoice',i.id)}${delBtn('invoices',i.id)}</div>`])),empty('▤','Noch keine Rechnungen','Für die Abrechnung zunächst Rechnungen erfassen.',addButton('invoice','Rechnung erfassen')))}</section><div class="notice info" style="margin-top:18px">Eine Rechnung zählt zu dem Jahr, in dem ihr Abrechnungszeitraum endet. Für eine rechtlich verbindliche Heizkostenabrechnung muss die Heizkostenverordnung gesondert geprüft werden.</div>`;}
function providerInstallmentsSection(){
 const schedules=(db.provider_installments||[]).slice().sort((a,b)=>b.valid_from.localeCompare(a.valid_from));
 const rows=schedules.map(p=>{
   const tariff=(db.tariffs||[]).find(t=>t.id===p.tariff_id);
   return tr(['<strong>'+E(tariff?.provider||'Vertrag #'+p.tariff_id)+'</strong>'+
       '<div class="tiny muted">'+E(kinds[tariff?.kind]||tariff?.kind||'')+'</div>',
     currency(p.amount_cents),p.day_of_month+'. des Monats',
     dateDE(p.valid_from)+(p.valid_until?' bis '+dateDE(p.valid_until):' · laufend'),
     E(p.note||''),delBtn('provider_installments',p.id)]);
 });
 const scheduled=report.provider_installment_entries||[];
 const nextRows=scheduled.filter(x=>x.date.slice(0,4)===String(year)).slice(-18).reverse()
   .map(x=>tr([dateDE(x.date),E(x.provider),E(kinds[x.kind]||x.kind),currency(x.amount_cents)]));
 return '<section class="card" style="margin-bottom:18px"><div class="card-head"><h2>Abschläge an Anbieter</h2>'+
   addButton('provider_installment','Anbieter-Abschlag / Erhöhung')+'</div>'+
   '<p class="muted">Beispielsweise Internetvertrag oder monatlicher Strom-Abschlag. Jeder Zahlungsplan ist einem Tarifvertrag zugeordnet.</p>'+
   table(['Vertrag','Monatsbetrag','Abbuchung','Gültigkeit','Bemerkung','Aktion'],rows,
     empty('◎','Noch kein Anbieter-Abschlag','Erfasst zunächst einen Vertrag und anschließend den monatlichen Betrag.'))+
   '<p class="muted tiny" style="margin-top:12px">Bei einer Erhöhung neuen Monatsbetrag mit späterem Startmonat eintragen; bisherige Zeiträume bleiben erhalten. Dies sind geplante Abbuchungen, keine bestätigten Bankzahlungen.</p></section>'+
   '<section class="card" style="margin-bottom:18px"><h2>Zahlungsplan an Anbieter '+year+'</h2>'+
   '<p class="muted">Geplante Jahreszahlungen: <strong>'+currency(report.provider_installment_totals?.planned_cents||0)+
   '</strong>. Sie werden nicht zusätzlich als Hauskosten oder als Abschläge der Haushalte gebucht.</p>'+
   table(['Termin','Anbieter','Kostenart','Betrag'],nextRows,
   empty('◎','Noch keine geplanten Anbieter-Zahlungen','Legt einen monatlichen Anbieter-Abschlag an.'))+
   '</section>';
}
function payments(){
 const schedules=(db.standing_orders||[]).slice().sort((a,b)=>b.valid_from.localeCompare(a.valid_from));
 const scheduleRows=schedules.map(o=>{
  const h=db.households.find(x=>x.id===o.household_id);
  return tr(['<strong>'+E(h?.name||'?')+'</strong>',currency(o.amount_cents),String(o.day_of_month)+'. des Monats',
    dateDE(o.valid_from)+(o.valid_until?' bis '+dateDE(o.valid_until):' · laufend'),
    E(o.note||''),delBtn('standing_orders',o.id)]);
 });
 const manual=db.payments.slice().sort((a,b)=>b.date.localeCompare(a.date));
 const expected=report.standing_order_entries||[];
 const autoRows=expected.slice(-18).reverse().map(x=>{
  const h=db.households.find(z=>z.id===x.household_id);
  return tr([dateDE(x.date),E(h?.name||'?'),'<span class="pill">Dauerauftrag (planmäßig)</span>',currency(x.amount_cents)]);
 });
 return page('Abschläge & Daueraufträge','Abschläge an Versorger getrennt von Zahlungen der Haushalte erfassen.',
    addButton('standing_order','Dauerauftrag / Erhöhung')+addButton('payment','Einzelzahlung buchen'))+
 providerInstallmentsSection()+'<section class="card"><div class="card-head"><h2>Monatliche Daueraufträge der Haushalte</h2></div>'+
 '<p class="muted tiny">Diese Zahlungen gehen von Haushalten an die Hauskostenkasse und bleiben unabhängig von den Anbieter-Abschlägen.</p>'+table(['Haushalt','Monatsbetrag','Abbuchung','Gültig ab / bis','Bemerkung','Aktion'],scheduleRows,
   empty('◎','Noch kein Dauerauftrag','Legt einen monatlichen Abschlag an.'))+
 '<p class="muted tiny" style="margin-top:16px">Bei einer Erhöhung einen neuen Dauerauftrag mit späterem Startmonat anlegen. Die vorherige Version endet automatisch am Vormonatsende. Ältere Monate bleiben unverändert.</p></section>'+
 '<div class="two-col" style="margin-top:18px"><section class="card"><h2>Planmäßige Daueraufträge '+year+'</h2>'+
 table(['Fällig','Haushalt','Typ','Betrag'],autoRows,empty('◎','Keine fälligen Monatsabschläge','Nur bis zum aktuellen Datum fällige Zahlungen werden berücksichtigt.'))+
 '<p class="muted tiny">Planmäßig verbucht, ohne Bankbestätigung. Bei einer manuellen Zahlung im selben Monat wird der Dauerauftrag nicht zusätzlich berücksichtigt.</p></section>'+
 '<section class="card"><h2>Einzelzahlungen</h2>'+
 table(['Datum','Haushalt','Bemerkung','Betrag','Aktion'],manual.map(p=>{const h=db.households.find(x=>x.id===p.household_id);return tr([
 dateDE(p.date),'<strong>'+E(h?.name||'?')+'</strong>',E(p.note||'Abschlag'),currency(p.amount_cents),
 '<div class="table-actions">'+editBtn('payment',p.id)+delBtn('payments',p.id)+'</div>']);}))+'</section></div>';
}
function reportPage(){
 const hRows=report.households.map(h=>tr([`<strong>${E(h.name)}</strong>`,`${number(h.area_m2)} m²`,number(h.occupants),currency(h.cost_cents),currency(h.paid_cents),badge(h.balance_cents?balanceView(h.balance_cents).label+' '+balanceView(h.balance_cents).value:'Ausgeglichen',h.balance_cents>0?'warn':h.balance_cents?'':'neutral') ,`<a class="inline-link" href="/api/report.pdf?year=${year}&household=${h.id}">PDF ↧</a>` ]));
 return page('Jahresabrechnung','Automatische, nachvollziehbare Kostenaufteilung je Haushalt.',`<a href="/api/report.pdf?year=${year}" class="btn primary">↓ PDF exportieren</a><a href="/api/report.xlsx?year=${year}" class="btn secondary">↓ Excel</a><a href="/api/report.csv?year=${year}" class="btn secondary">↓ CSV</a><button class="btn secondary" data-print>⎙ Drucken</button>`)+
  (report.warnings.length?`<div class="notice error"><b>Achtung – Abrechnung unvollständig.</b><ul>${report.warnings.map(w=>`<li>${E(w)}</li>`).join('')}</ul></div>`:'')+
  (report.assumptions?.length?`<div class="notice info">${report.assumptions.map(E).join(' ')}</div>`:'')+
  (report.provider_installment_entries?.length?`<div class="notice info">An Anbieter geplante Monatszahlungen ${year}: <b>${currency(report.provider_installment_totals?.planned_cents||0)}</b>. Diese sind nur eine Zahlungsplanung und nicht als zusätzliche Kosten oder Haushaltseingänge enthalten.</div>`:'')+
  `<section class="card report-print"><div class="report-header"><div class="eyebrow">${E(houseTitle)}</div><h2>Abrechnung ${year}</h2><span class="muted">Stand: ${new Date().toLocaleDateString('de-DE')}</span></div>
   <div class="report-total"><div><small class="muted">Abzurechnende Gesamtkosten</small><br><b>${currency(report.totals.cost_cents)}</b></div><div><small class="muted">Geleistete Vorauszahlungen</small><br><b>${currency(report.totals.paid_cents)}</b></div><div><small class="muted">${balanceView(report.totals.balance_cents).label}</small><br><b class="balance-${balanceView(report.totals.balance_cents).tone}">${balanceView(report.totals.balance_cents).value}</b></div></div>
   <h2>Verteilung nach Haushalt</h2>${table(['Haushalt','Fläche','Personen','Kosten','Vorauszahlung','Ergebnis','PDF'],hRows,empty('◎','Noch keine Daten','Erfasst erst Haushalte und Rechnungen.'))}
   <h2 style="margin-top:32px">Kostenarten</h2>${table(['Kostenart','Gesamtkosten'],Object.entries(report.kinds).map(([k,v])=>tr([E(kinds[k]||k),`<b>${currency(v)}</b>`])))}
   <h2 style="margin-top:32px">Verteilte Rechnungen und Vertragspauschalen</h2>${table(['Lieferant','Zeitraum','Kostenart','Betrag'],report.invoices.map(i=>tr([E(i.provider)+(i.source==='monthly_contract'?'<div class="tiny muted">Automatische Monatspauschale</div>':''),`${dateDE(i.period_start)} – ${dateDE(i.period_end)}`,kindBadge(i.kind)+(i.gas?'<div class="tiny muted">'+number(i.gas.total_volume_m3)+' m³ → '+number(i.gas.total_energy_kwh)+' kWh</div>':''),currency(i.amount_cents)])))}
   <p class="report-footnote">Ein positiver Saldo bedeutet Nachzahlung, ein negativer Saldo ein Guthaben. Die Verteilung basiert auf den hinterlegten Umlageschlüsseln und den Zählerdaten. Bei fehlerhaften oder fehlenden Werten wird die entsprechende Rechnung ausdrücklich nicht einberechnet. Jahreszuordnung nach Rechnungs-Periodenende. Dies ist eine private Rechenhilfe, keine geprüfte rechtsverbindliche Nebenkostenabrechnung.</p>
  </section>`;
}
function forecastPage(){return page('Kostenprognose','Was kostet das Haus in den nächsten Jahren? Szenarien statt erfundener Zukunftspreise.')+`<div class="forecast-grid"><section class="card"><div class="card-head"><div><h2>Szenarien-Vergleich</h2><p>Jahreskosten auf Basis des Abrechnungsjahres ${year}</p></div></div><div id="forecastChart">${empty('⌁','Prognose berechnen','Wählt rechts Eure Annahmen.')}</div></section><section class="card"><h2>Annahmen einstellen</h2><p class="muted tiny">Preise und Verbrauch lassen sich getrennt verändern.</p><div class="form-fields" style="display:grid;gap:18px;margin-top:20px"><div class="field"><label for="priceGrowth">Preissteigerung pro Jahr (%)</label><input id="priceGrowth" type="number" value="3" step="0.5" min="-50" max="100"></div><div class="field"><label for="consumptionGrowth">Verbrauchsänderung pro Jahr (%)</label><input id="consumptionGrowth" type="number" value="0" step="0.5" min="-50" max="100"></div><div class="field"><label for="forecastHorizon">Zeitraum</label><select id="forecastHorizon"><option value="1">1 Jahr</option><option value="3">3 Jahre</option><option value="5" selected>5 Jahre</option><option value="10">10 Jahre</option></select></div><button class="btn primary" data-run-forecast>Prognose berechnen</button></div><div class="notice info" style="margin-top:20px">Optimistisch = 2 Prozentpunkte weniger Preissteigerung; pessimistisch = 3 Prozentpunkte mehr. Diese Annahmen sind frei wählbar, keine Marktprognose.</div></section></div><section class="card" style="margin-top:20px"><h2>Voraussichtliche Kosten je Haushalt</h2><div id="forecastTable" style="margin-top:18px">${empty('⌁','Noch keine Berechnung','Prognose oben starten.')}</div></section>`;}
function backupPage(){return page('Datensicherung','Eure Daten gehören Euch – lokal sichern, wiederherstellen und exportieren.',`<a class="btn primary" href="/api/backup">↓ Hauskosten als JSON</a>`)+`<div class="two-col"><section class="card"><h2>Lokale Sicherung herunterladen</h2><p class="muted">Eine JSON-Datei mit Stammdaten, Rechnungen, Zahlungen, Zählerständen und PDF-Belegen als eingebettete Daten. Privat aufbewahren!</p><a class="btn primary" style="margin-top:10px" href="/api/backup">Backup erstellen</a></section><section class="card"><h2>Sicherung wiederherstellen</h2><p class="muted">Achtung: Vorhandene Einträge werden vollständig ersetzt. Zuerst ein eigenes Backup herunterladen.</p><div class="field" style="margin:18px 0"><label for="restoreFile">Hauskosten-Backup (.json)</label><input type="file" id="restoreFile" accept=".json,application/json"></div><button class="btn danger" data-restore>Backup einspielen</button></section></div><div class="notice info" style="margin-top:20px"><b>HOM-Vollsicherung</b> · JSON umfasst nur die Hauskosten und Belege bis insgesamt 96 MiB. Für größere Datenbestände und alle lokalen Regeln, Benutzer und Bearbeitungsstände im HOM-Container <code>node src/snapshot.js /sicherung/hom-kopie</code> mit einem neuen Ziel im eingebundenen Sicherungsordner ausführen. Wiederherstellung und Datenschutz siehe README.</div>`;}

function usersPage(){
  if(!isAdmin())return page('Kein Zugriff','Diese Funktion steht nur Administratoren zur Verfügung.');
  const rows=users.map(u=>tr([
    '<strong>'+E(u.display_name)+'</strong><div class="muted tiny">@'+E(u.username)+'</div>',
    u.role==='admin'?badge('Administrator'):badge('Mitglied'),
    u.active?badge('Aktiv','success'):badge('Deaktiviert','error'),
    '<button class="btn secondary small" data-user-edit="'+u.id+'">Bearbeiten</button>'
  ]));
  return page('Benutzerverwaltung','Eigene Zugänge für die Familie. Alle aktiven Mitglieder dürfen die Hauskosten vollständig bearbeiten.')+
  '<div class="two-col"><section class="card"><div class="card-head"><h2 id="userFormTitle">Benutzer anlegen</h2></div>'+
  '<form id="manageUserForm" method="post" class="admin-form">'+
  '<input type="hidden" name="managed_user_id" value="">'+
  '<div class="field"><label for="newUsername">Benutzername</label><input id="newUsername" name="username" autocomplete="off" minlength="3" maxlength="32" pattern="(?:[a-zA-Z0-9._]|-)+" required><div class="help">Mitglieder sehen Aufgaben zu Dokumenten mit ihrem Benutzernamen als Paperless-Tag. Groß- und Kleinschreibung spielen dabei keine Rolle.</div></div>'+
  '<div class="field"><label for="newDisplayName">Anzeigename</label><input id="newDisplayName" name="display_name" maxlength="80" required></div>'+
  '<div class="field"><label for="newUserRole">Berechtigung</label><select id="newUserRole" name="role"><option value="user">Mitglied (alle Hausdaten bearbeiten)</option><option value="admin">Administrator (zusätzlich Nutzer & Einstellungen)</option></select></div>'+
  '<div class="field"><label for="newUserActive">Status</label><select id="newUserActive" name="active"><option value="true">Aktiv</option><option value="false">Deaktiviert</option></select></div>'+
  '<div class="field"><label for="newUserPassword">Passwort</label><input id="newUserPassword" name="password" type="password" minlength="10" maxlength="128" autocomplete="new-password" required><div class="help">Mindestens 10 Zeichen. Beim Bearbeiten leer lassen, wenn das Passwort unverändert bleiben soll.</div></div>'+
  '<div class="admin-actions"><button class="btn primary" type="submit" id="saveUserButton">Benutzer anlegen</button> <button class="btn secondary" type="button" data-user-new>Zurücksetzen</button></div></form></section>'+
  '<section class="card"><div class="card-head"><h2>Benutzerkonten</h2>'+badge(String(users.length)+' Konten')+'</div>'+
  table(['Person','Rolle','Status','Aktion'],rows,empty('♙','Noch keine weiteren Benutzer','Erstellt links einen Zugang.'))+
  '<p class="muted tiny" style="margin-top:18px">Der letzte aktive Administrator kann nicht deaktiviert werden. Beim Passwortwechsel werden bestehende Sitzungen dieses Benutzers beendet.</p></section></div>';
}
function reviewAutomationPanel(){
  return '<section class="card setting-card"><h2>Automatische Prüfungen</h2>'+
    '<div id="reviewAutomation" aria-live="polite">Status wird geladen.</div></section>';
}
function updateReviewAutomation(container,status){
  if (!container.isConnected) return;
  const labels={documents:'Dokumentenprüfung',gmail:'Gmail-Prüfung'};
  container.innerHTML=Object.entries(labels).map(([kind,label])=>{
    const state=status[kind];
    const mode=kind==='gmail'&&state.mode!=='off'?' · '+(state.mode==='quarantine'?'Werbeablage':'Vorschau'):'';
    const hint=state.running?(state.automatic?'Läuft':'Aktueller Lauf wird beendet'):
      state.automatic?(state.ready?'Aktiv':'Wartet auf Einrichtung'):state.ready?'Pausiert':'Einrichtung erforderlich';
    return '<div class="review-automation-row"><div><strong>'+E(label)+'</strong><div class="muted tiny">'+
      E(hint+mode)+'</div></div><button type="button" class="btn '+(state.automatic?'secondary':'primary')+
      '" data-review-automation="'+kind+'" data-review-next="'+(!state.automatic)+'" aria-label="'+E(label+' '+(state.automatic?'pausieren':'aktivieren'))+
      '"'+(!state.ready&&!state.automatic?' disabled':'')+'>'+(state.automatic?'Pausieren':'Aktivieren')+'</button></div>';
  }).join('');
}
async function loadReviewAutomation(){
  const target=$('reviewAutomation');
  if (!target) return;
  try {updateReviewAutomation(target,await api('/api/review-automation'));}
  catch {if (target.isConnected) target.textContent='Prüfstatus konnte nicht geladen werden.';}
}
let webUpdateTimer,webUpdatePending=false,webUpdateRequest=0,updateBadgeTimer;

/** Zeichen in der oberen Leiste: neue HOM-Version verfügbar oder Update läuft (nur Administratoren). */
function setUpdateBadge(state){
  const badge=$('updateBadge');
  if(!badge?.classList)return;
  const phase=state?.operation?.phase;
  const running=['downloading','restarting','restoring'].includes(phase);
  badge.hidden=!(isAdmin()&&(state?.available||running));
  badge.classList.toggle('busy',running);
  const label=running?'Update wird installiert':'Update verfügbar';
  badge.title=label;badge.setAttribute('aria-label',label);
  badge.querySelector('span').textContent=running?'Läuft …':'Update';
}
async function checkUpdateBadge(){
  clearTimeout(updateBadgeTimer);
  if(!isAdmin()||!authEnabled){setUpdateBadge(null);return;}
  try{setUpdateBadge(await api('/api/web-update',{signal:AbortSignal.timeout(22000)}));}catch{}
  updateBadgeTimer=setTimeout(checkUpdateBadge,15*60000);
}

function webUpdatePanel(){
  return '<section class="card setting-card" id="webUpdate" hidden><h2>HOM aktualisieren</h2>'+
    '<p role="status" id="webUpdateStatus"></p>'+
    '<progress id="webUpdateProgress" max="100" aria-label="Update-Fortschritt" hidden></progress>'+
    '<button type="button" class="btn primary" data-web-update="offer" hidden>Update verfügbar</button>'+
    '<dialog id="webUpdateDialog"><div class="card"><h2>HOM aktualisieren</h2>'+
    '<p>HOM ist während des Neustarts kurz nicht erreichbar.</p>'+
    '<div class="web-update-actions"><button type="button" class="btn primary" data-web-update="install">Update installieren</button>'+
    '<button type="button" class="btn secondary" data-web-update="cancel">Abbrechen</button></div></div></dialog></section>';
}

function showWebUpdate(panel,state){
  const progress=panel.querySelector('progress');
  const offer=panel.querySelector('[data-web-update="offer"]');
  const previous=state.operation?.phase;
  const phase=previous==='done'&&(state.available||Date.now()-Date.parse(state.operation.updated)>120000)?null:previous;
  const running=['downloading','restarting','restoring'].includes(phase);
  panel.hidden=!state.configured&&!state.check_error;
  progress.hidden=!running&&phase!=='done';
  if (phase==='downloading') progress.removeAttribute('value');
  if (phase==='restarting'||phase==='restoring') progress.value=70;
  if (phase==='done') progress.value=100;
  const messages={downloading:'Wird geladen',restarting:'HOM startet neu',restoring:'Vorherige HOM-Version wird gestartet',
    done:'Update fertig'};
  const text=messages[phase]||state.operation?.error||state.check_error||
    (state.available?'Eine neue HOM-Version ist bereit.':'Auf dem neuesten Stand');
  panel.querySelector('[role="status"]').textContent=text+(phase==='done'&&state.check_error?' · '+state.check_error:'');
  if (phase==='error'&&state.operation.backup)
    panel.querySelector('[role="status"]').append(' Datensicherung: '+state.operation.backup+'.');
  offer.hidden=!state.available||running;
  setUpdateBadge(state);
  if(focusWebUpdate){focusWebUpdate=false;panel.scrollIntoView({block:'center'});(running||offer.hidden?panel:offer).focus?.();}
  offer.dataset.target=state.target||'';
  offer.disabled=webUpdatePending;
  return running;
}

async function loadWebUpdate(){
  clearTimeout(webUpdateTimer);
  const panel=$('webUpdate');
  if (!panel||!isAdmin()) return;
  const request=++webUpdateRequest;
  let delay=60000;
  try {
    const state=await api('/api/web-update',{signal:AbortSignal.timeout(22000)});
    if (!panel.isConnected||request!==webUpdateRequest) return;
    webUpdatePending=showWebUpdate(panel,state);
    if (webUpdatePending) delay=2000;
  } catch {
    if (!panel.isConnected||request!==webUpdateRequest) return;
    if (webUpdatePending) {
      showWebUpdate(panel,{configured:true,operation:{phase:'restarting'}});
      panel.querySelector('[role="status"]').textContent='HOM startet neu. Warte auf die Verbindung …';
      delay=2000;
    } else {
      showWebUpdate(panel,{configured:true,check_error:'Updateprüfung fehlgeschlagen. HOM versucht es erneut.'});
      delay=15000;
    }
  }
  if (panel.isConnected) webUpdateTimer=setTimeout(loadWebUpdate,delay);
}

async function installWebUpdate(target){
  if (webUpdatePending||!target) return;
  const panel=$('webUpdate');
  clearTimeout(webUpdateTimer);
  ++webUpdateRequest;
  panel.querySelector('dialog').close();
  webUpdatePending=true;
  showWebUpdate(panel,{configured:true,operation:{phase:'downloading'}});
  try {
    await api('/api/web-update',{method:'POST',body:JSON.stringify({target}),signal:AbortSignal.timeout(22000)});
  } catch (err) {
    // The request may have arrived just before the connection was interrupted.
    notify(err.message,true);
  }
  await loadWebUpdate();
}

function learningPanel({enabled,threshold,items}){
  const rows=items.map(item=>{
    const state=item.conflict?'Widerspruch':!enabled?'Pausiert':item.advisory?'Nur Vorschlag':item.ready?
      (item.category==='assignment'?'Zuordnung möglich':'Prüfhinweis'):
      item.count>=threshold?'Ziel prüfen':'Sammelt Beispiele';
    return '<div class="learning-row"><div><strong>'+E(item.sender)+'</strong><div class="muted">'+
      E(postTypes[item.type]||item.type)+' · '+E(item.label)+'</div></div><div>'+
      badge(state,item.conflict?'warn':item.ready&&enabled?'':'neutral')+
      '<div>'+E(item.count)+(item.count===1?' Beleg · ':' Belege · ')+E(item.result)+'</div></div>'+
      '<button class="btn secondary small" data-forget="'+E(item.id)+'">Vergessen</button></div>';
  });
  return '<div class="card-head"><h2>Lernzentrum</h2><button class="btn secondary small" data-learning="'+
    (!enabled)+'">'+(enabled?'Mitlernen pausieren':'Mitlernen fortsetzen')+'</button></div>'+
    '<p>'+(enabled?'HOM lernt aus deinen neuen Entscheidungen.':'Das Sammeln und Anwenden von Lernmustern ist pausiert.')+
    ' Manuelle Regeln haben Vorrang. Beim Pausieren bleiben die bisherigen Beispiele erhalten.</p>'+
    '<p>Nach '+threshold+' verschiedenen, gleich zugeordneten Rechnungen mit demselben Anbieter und derselben Vertrags- oder Kundennummer kann HOM neue Scans automatisch zuordnen. Bei Widersprüchen bleibt das Ziel offen.</p>'+
    '<p>Wiederholte Aufgabenauswahl und Korrekturen an Zahlungsdaten erzeugen Prüfhinweise. Zahlungswerte werden nie aus früheren Belegen übernommen.</p>'+
    '<p>Ähnliche Belege ohne eindeutige Nummer liefern nur Vorschläge. Der nachträgliche Abgleich wertet manuelle Zuordnungen erneut aus, auch nach dem Vergessen. Er bucht keine Ausgaben.</p>'+
    (enabled?'<button type="button" class="btn secondary small" data-smart="learn">Bisherige Zuordnungen auswerten</button>':'')+
    (rows.join('')||'<p class="notice info">Noch keine Lernbeispiele. Ordne eine geprüfte Scanrechnung zu oder bearbeite eine Aufgabe.</p>');
}
async function loadLearning(change){
  const panel=$('learningPanel');
  if(!panel||panel.getAttribute('aria-busy')==='true')return;
  panel.setAttribute('aria-busy','true');
  try{
    const data=await api('/api/post/learning',change?{method:'PATCH',body:JSON.stringify(change)}:{});
    if(panel.isConnected)panel.innerHTML=learningPanel(data);
  }catch(err){
    if(panel.isConnected)panel.innerHTML='<p class="notice error">'+E(err.message)+'</p><button class="btn secondary" data-learning="reload">Erneut laden</button>';
  }finally{panel.setAttribute('aria-busy','false');}
}
function settingsPage(){
  if(!isAdmin())return page('Kein Zugriff','Diese Funktion steht nur Administratoren zur Verfügung.');
  const areas={house:'Haus & Update',automation:'Automatische Prüfungen',routing:'Belegzuordnung',learning:'Lernzentrum',archive:'Paperless',mail:'Gmail'};
  return page('Hauseinstellungen','Haus, Dokumente und automatische Prüfungen verwalten.')+
  '<nav class="settings-menu" aria-label="Einstellungsbereich">'+Object.entries(areas).map(([id,title])=>
    '<button type="button" aria-controls="area-'+id+'" aria-pressed="'+(id==='house')+'" data-area="'+id+'">'+title+'</button>').join('')+'</nav>'+
  '<div class="settings-area" id="area-house">'+webUpdatePanel()+
  '<section class="card setting-card"><h2>Hausbezeichnung</h2>'+
  '<form id="houseSettingsForm" class="admin-form">'+
  '<div class="field"><label for="houseTitleField">Titel Eures Hauses</label>'+
  '<input id="houseTitleField" name="house_title" minlength="2" maxlength="100" required value="'+E(houseTitle)+'">'+
  '<div class="help">Beispielsweise „Villa Kunterbunt“, „Haus am Garten“ oder eine eigene Bezeichnung.</div></div>'+
  '<button class="btn primary" type="submit">Haustitel speichern</button></form></section>'+
  '</div><div class="settings-area" id="area-automation" hidden>'+reviewAutomationPanel()+
  '</div><div class="settings-area" id="area-archive" hidden>'+
  '<section class="card setting-card"><h2>Dokumentenarchiv – Paperless-ngx</h2>'+
  '<p class="muted">Technischer Lesebenutzer <b>hom-archiv</b>. Nur Dokumente mit HOM-Freigabe und erlaubter Hauskostenkategorie; Token ausschließlich auf der NAS in der Docker-Umgebung. Papermerge ist nicht verbunden.</p>'+
  '<button type="button" class="btn secondary" data-paperless-status>Verbindung prüfen</button><p id="paperlessStatus" class="muted tiny"></p>'+
  '<form id="paperlessPrivacyForm" class="admin-form"><div class="field"><label for="privateDocumentId">Private Dokument-ID als Negativtest (z. B. Lohnabrechnung)</label>'+
  '<input id="privateDocumentId" name="private_document_id" type="number" min="1" step="1" required>'+
  '<div class="help">Bei korrekten Paperless-Rechten wird der Zugriff mit dem Dienstkonto verweigert. Ohne bestandenen Test nicht produktiv nutzen.</div></div>'+
  '<button class="btn secondary" type="submit">Privatzugriff testen</button><p id="paperlessPrivacyResult" class="muted tiny" role="status"></p></form></section>'+
  '</div><div class="settings-area" id="area-routing" hidden>'+
  '<section class="card setting-card"><h2>Paperless-Belegzuordnung</h2><p>Bei E-Mails gilt der Eigentümer in Paperless. Für Scans kannst du direkt am Beleg „Für künftige Scans merken“ wählen, wenn Absender und Kunden- oder Vertragsnummer eindeutig erkannt wurden. Hier kannst du die Regeln bearbeiten.</p>'+
  '<button class="btn secondary" type="button" data-document-routing>Zuordnung laden</button><div id="documentRoutingSettings"></div></section>'+
  '</div><div class="settings-area" id="area-learning" hidden><section class="card setting-card" id="learningPanel" aria-live="polite">Lernstand wird geladen …</section>'+
  '</div><div class="settings-area" id="area-mail" hidden>'+
  '<section class="card setting-card"><h2>Gmail-Prüfung</h2>'+
  '<h3 class="subhead">Prüffortschritt</h3><progress id="mailRuleProgress" max="100" value="0" aria-label="Fortschritt der Gmail-Prüfung" hidden style="width:100%"></progress>'+
  '<p id="mailTriageStatus" role="status" style="white-space:pre-line"></p><div id="mailRulesEditor"></div>'+
  '<p class="muted">Die KI ordnet Mails nach ihrem Inhalt ein. Mit den Mailregeln bestimmst du, welche Mails bleiben und wann andere in den Papierkorb kommen.</p>'+
  '<button type="button" class="btn secondary" data-mail-triage="status">Status abrufen</button> '+
  '<button type="button" class="btn secondary" data-mail-triage="run">Ungelesene prüfen</button> '+
  '<button type="button" class="btn secondary" data-mail-triage="full">Vollprüfung aller Mails</button>'+
  '<div id="mailLegacyCleanup" class="review-automation-row"><div><strong>Posteingang aufräumen</strong>'+
  '<div class="muted tiny">Eindeutige Paketmeldungen bekannter Versender als gelesen unter HOM-Paketstatus ablegen. Abholbereite Pakete und Zustellprobleme bleiben im Posteingang. Ohne aktive Mailregeln kommen zusätzlich ungelesene Werbung und Newsletter in die Werbeablage.</div></div>'+
  '<button type="button" id="mailInboxCleanup" class="btn secondary" data-mail-triage="inbox" aria-pressed="false" disabled hidden>Aufräumen aktivieren</button></div>'+
  '<ul id="mailTriageCandidates"></ul></section></div>';
}
function mailTriageStatus(state){
  if (!state.ready) return 'Mailprüfung noch nicht eingerichtet.';
  if (state.mode==='off') return 'Gmail-Prüfung ist noch nicht aktiviert.';
  const counts=state.counts;
  const summary=(state.mode==='preview'?'Nur Vorschau. ':'Werbeablage '+state.folder+'. ')+
    (counts.candidate||0)+' Werbeverdachtsfälle · '+(counts.held||0)+' in der Werbeablage · '+(counts.trashed||0)+' im Papierkorb abgelegt.';
  const coupons=state.couponLabel?`${counts.coupon||0} mit ${state.couponLabel} erfasst.`:null;
  const archive=state.archiveCleanup?`Paperless: ${state.archiveCleanup.retained||0} für die 14-Tage-Frist erfasst, ${state.archiveCleanup.trashed||0} im Papierkorb.`:null;
  const delivery=state.deliveryCleanup?`Paketmeldungen: ${state.deliveryCleanup.trashed||0} im Papierkorb (28-Tage-Frist).`:null;
  const queue=Number.isInteger(state.inboxPromotions)?state.inboxPromotions+' Nachrichten in der Gmail-Werbekategorie beim letzten Scan.':null;
  const fast=state.fastMoved?state.fastMoved+' eindeutige Kampagnenmails seit App-Start direkt in die Werbeablage verschoben.':null;
  const inbox=state.inboxCleanup&&state.deliveryInbox?state.deliveryInbox.moved+
    ' Paketmeldungen seit App-Start in '+state.deliveryInbox.folder+' abgelegt.':null;
  if(state.mailRules?.rules.enabled){
    const rules=state.mailRules;
    const progress=rules.progress;
    const total=progress?.total||0;
    const processed=Math.min(total,progress?.processed||0);
    const percent=total?Math.floor(processed*100/total):0;
    return [state.running?'Prüfung läuft.':state.automatic?'Automatische Prüfung aktiv.':'Automatische Prüfung pausiert.',progress?
      progress.stage+' · '+(progress.scanned<total?'Posteingang wird gelesen: '+progress.scanned+' von '+total:
      processed+' von '+total+' Mails berücksichtigt ('+percent+' %) · '+progress.remaining+' noch offen')+
      '\nDieser Stapel: '+progress.checked+' geprüft, '+progress.moved+' verschoben'+(progress.learned?', '+progress.learned+' über bekannte Absender ohne KI erkannt':'')+'.':null,
      'Insgesamt '+(rules.totals?.moved||0)+' Mails nach diesen Regeln im Gmail-Papierkorb bestätigt.',
      rules.totals?.legacy?rules.totals.legacy+' frühere Verschiebungen wurden nur gezählt und noch nicht im Papierkorb nachgeprüft.':null,
      inbox,
      progress?.updatedAt?'Stand: '+new Date(progress.updatedAt).toLocaleString('de-DE')+'.':null,
      'Berücksichtigt umfasst auch bereits geprüfte und geschützte Mails. Die Prüfung läuft in Stapeln; KI und Dokumentenprüfung teilen sich die Rechenleistung.',
      state.running&&rules.ai?.active?.kind==='document'?'Die Mail-KI wartet auf die laufende Dokumentenprüfung.':null,
      rules.lastError,state.lastError].filter(Boolean).join('\n');
  }
  return [state.running?'Prüfung läuft.':null,summary,queue,fast,coupons,archive,delivery,inbox,state.lastError].filter(Boolean).join(' ');
}
function renderMailTriage(state,status){
  if (!status.isConnected) return;
  status.textContent=mailTriageStatus(state);
  renderMailRules(state);
  const bar=$('mailRuleProgress'),progress=state.mailRules?.progress;
  if(bar){
    bar.hidden=!state.mailRules?.rules.enabled||!progress?.total;
    bar.value=progress?.total?Math.min(100,100*(progress.scanned<progress.total?progress.scanned:progress.processed)/progress.total):0;
    bar.setAttribute('aria-label',progress?.scanned<progress?.total?'Posteingang einlesen':'Gmail-Prüfung: bereits geprüft oder geschützt');
  }
  const button=$('mailInboxCleanup');
  button.hidden=false;
  button.disabled=!state.inboxCleanupAvailable;
  button.setAttribute('aria-pressed',String(state.inboxCleanup));
  button.textContent=state.inboxCleanup?'Aufräumen pausieren':state.inboxCleanupAvailable?'Aufräumen aktivieren':'Werbeablage erforderlich';
  $('mailTriageCandidates').replaceChildren(...state.candidates.map(subject=>{
    const item=document.createElement('li');item.textContent=subject;return item;
  }));
}
async function loadMailTriage(){
  const status=$('mailTriageStatus');
  if (!status) return;
  try {renderMailTriage(await api('/api/mail-triage'),status);}
  catch(error){if(status.isConnected)status.textContent=error.message;}
  if(status.isConnected)setTimeout(()=>{if(status.isConnected)loadMailTriage();},5000);
}
function renderMailRules(state){
  const editor=$('mailRulesEditor');
  if(!editor||!state.mailRules)return;
  if(editor.dataset.loaded){renderMailSuggestions(state);return;}
  const policy=state.mailRules.rules;
  const names={advertising:'Werbung',newsletter:'Newsletter',social:'Soziale Netzwerke',delivery:'Zustellung',coupon:'Gutscheine'};
  editor.innerHTML='<h3>Was soll mit meinen Mails passieren?</h3><label><input type="checkbox" id="mailRulesEnabled" '+(policy.enabled?'checked':'')+'> Diese Mailregeln aktivieren</label>'+
    '<p class="muted tiny">Für jede Kategorie wählst du, ob die Mails bleiben oder nach einer Wartezeit in den Papierkorb kommen. Die Wartezeit zählt ab Empfang der Mail. 0 Tage bedeutet beim nächsten Prüflauf.</p>'+
    Object.entries(names).map(([key,name])=>{
      const rule=policy.categories[key];
      return '<fieldset data-mail-rule="'+key+'"><legend>'+name+'</legend>'+
        '<label>Diese Mails <select name="action"><option value="keep" '+(rule.action==='keep'?'selected':'')+'>Dauerhaft behalten</option>'+
        '<option value="trash" '+(rule.action==='trash'?'selected':'')+'>Nach Wartezeit in den Papierkorb</option></select></label> '+
        '<label>Wartezeit bis zum Papierkorb <input name="days" type="number" min="0" max="365" value="'+rule.days+'" style="width:90px"> Tage (nur bei Papierkorb)</label>'+
        '<div>Ausnahmen – diese Mails trotzdem behalten<br><label><input name="keepCodes" type="checkbox" '+(rule.keepCodes?'checked':'')+'> Mit gültigem Rabattcode</label> '+
        '<label><input name="keepTracking" type="checkbox" '+(rule.keepTracking?'checked':'')+'> Mit Paketnummer</label></div>'+
        '<label>Erkennungshilfen für die KI <input name="keywords" maxlength="204" value="'+E(rule.keywords.join(', '))+'" placeholder="Bis zu fünf Schlagwörter, durch Komma getrennt"></label></fieldset>';
    }).join('')+'<button type="button" class="btn primary" data-mail-triage="rules">Mailregeln speichern</button>'+
    '<p class="muted tiny">Bei „Behalten“ bleiben die Angaben in der Originalmail verfügbar. Eigene Regeln steuern die Prüfung des Posteingangs und ersetzen dabei die bisherige automatische Ablage.</p>'+
    '<div id="mailRuleSuggestions"></div>';
  editor.dataset.loaded='1';
  renderMailSuggestions(state);
}
function renderMailSuggestions(state){
  const names={advertising:'Werbung',newsletter:'Newsletter',social:'Soziale Netzwerke',delivery:'Zustellung',coupon:'Gutscheine'};
  $('mailRuleSuggestions').innerHTML=state.mailRules.suggestions.length?'<h4>Häufige KI-Schlagwörter</h4>'+
    state.mailRules.suggestions.map(item=>'<button type="button" class="btn secondary small" data-mail-suggestion="'+E(item.keyword)+'" data-category="'+item.category+'">'+
      E(names[item.category]+' · '+item.keyword+' ('+item.occurrences+' Mails)')+'</button>').join(' '):'';
}
function selectedMailRules(){
  return {enabled:$('mailRulesEnabled').checked,categories:Object.fromEntries(
    [...document.querySelectorAll('[data-mail-rule]')].map(field=>[field.dataset.mailRule,{
      action:field.querySelector('[name="action"]').value,days:Number(field.querySelector('[name="days"]').value),
      keepCodes:field.querySelector('[name="keepCodes"]').checked,keepTracking:field.querySelector('[name="keepTracking"]').checked,
      keywords:field.querySelector('[name="keywords"]').value.split(',').map(word=>word.trim()).filter(Boolean)
    }]))};
}
function profilePage(){
  return page('Mein Konto','Hier könnt Ihr Euer eigenes Passwort ändern.')+
  '<section class="card setting-card"><h2>'+E(account?.display_name||'Konto')+'</h2>'+
  '<p class="muted">Benutzer: '+E(account?.username||'')+' · '+(isAdmin()?'Administrator':'Mitglied')+'</p>'+
  '<form id="changePasswordForm" class="admin-form">'+
  '<div class="field"><label for="oldPassword">Bisheriges Passwort</label><input id="oldPassword" name="current_password" type="password" autocomplete="current-password" required></div>'+
  '<div class="field"><label for="newPassword">Neues Passwort</label><input id="newPassword" name="new_password" type="password" minlength="10" maxlength="128" autocomplete="new-password" required></div>'+
  '<button class="btn primary" type="submit">Passwort ändern</button></form></section>';
}
function editUser(id){
  const u=users.find(x=>x.id===id);
  if(!u)return;
  const form=$('manageUserForm');
  form.elements.managed_user_id.value=String(u.id);
  form.elements.username.value=u.username;
  form.elements.username.readOnly=true;
  form.elements.display_name.value=u.display_name;
  form.elements.role.value=u.role;
  form.elements.active.value=String(Boolean(u.active));
  form.elements.password.value='';
  form.elements.password.required=false;
  $('userFormTitle').textContent='Benutzer bearbeiten: '+u.username;
  $('saveUserButton').textContent='Änderungen speichern';
  form.scrollIntoView({behavior:'smooth',block:'start'});
}
function newUserForm(){
  const form=$('manageUserForm');
  if(!form)return;
  form.reset();
  form.elements.managed_user_id.value='';
  form.elements.username.readOnly=false;
  form.elements.password.required=true;
  $('userFormTitle').textContent='Benutzer anlegen';
  $('saveUserButton').textContent='Benutzer anlegen';
}
async function saveManagedUser(form){
  const fd=new FormData(form),editId=fd.get('managed_user_id');
  const data={username:fd.get('username'),display_name:fd.get('display_name'),role:fd.get('role'),active:fd.get('active')==='true'};
  const password=fd.get('password');
  if(password)data.password=password;
  if(!editId&&!password)throw new Error('Bitte ein Startpasswort mit mindestens 10 Zeichen eingeben.');
  await api('/api/users'+(editId?'/'+editId:''),{method:editId?'PATCH':'POST',body:JSON.stringify(data)});
  notify(editId?'Benutzer aktualisiert.':'Benutzer erstellt.');
  await refresh();
}
async function submitHouseSettings(form){
  const value=new FormData(form).get('house_title');
  const result=await api('/api/settings',{method:'PATCH',body:JSON.stringify({house_title:value})});
  houseTitle=result.house_title;
  updateHouseShell();render();
  notify('Haustitel gespeichert.');
}
async function submitOwnPassword(form){
  const values=Object.fromEntries(new FormData(form));
  await api('/api/auth/password',{method:'POST',body:JSON.stringify(values)});
  form.reset();notify('Passwort geändert. Andere Sitzungen dieses Benutzers wurden beendet.');
}

async function openDocumentRouting(){
  const panel=$('documentRoutingSettings');
  const {settings,households,people}=await api('/api/post/document-routing');
  if(!panel?.isConnected)return;
  const targets=[['house','Hausgemeinschaft'],...households.map(x=>['household:'+x.id,'Haushalt · '+x.name]),
    ...people.map(x=>['person:'+x.id,'Person · '+x.name])];
  function targetSelect(target){
    const value=target?.id?target.kind+':'+target.id:target?.kind;
    return '<select aria-label="Zuordnungsziel" data-target>'+targets.map(([key,name])=>
      '<option value="'+E(key)+'"'+(key===value?' selected':'')+'>'+E(name)+'</option>').join('')+'</select>';
  }
  panel.innerHTML='<form class="admin-form"><label>Paperless-Tag-ID für Mailimporte <input name="mail" type="number" min="1" value="'+E(settings.mail_tag??'')+'"></label>'+
    '<label>Paperless-Tag-ID für Scans <input name="scanner" type="number" min="1" value="'+E(settings.scanner_tag??'')+'"></label>'+
    '<h3>Paperless-Eigentümer</h3><div data-owners></div><button type="button" class="btn secondary" data-routing-add="owner">Eigentümer hinzufügen</button>'+
    '<h3>Scannerregeln</h3><p>Hier könnt Ihr auch bestätigte Zuordnungen ändern oder entfernen. Die Änderung gilt nach dem Speichern für künftige Vorschläge.</p><div data-rules></div><button type="button" class="btn secondary" data-routing-add="rule">Regel hinzufügen</button> '+
    '<button type="submit" class="btn primary">Zuordnung speichern</button><p role="status"></p><datalist id="routingPaperlessOwners"></datalist></form>';
  const form=panel.querySelector('form');
  function add(kind,row={}){
    const owner=kind==='owner';
    form.querySelector(owner?'[data-owners]':'[data-rules]').insertAdjacentHTML('beforeend','<div data-row="'+kind+'">'+
      (owner?'<label>Paperless-Nutzer-ID <input data-owner list="routingPaperlessOwners" type="number" min="1" required value="'+E(row.owner??'')+'"></label>':
        '<label>Anbieter <input data-sender required value="'+E(row.sender??'')+'"></label> <label>Kunden- oder Vertragsmerkmal <input data-reference required value="'+E(row.reference??'')+'"></label>'+
        (row.reference_kind?'<input type="hidden" data-reference-kind value="'+E(row.reference_kind)+'">':''))+
      ' '+targetSelect(row.target)+' <button type="button" class="btn secondary" data-remove>Entfernen</button></div>');
  }
  settings.mappings.forEach(row=>add('owner',row));
  settings.rules.forEach(row=>add('rule',row));
  form.addEventListener('click',event=>{
    const addButton=event.target.closest('[data-routing-add]');
    if(addButton)add(addButton.dataset.routingAdd);
    event.target.closest('[data-remove]')?.closest('[data-row]').remove();
  });
  form.addEventListener('submit',async event=>{
    event.preventDefault();
    const values=selector=>[...form.querySelectorAll(selector)];
    const readTarget=row=>{const [kind,id]=row.querySelector('[data-target]').value.split(':');return id?{kind,id:Number(id)}:{kind};};
    const status=form.querySelector('[role=status]');
    try{
      await api('/api/post/document-routing',{method:'PATCH',body:JSON.stringify({
        mail_tag:Number(form.elements.mail.value)||null,scanner_tag:Number(form.elements.scanner.value)||null,
        mappings:values('[data-row=owner]').map(row=>({owner:Number(row.querySelector('[data-owner]').value),target:readTarget(row)})),
        rules:values('[data-row=rule]').map(row=>({sender:row.querySelector('[data-sender]').value,
          reference:row.querySelector('[data-reference]').value,reference_kind:row.querySelector('[data-reference-kind]')?.value,target:readTarget(row)}))})});
      status.textContent='Zuordnung gespeichert.';
    }catch(error){status.textContent=error.message;}
  });
  try{
    const {owners}=await api('/api/post/document-routing/owners');
    form.querySelector('datalist').innerHTML=owners.map(x=>'<option value="'+E(x.id)+'">'+E(x.name)+'</option>').join('');
  }catch{if(form.isConnected)form.querySelector('[role=status]').textContent='Paperless-Nutzerliste nicht verfügbar. Nutzer-IDs können direkt eingetragen werden.';}
}

async function renderDocumentCleanup(){
  const title='Dokumente aufräumen';
  $('crumbLabel').textContent=title;
  root.innerHTML=page(title,'Automatische Bereinigung und manuelle Auswahl exakter Kopien in Paperless.')+
    '<section class="card" id="duplicateProgress" aria-live="polite">Automatikstatus wird geladen …</section>'+
    '<section class="card" id="duplicatePreview" role="status">Paperless wird nach exakten Duplikaten durchsucht …</section>';
  root.insertAdjacentHTML('beforeend','<section class="card"><h2>Ähnliche Scans</h2><p>Vergleicht die OCR-Texte der jüngsten 500 freigegebenen Dokumente. Nur zur Sichtprüfung, ohne Papierkorb-Aktion.</p><button id="similarScans" class="btn secondary" type="button">Texte vergleichen</button><div id="similarResults" role="status"></div></section>');
  if(typeof loadSmart==='function')void loadSmart('tags',$('duplicateProgress'));
  const scan=$('similarScans'),results=$('similarResults');
  scan.onclick=async()=>{
    scan.disabled=true;
    results.textContent='OCR-Texte werden verglichen …';
    try{
      const {pairs,scanned,eligible,limited}=await api('/api/paperless/similar-scans');
      results.innerHTML='<p>'+eligible+' von '+scanned+' Texten vergleichbar · '+pairs.length+' mögliche Paare'+(limited?' · Auswahl begrenzt':'')+'</p>'+
        pairs.map(pair=>'<p>'+pair.percent+' % Textähnlichkeit · '+pair.documents.map(doc=>
          '<a href="'+E(doc.url)+'" target="_blank" rel="noopener noreferrer">#'+doc.id+' '+E(doc.title)+'</a>').join(' / ')+'</p>').join('');
    }catch(err){results.textContent=err.message;}
    finally{scan.disabled=false;}
  };
  const target=$('duplicatePreview');
  const progress=$('duplicateProgress');
  void refreshDuplicateProgress(progress);
  try{
    const {groups,trash_enabled}=await api('/api/paperless/duplicate-preview');
    if(!target.isConnected)return;
    target.innerHTML=groups.length?'<h2>'+groups.length+' Duplikatgruppen</h2>'+groups.map((group,index)=>
      '<details><summary>Gruppe '+(index+1)+' · '+group.documents.length+' Dokumente</summary><p>Behalten: '+E(group.reason)+'</p><ul>'+
      group.documents.map(doc=>'<li><label><input type="radio" name="keep-'+index+'" value="'+doc.id+'" '+
        (doc.id===group.keep_id?'checked':'')+'> Behalten</label> <a href="'+E(doc.url)+'" target="_blank" rel="noopener noreferrer">'+E(doc.title)+
        '</a> · #'+doc.id+(doc.created?' · '+E(dateDE(doc.created)):'')+
        (doc.id===group.keep_id?' <strong>— Vorschlag: behalten</strong>':'')+'</li>').join('')+'</ul></details>'
    ).join(''):'<p>Keine exakten Duplikatgruppen im freigegebenen Archiv gefunden.</p>';
    if(!groups.length)return;
    const choices=target.querySelectorAll('details');
    choices.forEach((group,index)=>{
      group.insertAdjacentHTML('beforeend','<label><input type="checkbox" data-stage="'+index+'"> Andere Fassungen vormerken</label>');
    });
    target.insertAdjacentHTML('beforeend','<section><h2>Vormerkliste</h2><ul data-staged-list></ul>'+
      '<p data-cleanup-status role="status">'+(trash_enabled?'':'Papierkorb-Freigabe ist auf dem Server nicht eingerichtet.')+'</p>'+
      '<button class="btn secondary" type="button" data-review-trash disabled>Vormerkliste prüfen</button>'+
      '<dialog data-trash-dialog><div class="card"><h2>Papierkorb bestätigen</h2><p>Diese Kopien werden in den Paperless-Papierkorb verschoben.</p>'+
      '<ul data-confirm-list></ul><button class="btn secondary" type="button" data-cancel-trash>Zurück</button> '+
      '<button class="btn danger" type="button" data-confirm-trash>In den Papierkorb verschieben</button></div></dialog></section>');
    const dialog=target.querySelector('[data-trash-dialog]');
    const review=target.querySelector('[data-review-trash]');
    const status=target.querySelector('[data-cleanup-status]');
    const confirm=target.querySelector('[data-confirm-trash]');
    let planned=[],busy=false;
    function updateList(){
      planned=groups.flatMap((group,index)=>{
        const detail=choices[index];
        if(!detail.querySelector('[data-stage]').checked)return [];
        return [{keep_id:Number(detail.querySelector('input[type=radio]:checked').value),documents:group.documents}];
      });
      target.querySelector('[data-staged-list]').innerHTML=planned.length?listItems():'<li>Keine Kopien vorgemerkt.</li>';
      review.disabled=!planned.length||busy;
    }
    function listItems(){
      return planned.flatMap(group=>group.documents.filter(doc=>doc.id!==group.keep_id)
        .map(doc=>'<li>'+E(doc.title)+' (#'+doc.id+') · #'+group.keep_id+' bleibt</li>')).join('');
    }
    target.addEventListener('change',updateList);
    review.addEventListener('click',()=>{
      target.querySelector('[data-confirm-list]').innerHTML=listItems();
      confirm.disabled=!trash_enabled||busy;
      dialog.showModal();
    });
    target.querySelector('[data-cancel-trash]').addEventListener('click',()=>dialog.close());
    confirm.addEventListener('click',async()=>{
      if(busy||!trash_enabled||!dialog.open)return;
      busy=true;
      confirm.disabled=true;
      dialog.close();
      target.querySelectorAll('input').forEach(input=>input.disabled=true);
      updateList();
      status.textContent='Paperless prüft die Auswahl und verschiebt die bestätigten Kopien …';
      try{
        const result=await api('/api/paperless/duplicate-trash',{method:'POST',body:JSON.stringify({
          confirm:'paperless-trash',groups:planned.map(group=>({keep_id:group.keep_id,
            documents:group.documents.map(({id,modified})=>({id,modified}))}))})});
        status.textContent=result.moved.length+' verschoben.'+
          (result.unconfirmed?' Für #'+result.unconfirmed+' fehlt die Bestätigung. Nicht versucht: '+result.not_attempted+'.':'')+
          ' Öffne die Vorschau erneut, um den aktuellen Stand zu laden.';
      }catch(err){
        status.textContent=err.message+' Öffne die Vorschau erneut, bevor du es wieder versuchst.';
      }
    });
    updateList();
  }catch(err){
    if(target.isConnected)target.textContent=err.message;
  }
}

async function refreshDuplicateProgress(target){
  if(!target.isConnected)return;
  try{
    const {automatic,approved,current,last}=await api('/api/paperless/duplicate-progress');
    if(!target.isConnected)return;
    const reasons={notes:'Notizen',linked:'In HOM verknüpft',metadata:'Metadaten oder Schutzprüfung',different:'Dateiinhalt abweichend',changed:'Erneute Prüfung gestoppt'};
    const counts=run=>E(run.checked+(run.total==null?'':' von '+run.total)+' geprüft · '+run.moved+' verschoben · '+run.skipped+' übersprungen'+(run.merged?' · '+run.merged+' Tag-Zusammenführungen':''))+
      (run.reasons?'<br><span class="muted">'+Object.entries(run.reasons).map(([key,n])=>E(reasons[key]+' ('+n+')')).join(' · ')+'</span>':'');
    const status=!automatic?'Automatik aus':!approved?'Wartet auf Paperless-Freigabe':
      current?(current.total==null?'Sucht Duplikatgruppen …':'Prüft gerade'): 'Automatik aktiv · stündlicher Lauf';
    const html='<h2>Automatische Duplikatbereinigung</h2><p>'+E(status)+'</p>'+
      (automatic?'<p>Pro Stunde gehen bis zu 20 identische Kopien in den Paperless-Papierkorb. HOM vergleicht Originaldateien und Metadaten und schützt verknüpfte Belege. Ähnliche Scans bleiben erhalten.</p>':'')+
      (current&&current.total!=null?'<p>'+counts(current)+'</p>':'')+
      (last?'<p><strong>Letzter Lauf:</strong> '+E(new Date(last.finished_at).toLocaleString('de-DE'))+
        (last.failed?' · Abgebrochen':'')+'<br>'+counts(last)+
        (!last.failed&&last.moved>=20&&last.total>last.checked?'<br>Stundenlimit erreicht. Beim nächsten Lauf prüft HOM das Archiv erneut.':'')+
        '</p>':'<p>Seit der Einführung dieser Anzeige ist noch kein Lauf erfasst.</p>');
    if(target.innerHTML!==html)target.innerHTML=html;
  }catch{if(target.isConnected)target.textContent='Automatikstatus ist zurzeit nicht verfügbar.';}
  if(target.isConnected)setTimeout(()=>void refreshDuplicateProgress(target),4000);
}

// Animationen laufen nur beim Öffnen einer Seite. Laufendes Nachladen derselben Seite bleibt ruhig.
let enteredView=null,enterTimer;
function playEnter(){
  if(enteredView===view||!root.classList)return false;
  enteredView=view;
  clearTimeout(enterTimer);
  root.classList.remove('enter');
  void root.offsetWidth;
  root.classList.add('enter');
  enterTimer=setTimeout(()=>root.classList.remove('enter'),1100);
  return true;
}
// Zählt Beträge kurz hoch. Im Quelltext steht immer der richtige Wert, auch wenn keine Animation läuft.
function countUp(node){
  const final=node.textContent,match=final.match(/\d[\d.]*(?:,\d+)?/);
  if(node.children.length||!match)return;
  const decimals=(match[0].split(',')[1]||'').length,target=Number(match[0].replace(/\./g,'').replace(',','.'));
  if(!target)return;
  const format=new Intl.NumberFormat('de-DE',{minimumFractionDigits:decimals,maximumFractionDigits:decimals});
  let start,done=false;
  // Zeichnet der Browser kaum Bilder, darf kein Zwischenwert stehen bleiben.
  setTimeout(()=>{done=true;node.textContent=final;},800);
  const step=now=>{
    if(done)return;
    start??=now;
    const t=Math.min(1,(now-start)/650);
    if(t===1){node.textContent=final;return;}
    node.textContent=final.slice(0,match.index)+format.format(target*(1-(1-t)**3))+final.slice(match.index+match[0].length);
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function render(){
  const entered=playEnter();
  if(view!=='settings'){clearTimeout(webUpdateTimer);++webUpdateRequest;}
  if(view==='post'){renderPost();return;}
  closePost();
  if(view==='documentCleanup'&&isAdmin()){renderDocumentCleanup();return;}
  if(view==='myTasks'&&account?.role==='user'){renderMemberTasks();return;}
  if(view==='ki'&&isAdmin()){renderKiQueue();return;}
  root.innerHTML=({dashboard,households,meters,tariffs,invoices,payments,report:reportPage,forecast:forecastPage,backup:backupPage,users:usersPage,settings:settingsPage,profile:profilePage}[view]||dashboard)();
  if(entered&&view==='dashboard'&&matchMedia('(prefers-reduced-motion:no-preference)').matches)
    root.querySelectorAll('.stat-value').forEach(countUp);
  if(typeof loadSmart==='function'){
    const head=root.querySelector('.page-head');
    const slot=name=>root.querySelector('[data-slot="'+name+'"]');
    if(view==='dashboard'&&slot('month')){
      void renderMonthly(slot('month'));
      if(isAdmin())void loadSmart('dashboard',slot('today'));
      else if(account?.role==='user')void memberToday(slot('today'));
    }
    if(view==='invoices'&&isAdmin()&&head)void loadSmart('expenses',head);
  }
  if($('homSystem'))void loadSystemStatus($('homSystem'));
  if(view==='settings'&&isAdmin()){loadReviewAutomation();loadMailTriage();loadWebUpdate();}
  if(view==='forecast')runForecast().catch(e=>notify(e.message,true));
  if(view==='dashboard'&&isAdmin()){
    const activity=document.createElement('div');
    root.querySelector('[data-slot="activity"]').append(activity);
    pollDashboardActivity(activity);
  }
}
function optionHTML(options,selected){return options.map(o=>`<option value="${E(o.value)}" ${String(selected)===String(o.value)?'selected':''}>${E(o.label)}</option>`).join('');}
const choices=arr=>arr.map(value=>({value,label:value}));
const hhOpts=()=>db.households.map(h=>({value:h.id,label:h.name}));
const meterOpts=()=>db.meters.map(m=>({value:m.id,label:`${m.name} (${m.code})`}));
function field(name,label,type='text',opts={}){
 let content='';const required=opts.required===false?'':'required';const value=opts.value??'';
 if(type==='select')content=`<select name="${name}" id="fld-${name}" ${required}>${opts.empty===false?'':`<option value="">Bitte wählen</option>`}${optionHTML(opts.options||[],value)}</select>`;
 else if(type==='textarea')content=`<textarea name="${name}" id="fld-${name}" ${required}>${E(value)}</textarea>`;
 else if(type==='file'&&opts.drop)content=`<div class="drop-zone"><input class="drop-input" name="${name}" id="fld-${name}" type="file" accept="application/pdf,.pdf" ${required}><span class="drop-text"><b>PDF hierher ziehen</b> oder <u>Datei auswählen</u></span><span class="drop-name" aria-live="polite"></span></div>`;
 else content=`<input name="${name}" id="fld-${name}" type="${type}" ${required} ${type==='number'?`min="${opts.min??0}" step="${opts.step??'any'}"`:''} ${type==='file'?'accept="application/pdf,.pdf"':''} ${value&&type!=='file'?`value="${E(value)}"`:''}>`;
 return `<div class="field ${opts.wide?'wide':''}" data-field="${name}"><label for="fld-${name}">${E(label)}</label>${content}${opts.help?`<div class="help">${E(opts.help)}</div>`:''}</div>`;
}
function paperlessField(preset={}){
 const id=Number(preset.paperless_document_id)||'';
 return '<div class="field wide"><label>Archivbeleg (Paperless-ngx, optional)</label>'+
 '<input type="hidden" id="paperlessSelectedId" name="paperless_document_id" value="'+id+'">'+
 '<div class="paperless-attach-actions"><button type="button" class="btn secondary" data-paperless-open>Dokument aus Paperless wählen</button>'+
 '<button type="button" class="btn secondary" data-paperless-clear'+(id?'':' hidden')+'>Verknüpfung entfernen</button></div>'+
 '<div class="help" id="paperlessSelectionInfo">'+(id?'Verknüpftes Archivdokument #'+id:'Noch kein Archivdokument ausgewählt')+
 ' · Keine PDF-Kopie in HOM</div></div>';
}
function paperlessPreviewLink(id){
 return id?'<a class="inline-link" href="/api/paperless/documents/'+Number(id)+'/preview" target="_blank" rel="noopener noreferrer">Archiv ↗</a>':'';
}
async function loadPaperlessResults(){
 const query=$('paperlessQuery').value||'';
 $('paperlessResults').textContent='Suche läuft …';
 try{
  const result=await api('/api/paperless/documents?q='+encodeURIComponent(query));
  const docs=result.documents||[];
  $('paperlessResults').innerHTML=docs.length?docs.map(d=>
   '<div class="paperless-result"><div><b>'+E(d.title)+'</b><div class="tiny muted">'+E(d.created||'')+
   ' · #'+Number(d.id)+'</div></div><div class="paperless-actions">'+paperlessPreviewLink(d.id)+
   '<button type="button" class="btn primary small" data-paperless-choose="'+Number(d.id)+
   '" data-title="'+E(d.title)+'">Auswählen</button></div></div>'
  ).join(''):'<p class="muted">Keine ausdrücklich für HOM freigegebenen Dokumente gefunden.</p>';
 }catch(error){$('paperlessResults').textContent=error.message;}
}
function selectPaperlessDocument(id,title){
 const input=$('paperlessSelectedId');
 if(!input)return;
 input.value=String(id);
 $('paperlessSelectionInfo').textContent='Verknüpft: '+title+' (#'+id+')';
 const clear=document.querySelector('#formFields [data-paperless-clear]');if(clear)clear.hidden=false;
 $('paperlessDialog').close();
}
function clearPaperlessDocument(){
 if(!$('paperlessSelectedId'))return;
 $('paperlessSelectedId').value='';
 $('paperlessSelectionInfo').textContent='Keine Archivverknüpfung ausgewählt';
 const clear=document.querySelector('#formFields [data-paperless-clear]');if(clear)clear.hidden=true;
}
async function verifyPaperlessPermissions(form){
 const id=form.elements.private_document_id.value;
 const result=await api('/api/paperless/test-private',{method:'POST',body:JSON.stringify({document_id:id})});
 const out=$('paperlessPrivacyResult');
 if(out)out.textContent=result.denied?
 'Erfolgreich: HOM-Archivbenutzer kann dieses private Dokument nicht abrufen.':
 'UNSICHER: Der Archivbenutzer kann dieses private Dokument abrufen! Bitte Dokumentrechte in Paperless korrigieren, bevor Ihr die Integration verwendet.';
 if(result.denied){
   $('paperlessStatus').textContent='Paperless ist nach bestandenem Privatzugriffstest freigegeben.';
 }else{
   $('paperlessStatus').textContent='UNSICHER: Archivzugriff wurde gesperrt. Dienstbenutzerrechte korrigieren.';
   notify('Archivzugriff ist zu weit gefasst!',true);
 }
}

function modalFields(type,preset={}) {
 const today=new Date().toISOString().slice(0,10),ym=`${year}-01-01`,ye=`${year}-12-31`;
 switch(type){
 case 'household_change':{
   const h=db.households.find(x=>String(x.id)===String(preset.household_id));
   return field('household_id','Haushalt','select',{options:hhOpts(),value:preset.household_id||''})+field('valid_from','Gültig ab','date',{value:today,help:'Erster Tag mit den neuen Werten, z. B. Einzugstag.'})+
   field('occupants','Personen ab diesem Tag','number',{min:0,step:1,value:h?.occupants??1,help:'0 bei Leerstand.'})+field('area_m2','Wohnfläche ab diesem Tag (m²)','number',{step:0.01,value:h?.area_m2??''})+
   field('note','Bemerkung','textarea',{required:false,wide:true,help:'Zum Beispiel „Einzug Familie Müller“.'});}
 case 'household':return field('name','Bezeichnung / Familie')+field('area_m2','Wohnfläche (m²)','number',{step:0.01})+field('occupants','Personenanzahl','number',{min:0,step:1,value:1})+field('active','Status','select',{options:[{value:'1',label:'Aktiv'},{value:'0',label:'Inaktiv'}],empty:false,value:'1'});
 case 'meter':return field('code','Zählernummer')+field('name','Bezeichnung')+field('kind','Energie- / Kostenart','select',{options:KindsOptions})+field('unit','Einheit','select',{options:choices(['kWh','m³','MWh','l','Stück'])})+field('role','Zählertyp','select',{options:[{value:'main',label:'Hauptzähler'},{value:'sub',label:'Unterzähler'}],empty:false,value:'sub'})+field('household_id','Zugeordneter Haushalt','select',{options:hhOpts()})+field('multiplier','Zählerfaktor','number',{value:1,min:0,step:0.001,help:'Normalerweise 1; ggf. Messwandlerfaktor.'})+field('active','Status','select',{options:[{value:'1',label:'Aktiv'},{value:'0',label:'Inaktiv'}],empty:false,value:'1'});
 case 'reading':return field('meter_id','Zähler','select',{options:meterOpts(),value:preset.meter_id||''})+field('date','Ablesedatum','date',{value:today})+field('value','Zählerstand','number',{step:0.001})+
   `<div class="field wide" data-field="swap"><label class="check-line"><input type="checkbox" name="swap" id="fld-swap" value="1"> Zählerwechsel oder Überlauf an diesem Tag</label><div class="help">Neuer Zähler eingebaut oder der Zähler hat wieder bei 0 begonnen. „Zählerstand“ ist dann der Startstand des neuen Zählers.</div></div>`+
   field('old_final','Endstand alter Zähler','number',{step:0.001,required:false})+field('note','Bemerkung','textarea',{required:false,wide:true});
 case 'tariff':return field('provider','Versorger')+field('kind','Kostenart','select',{options:KindsOptions})+
   field('valid_from','Tarif gültig ab','date',{value:ym})+
   field('unit_price_eur','Arbeitspreis pro kWh bzw. Einheit (€)','number',{step:0.0001,value:preset.kind==='internet'?0:undefined})+
   field('recurring_cost_mode','Monatspreis als Hauskosten ansetzen','select',{
     options:[{value:'invoice',label:'Nein – Kosten nur aus erfassten Rechnungen'},{value:'fixed_monthly',label:'Ja – Monatspauschale automatisch als Kosten buchen'}],
     empty:false,value:preset.recurring_cost_mode||(preset.kind==='internet'?'fixed_monthly':'invoice'),
     help:'Internet-Flatrate: ja; Strom-Abschlag: normalerweise nein, denn er ist eine Vorauszahlung. Bei überlappenden echten Rechnungen wird die Monatspauschale nicht zusätzlich gebucht.'})+
   field('recurring_distribution','Monatspauschale verteilen nach','select',{
     options:[{value:'area',label:'Wohnfläche'},{value:'persons',label:'Personen'},{value:'equal',label:'Gleiche Anteile'}],
     empty:false,value:preset.recurring_distribution||'area'})+
   field('billing_frequency','Abrechnungsintervall','select',{
     options:[{value:'annual',label:'Jährliche Abrechnung'},{value:'monthly',label:'Monatliche Abrechnung'},{value:'other',label:'Sonstiges / nach Rechnung'}],
     empty:false,value:preset.billing_frequency||(preset.kind==='internet'?'monthly':'annual'),
     help:'Strom kann monatlich oder jährlich abgerechnet werden. Anbieter-Abschläge sind davon unabhängig.'})+
   field('base_month_eur','Monatlicher Grund-/Vertragspreis (€)','number',{step:0.01,help:'Internet: feste Monatsgebühr. Strom: Grundpreis ohne Verbrauch. Kosten werden über Rechnungen gebucht.'})+
   '<div class="field wide gas-hint hidden" id="gasTariffHint"><b>Gasumrechnung</b> – Brennwert und Zustandszahl aus der Gasrechnung eingeben. Zählerstände bleiben in m³.</div>'+
   field('gas_calorific_kwh_m3','Brennwert (kWh/m³)','number',{required:false,step:0.0001,min:1})+
   field('gas_condition_factor','Zustandszahl','number',{required:false,step:0.000001,min:0.1})+
   field('contract_start','Vertragsbeginn (optional)','date',{required:false})+
   field('contract_end','Vertragsende (optional)','date',{required:false})+
   field('cancellation_deadline','Spätester Kündigungstermin (optional)','date',{required:false,help:'Bitte Datum aus den Vertragsbedingungen eintragen; HOM berechnet keine Rechtsfristen.'})+
   field('reminder_days','Erinnerung ab (Tage vorher)','number',{value:42,min:0,step:1})+
   field('cancellation_done','Kündigung','select',{options:[{value:'0',label:'Offen'},{value:'1',label:'Erledigt'}],empty:false,value:'0'})+
   field('note','Bemerkung','textarea',{required:false,wide:true})+paperlessField(preset);
 case 'invoice':return field('provider','Rechnungssteller')+field('kind','Kostenart','select',{options:KindsOptions})+field('period_start','Leistungszeitraum von','date',{value:ym})+field('period_end','Leistungszeitraum bis','date',{value:ye})+field('amount_eur','Gesamtbetrag der Rechnung (€)','number',{step:0.01})+
   field('gas_tariff_id','Gastarif für Brennwert und Zustandszahl','select',{required:false,options:(db.tariffs||[]).filter(t=>t.kind==='gas'&&t.gas_calorific_kwh_m3&&t.gas_condition_factor).map(t=>({value:t.id,label:t.provider+' · ab '+dateDE(t.valid_from)+' · '+number(t.gas_calorific_kwh_m3)+' kWh/m³ × '+number(t.gas_condition_factor)})),help:'Bei Gasabrechnung nach Zählerständen erforderlich. Faktoren werden in der Rechnung unveränderlich übernommen.'})+
   field('distribution','Umlageschlüssel','select',{options:Object.entries(methods).map(([value,label])=>({value,label})),empty:false,value:'area'})+
   field('household_id','Direkt einem Haushalt zuweisen (optional)','select',{options:hhOpts(),required:false})+
   field('common_key','Gemeinschaftsverbrauch nach','select',{options:[{value:'area',label:'Wohnfläche'},{value:'persons',label:'Personen'},{value:'equal',label:'Gleiche Teile'}],empty:false,value:'area',help:'Relevant bei Haupt- und Unterzählern.'})+
   `<div class="field wide hidden" id="customWeights"><label>Individuelle Gewichte pro Haushalt</label>${db.households.filter(h=>h.active).map(h=>`<div class="split-line" style="gap:10px;margin:5px 0"><span>${E(h.name)}</span><input style="max-width:110px" type="number" name="weight_${h.id}" value="1" min="0" step="any"></div>`).join('')}</div>`+
   // Optional details stay folded so the required fields come first.
   '<details class="field wide more-fields" id="invoiceMore"><summary>Weitere Angaben <span class="muted">· Rechnungsnummer, Beleg, Bemerkung</span></summary><div class="form-grid">'+
   field('invoice_number','Rechnungsnummer','text',{required:false})+
   field('attachment','PDF-Rechnung (optional, max. 5 MB)','file',{required:false,wide:true,drop:true})+
   paperlessField(preset)+field('note','Bemerkung','textarea',{required:false,wide:true})+'</div></details>';
 case 'payment':return field('household_id','Haushalt','select',{options:hhOpts()})+field('date','Zahlungsdatum','date',{value:today})+field('amount_eur','Gezahlter Betrag (€)','number',{step:0.01})+
 field('note','Bemerkung','textarea',{value:'Einzelzahlung',required:false,wide:true,help:'Eine manuell erfasste Zahlung ersetzt den planmäßigen Dauerauftrag im selben Monat.'});
 case 'provider_installment':return field('tariff_id','Anbieter / Vertrag','select',{
     options:(db.tariffs||[]).map(t=>({value:t.id,label:t.provider+' · '+(kinds[t.kind]||t.kind)+' · ab '+dateDE(t.valid_from)}))})+
   field('amount_eur','Monatlicher Abschlag an den Anbieter (€)','number',{step:0.01,min:0.01})+
   field('day_of_month','Tag der Abbuchung (1–31)','number',{value:1,min:1,step:1,help:'Bei kürzeren Monaten gilt der letzte Tag.'})+
   field('valid_from','Gültig ab (Monatserster)','date',{value:today.slice(0,7)+'-01',help:'Neuer Betrag ab diesem Monat; alte Version endet automatisch im Vormonat.'})+
   field('valid_until','Gültig bis (optional)','date',{required:false})+
   field('note','Bemerkung','textarea',{required:false,wide:true,help:'Zahlungsplan ist kein Banknachweis und keine zusätzliche Ausgabe in der Jahresabrechnung.'});
 case 'standing_order':return field('household_id','Haushalt','select',{options:hhOpts()})+
   field('amount_eur','Monatlicher Abschlag (€)','number',{step:0.01,min:0.01})+
   field('day_of_month','Tag der Abbuchung (1–31)','number',{value:1,min:1,step:1,help:'Bei Monaten mit weniger Tagen gilt der letzte Kalendertag.'})+
   field('valid_from','Gültig ab (1. des Monats)','date',{value:today.slice(0,7)+'-01',help:'Bei einer Erhöhung ab neuem Monat eingeben. Der alte Betrag endet automatisch im Vormonat.'})+
   field('valid_until','Gültig bis (optional)','date',{required:false})+
   field('note','Bemerkung','textarea',{required:false,wide:true});
 }
 return '';
}
function openModal(type,preset={},editId=null){
 if(['reading','meter','payment','invoice','standing_order'].includes(type)&&db.households.length===0){notify('Bitte zuerst einen Haushalt anlegen.',true);return;}
 if(type==='reading'&&!db.meters.length){notify('Bitte zuerst einen Zähler anlegen.',true);return;}
 if(type==='provider_installment'&&!db.tariffs.length){notify('Bitte zuerst einen Anbieter-Vertrag anlegen.',true);return;}
 modalType=type;editingID=editId;$('dialogTitle').textContent={household_change:'Ein- oder Auszug, Flächenänderung',household:'Haushalt anlegen',meter:'Zähler anlegen',reading:'Zählerstand erfassen',tariff:'Tarif erfassen',invoice:'Rechnung erfassen',payment:'Abschlag erfassen',standing_order:'Dauerauftrag anlegen / Betrag erhöhen',provider_installment:'Anbieter-Abschlag anlegen / erhöhen'}[type];$('dialogKicker').textContent={household_change:'Haus',household:'Haus',meter:'Zähler',reading:'Zähler',tariff:'Verträge',invoice:'Finanzen',payment:'Finanzen',standing_order:'Finanzen',provider_installment:'Finanzen'}[type]||'Datenverwaltung';$('formFields').className='form-grid';$('formFields').innerHTML=modalFields(type,preset);
 if(editId){
  $('dialogTitle').textContent='Eintrag bearbeiten';
  const fields=$('entryForm').elements;
  for(const [key,val] of Object.entries(preset)){
    if(fields.namedItem(key)&&val!==null&&val!==undefined)fields.namedItem(key).value=String(val);
  }
  if(type==='reading'){
    fields.namedItem('value').value=String(preset.value_milli/1000);
    if(preset.old_final_milli!=null){fields.namedItem('swap').checked=true;fields.namedItem('old_final').value=String(preset.old_final_milli/1000);}
  }
  if(type==='invoice'){
    if(preset.invoice_number||preset.note||preset.paperless_document_id||preset.attachment_file)$('invoiceMore').open=true;
    fields.namedItem('amount_eur').value=moneyInput(preset.amount_cents);
    const weights=JSON.parse(preset.custom_weights||'{}');for(const [key,val] of Object.entries(weights))if(fields.namedItem('weight_'+key))fields.namedItem('weight_'+key).value=String(val);
  }
  if(type==='payment')fields.namedItem('amount_eur').value=moneyInput(preset.amount_cents);
 }
 $('formDialog').showModal();updateModalFields();
}
function updateModalFields(){
 const f=$('entryForm'),category=f.elements.kind?.value;
 if(modalType==='reading'){
   const swap=f.elements.swap?.checked;
   f.querySelector('[data-field="old_final"]')?.classList.toggle('hidden',!swap);
   if(f.elements.old_final)f.elements.old_final.required=Boolean(swap);
   const label=f.querySelector('label[for="fld-value"]');
   if(label)label.textContent=swap?'Startstand neuer Zähler':'Zählerstand';
 }
 if(modalType==='meter'){
   const main=f.elements.role?.value==='main',h=f.querySelector('[data-field="household_id"]');
   if(h){h.classList.toggle('hidden',main);f.elements.household_id.required=!main;}
   const unit=f.elements.unit;
   if(unit){
     if(category==='gas')unit.value='m³';
     for(const choice of unit.options)choice.disabled=category==='gas'&&choice.value!=='m³';
   }
 }
 if(modalType==='tariff'){
   const internet=category==='internet';
   const unitField=f.querySelector('[data-field="unit_price_eur"]');
   unitField?.classList.toggle('hidden',internet);
   const unitInput=f.elements.unit_price_eur;
   if(internet&&unitInput){unitInput.value=0;unitInput.required=false;}
   else if(unitInput)unitInput.required=true;
   const fixed=f.elements.recurring_cost_mode?.value==='fixed_monthly';
   f.querySelector('[data-field="recurring_distribution"]')?.classList.toggle('hidden',!fixed);
   const gas=category==='gas';
   $('gasTariffHint')?.classList.toggle('hidden',!gas);
   for(const key of ['gas_calorific_kwh_m3','gas_condition_factor']){
     const fieldNode=f.querySelector('[data-field="'+key+'"]');
     fieldNode?.classList.toggle('hidden',!gas);
     f.elements[key].required=gas;
   }
 }
 if(modalType==='invoice'){
   const isMeter=f.elements.distribution?.value==='meter',custom=f.elements.distribution?.value==='custom';
   const ck=f.querySelector('[data-field="common_key"]');
   if(ck)ck.classList.toggle('hidden',!isMeter);
   $('customWeights')?.classList.toggle('hidden',!custom);
   const gas=category==='gas',gasNode=f.querySelector('[data-field="gas_tariff_id"]');
   gasNode?.classList.toggle('hidden',!gas);
   f.elements.gas_tariff_id.required=gas&&isMeter&&!f.elements.household_id?.value;
   if(!gas)f.elements.gas_tariff_id.value='';
 }
}
async function formSubmit(evt){evt.preventDefault();let data={};const form=$('entryForm');const fd=new FormData(form);for(const [k,v] of fd.entries())if(k!=='attachment'&&!k.startsWith('weight_'))data[k]=v;
 if(modalType==='meter'&&data.role==='main')data.household_id=null;
 if(modalType==='invoice'){
   data.custom_weights={};for(const [k,v] of fd.entries())if(k.startsWith('weight_'))data.custom_weights[k.slice(7)]=v;
   const file=fd.get('attachment');if(file&&file.size){if(file.size>5*1024*1024){notify('Die PDF-Datei darf maximal 5 MB groß sein.',true);return;}if(!file.name.toLowerCase().endsWith('.pdf')){notify('Nur PDF-Dateien sind erlaubt.',true);return;}
     const buffer=await file.arrayBuffer();const bytes=new Uint8Array(buffer);let binary='';for(let offset=0;offset<bytes.length;offset+=8192)binary+=String.fromCharCode(...bytes.slice(offset,offset+8192));data.attachment={name:file.name,base64:btoa(binary)};
   }
 }
 const route={household:'households',household_change:'household-changes',meter:'meters',reading:'readings',tariff:'tariffs',invoice:'invoices',payment:'payments',standing_order:'standing-orders',provider_installment:'provider-installments'}[modalType];
 try{await api(`/api/${route}${editingID?'/'+editingID:''}`,{method:editingID?'PATCH':'POST',body:JSON.stringify(data)});$('formDialog').close();notify('Eintrag erfolgreich gespeichert.');await refresh();}catch(e){notify(e.message,true);}
}
async function removeEntry(table,id){const name={household_changes:'Änderung',households:'Haushalt',meters:'Zähler',readings:'Ablesung',tariffs:'Tarif',invoices:'Rechnung',payments:'Zahlung',standing_orders:'Dauerauftrag',provider_installments:'Anbieter-Abschlag'}[table];if(!confirm(['standing_orders','provider_installments'].includes(table)?'Dauerauftrag wirklich entfernen? Dadurch verschwindet der historische Zahlungsplan.':`${name} #${id} wirklich löschen?`))return;
 try{await api(`/api/${table==='household_changes'?'household-changes':table}/${id}`,{method:'DELETE'});notify(`${name} gelöscht.`);await refresh();}catch(e){notify(e.message,true);}}
async function runForecast(){if(view!=='forecast')return;
 const price=$('priceGrowth')?.value||3,cons=$('consumptionGrowth')?.value||0,horizon=Number($('forecastHorizon')?.value||5);
 forecastResult=await api(`/api/forecast?year=${year}&price=${encodeURIComponent(price)}&consumption=${encodeURIComponent(cons)}`);
 const scenarios=forecastResult.scenarios,base=report.totals.cost_cents;
 const peak=Math.max(base,...scenarios.flatMap(s=>s.years.slice(0,horizon).map(y=>y.total_cents)),1);
 const euros=c=>new Intl.NumberFormat('de-DE',{style:'currency',currency:'EUR',maximumFractionDigits:0}).format(c/100);
 // The actual year comes first in grey, so the growth of the basis scenario is visible; every bar carries its value.
 const bar=(label,cents,actual)=>`<div class="bar-column${actual?' actual':''}"><span class="bar-value">${euros(cents)}</span><div class="bar" title="${E(label)}: ${currency(cents)}" style="height:${Math.max(3,Math.round(cents/peak*200))}px"></div><small>${E(label)}</small></div>`;
 const last=horizon-1,lastYear=scenarios[0].years[last].year;
 $('forecastChart').innerHTML=base===0?empty('⌁','Noch keine Basisdaten','Erfasst zuerst Rechnungen für das gewählte Jahr.'):
   `<div class="forecast-bars">${bar(year+' (Ist)',base,true)}${scenarios[1].years.slice(0,horizon).map(d=>bar(String(d.year),d.total_cents)).join('')}</div>`+
   `<p class="chart-caption">Grau: abgerechnete Kosten ${year} · Farbig: Basis-Szenario</p>`+
   `<h3 class="forecast-subhead">Im Jahr ${lastYear}</h3><div class="legend-list">${scenarios.map(s=>`<div class="split-line"><span>${E(s.name)}</span><strong>${currency(s.years[last].total_cents)}</strong></div>`).join('')}</div>`;
 const basis=scenarios.find(s=>s.name==='Basis');
 const byHouse=table(['Haushalt','Basisjahr',...basis.years.slice(0,horizon).map(y=>String(y.year))],report.households.map(h=>tr([`<strong>${E(h.name)}</strong>`,currency(h.cost_cents),...basis.years.slice(0,horizon).map(y=>currency(y.households.find(x=>x.id===h.id)?.cost_cents||0))])));
 const scen=table(['Jahr',...scenarios.map(s=>s.name)],scenarios[0].years.slice(0,horizon).map((y,i)=>tr([`<strong>${y.year}</strong>`,...scenarios.map(s=>currency(s.years[i].total_cents))])));
 $('forecastTable').innerHTML=byHouse+`<h2 style="margin-top:30px">Gesamtszenarien</h2>`+scen;
}
async function restoreData(){const file=$('restoreFile')?.files?.[0];if(!file){notify('Bitte eine Sicherungsdatei auswählen.',true);return;}if(file.size>96*1024*1024){notify('Die JSON-Sicherung überschreitet 96 MiB.',true);return;}
 if(!confirm('ACHTUNG: Alle derzeitigen Daten werden durch die Sicherung ersetzt! Zuvor eigenes Backup heruntergeladen?'))return;
 if(!confirm('Letzte Bestätigung: Datenbank unwiderruflich überschreiben?'))return;
 try{const obj=JSON.parse(await file.text());obj.confirm='RESTORE';await api('/api/restore',{method:'POST',body:JSON.stringify(obj)});notify('Sicherung wiederhergestellt.');await refresh();}catch(e){notify(e.message,true);}}
function register(){
 for(const y of Array.from({length:16},(_,i)=>new Date().getFullYear()-8+i))$('yearPick').add(new Option(y,y));$('yearPick').value=String(year);
 $('yearPick').addEventListener('change',e=>{year=Number(e.target.value);refresh();});
 // Drop zone: show the chosen file name instead of the browser's own file button.
 document.addEventListener('change',e=>{
   if(!e.target.matches?.('.drop-input'))return;
   const name=e.target.closest('.drop-zone')?.querySelector('.drop-name');
   if(name)name.textContent=e.target.files?.[0]?'Ausgewählt: '+e.target.files[0].name:'';
 });
 document.addEventListener('click',async e=>{
   const target=e.target.closest('button,a');if(!target)return;
   if(target.dataset.area){
     for(const button of root.querySelectorAll('.settings-menu button'))
       button.setAttribute('aria-pressed',String(button===target));
     for(const area of root.querySelectorAll('.settings-area'))
       area.hidden=area.id!==target.getAttribute('aria-controls');
     if(target.dataset.area==='routing')root.querySelector('[data-document-routing]:not([hidden])')?.click();
     if(target.dataset.area==='learning')void loadLearning();
     return;
   }
   if(target.dataset.learning){
     await loadLearning(target.dataset.learning==='reload'?null:{enabled:target.dataset.learning==='true'});
     return;
   }
   if(target.dataset.forget){
     if(confirm('Die Beispiele für dieses Muster vergessen? Gespeicherte Regeln, Belege und Zuordnungen bleiben erhalten.'))
       await loadLearning({forget:target.dataset.forget});
     return;
   }
   if(target.dataset.webUpdate){
     const panel=$('webUpdate'),dialog=panel.querySelector('dialog');
     if(target.dataset.webUpdate==='offer'){
       dialog.querySelector('[data-web-update="install"]').dataset.target=target.dataset.target;
       dialog.showModal();
     } else if(target.dataset.webUpdate==='cancel') dialog.close();
     else await installWebUpdate(target.dataset.target);
     return;
   }
   if(target.dataset.mailSuggestion){
     const input=document.querySelector('[data-mail-rule="'+target.dataset.category+'"] [name="keywords"]');
     const words=input.value.split(',').map(word=>word.trim()).filter(Boolean);
     if(words.length>=5){notify('Maximal fünf Schlagwörter pro Kategorie.',true);return;}
     input.value=[...new Set([...words,target.dataset.mailSuggestion])].join(', ');
     notify('Schlagwort übernommen. Mailregeln speichern, um es anzuwenden.');
     return;
   }
   if(target.dataset.paperlessOpen!==undefined){
     $('paperlessDialog').showModal();$('paperlessResults').textContent='Bitte Suchbegriff eingeben.';return;
   }
   if(target.dataset.paperlessChoose){
     selectPaperlessDocument(Number(target.dataset.paperlessChoose),target.dataset.title||'Dokument');return;
   }
   if(target.dataset.paperlessClear!==undefined){clearPaperlessDocument();return;}
   if(target.dataset.reviewAutomation!==undefined){
     const container=$('reviewAutomation');
     target.disabled=true;
     try {
       const automatic=target.dataset.reviewNext==='true';
       const status=await api('/api/review-automation',{method:'PATCH',body:JSON.stringify({
         kind:target.dataset.reviewAutomation,automatic
       })});
       updateReviewAutomation(container,status);
       container.querySelector('[data-review-automation="'+target.dataset.reviewAutomation+'"]')?.focus();
     }catch(error){target.disabled=false;notify(error.message,true);}
     return;
   }
   if(target.dataset.mailTriage!==undefined){
     const status=$('mailTriageStatus');
     if (!status) return;
     target.disabled=true;
     try {
       if (target.dataset.mailTriage==='run') await api('/api/mail-triage',{method:'POST'});
       if (target.dataset.mailTriage==='full') {
         if(!window.confirm('Auch bereits gelesene Mails im Posteingang erneut prüfen?'))return;
         await api('/api/mail-triage?full=1',{method:'POST'});
       }
       if(target.dataset.mailTriage==='rules'){
         await api('/api/mail-triage',{method:'PATCH',body:JSON.stringify({mailRules:selectedMailRules()})});
         notify('Mailregeln gespeichert.');
       }
       const state=target.dataset.mailTriage==='inbox'?await api('/api/mail-triage',{
         method:'PATCH',body:JSON.stringify({inboxCleanup:target.getAttribute('aria-pressed')!=='true'})
       }):await api('/api/mail-triage');
       renderMailTriage(state,status);
     } catch (error) {status.textContent=error.message;}
     finally {target.disabled=false;}
     return;
   }
   if(target.dataset.paperlessStatus!==undefined){
     try{const data=await api('/api/paperless/status');
       $('paperlessStatus').textContent=data.verified?'Paperless ist nach bestandenem Privatzugriffstest freigegeben.':
         data.configured?'Paperless konfiguriert, aber noch GESPERRT: Zuerst den Privatzugriffstest mit einer bekannten vertraulichen Dokument-ID durchführen.':
         'Noch nicht eingerichtet. Benötigt URL, technischen API-Token, HOM-Freigabe-Tag-ID und erlaubte Kategorien in der NAS-.env.';}
     catch(error){notify(error.message,true);}return;
   }
   if(target.dataset.userEdit){editUser(Number(target.dataset.userEdit));return;}
   if(target.dataset.userNew!==undefined){newUserForm();return;}
   if(target.dataset.postFilter){
     postBatch=null;postAiReturn=false;postMode='overview';postFilter=target.dataset.postFilter;postPage=1;
     go('post');return;
   }
   if(target.dataset.settingsArea){if(target.hasAttribute('data-focus-update'))focusWebUpdate=true;menu.destination=target.dataset.settingsArea;go('settings');return;}
   if(target.dataset.nav){go(target.dataset.nav);return;}
   if(target.dataset.add){openModal(target.dataset.add,{meter_id:target.dataset.meter,household_id:target.dataset.household});return;}
   if(target.dataset.del){await removeEntry(target.dataset.del,Number(target.dataset.id));return;}
   if(target.dataset.edit){
     const tbl={household:'households',meter:'meters',reading:'readings',tariff:'tariffs',invoice:'invoices',payment:'payments'}[target.dataset.edit];
     const existing=db[tbl].find(x=>x.id===Number(target.dataset.id));
     if(existing)openModal(target.dataset.edit,existing,existing.id);return;
   }
   if(target.dataset.print){window.print();return;}
   if(target.dataset.runForecast){runForecast().catch(err=>notify(err.message,true));return;}
   if(target.dataset.restore!==undefined){await restoreData();return;}
   if(target.dataset.demo!==undefined){if(confirm('Nur fiktive Beispieldaten laden? Dies ist nur möglich, wenn die Datenbank noch leer ist.'))try{await api('/api/demo',{method:'POST',body:'{}'});notify('Demodaten für 2026 geladen.');year=2026;$('yearPick').value='2026';await refresh();}catch(e){notify(e.message,true);}return;}
 });
 document.addEventListener('click',event=>{
   const button=event.target.closest('[data-document-routing]');
   if(!button||button.disabled)return;
   button.disabled=true;
   button.textContent='Zuordnung wird geladen …';
   openDocumentRouting().then(()=>{button.hidden=true;}).catch(error=>{
     button.disabled=false;
     button.textContent='Erneut laden';
     notify(error.message,true);
   });
 });
 document.addEventListener('submit',async event=>{
   const form=event.target;
   const formId=form.getAttribute('id');
   if(!['manageUserForm','houseSettingsForm','changePasswordForm','paperlessSearchForm','paperlessPrivacyForm'].includes(formId))return;
   event.preventDefault();
   try{
     if(formId==='paperlessSearchForm')await loadPaperlessResults();
     else if(formId==='paperlessPrivacyForm')await verifyPaperlessPermissions(form);
     else if(formId==='manageUserForm')await saveManagedUser(form);
     else if(formId==='houseSettingsForm')await submitHouseSettings(form);
     else await submitOwnPassword(form);
   }catch(error){notify(error.message,true);}
 });
 $('formFields').addEventListener('change',event=>{
   if(modalType==='tariff'&&event.target.name==='kind'){
     const isInternet=event.target.value==='internet';
     if($('entryForm').elements.billing_frequency)
       $('entryForm').elements.billing_frequency.value=isInternet?'monthly':'annual';
     if($('entryForm').elements.recurring_cost_mode)
       $('entryForm').elements.recurring_cost_mode.value=isInternet?'fixed_monthly':'invoice';
   }
   updateModalFields();
 });
 $('entryForm').addEventListener('submit',formSubmit);
 $('closeModal').addEventListener('click',()=>$('formDialog').close());$('cancelModal').addEventListener('click',()=>$('formDialog').close());
 $('paperlessClose').addEventListener('click',()=>$('paperlessDialog').close());

}
register();refresh();
