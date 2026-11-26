'use strict';

const postSections={
  open:'Offene Aufgaben',payments:'Offene Zahlungen',deadlines:'Fristen',
  new:'Neue Dokumente',review:'Prüfbedarf',done:'Erledigte Vorgänge',all:'Alle Dokumente'
};
const postReview={
  queued:'Wartet auf KI-Prüfung',running:'Wird geprüft',passed:'Erfolgreich geprüft',
  manual:'Manuelle Prüfung erforderlich',failed:'Prüfung fehlgeschlagen'
};
const postArchive={present:'In Paperless vorhanden',metadata:'Metadaten vollständig',complete:'Archivierung abgeschlossen'};
const postTaskStatus={open:'Offen',progress:'In Bearbeitung',waiting:'Wartet auf Rückmeldung',done:'Erledigt'};
const postPriority={low:'Niedrig',normal:'Normal',high:'Hoch'};
const postTypes={
  general:'Allgemeine Prüfanweisung',invoice:'Rechnung',contract:'Vertrag',insurance:'Versicherung',
  authority:'Behördenpost',reminder:'Mahnung',correspondence:'Korrespondenz',information:'Informationsschreiben',other:'Sonstiges'
};
const postEvents={
  discovered:'Dokument erfasst',queued_change:'Änderung erkannt',started:'Prüfung gestartet',
  manual:'Manuelle Prüfung erforderlich',passed:'KI-Prüfung abgeschlossen',retry:'Wiederholung geplant',
  failed:'Prüfung fehlgeschlagen',task_upsert:'Aufgabe angelegt oder aktualisiert',access_removed:'Archivfreigabe entzogen',
  unchanged:'Analyse weiterhin gültig',manual_retry:'Erneute Prüfung angefordert',manual_approved:'Prüfung manuell bestätigt',
  payment_confirmed:'Zahlung manuell bestätigt',payment_edited:'Zahlungsdaten erfasst',task_created:'Aufgabe angelegt',task_edited:'Aufgabe bearbeitet'
};
const postKinds={pay:'Zahlung',cancel:'Kündigung',review:'Bescheidprüfung',reply:'Antwort',monitor:'Frist',submit:'Unterlagen',other:'Sonstige Aufgabe'};
let postFilter='open',postPage=1,postId=null,postMode='overview',postRequest=0,postPoll=null;

function closePost(){
  clearTimeout(postPoll);
  postRequest++;
}
function postButton(label,command,value='',style='secondary'){
  return '<button type="button" class="btn '+style+' small" data-post-command="'+command+'" data-post-value="'+E(value)+'">'+E(label)+'</button>';
}
function postOptions(choices,selected){
  return optionHTML(Object.entries(choices).map(([value,label])=>({value,label})),selected);
}
function postMoney(payment){
  return new Intl.NumberFormat('de-DE',{style:'currency',currency:payment.currency}).format(payment.amount_cents/100);
}
function postTime(value){
  if (!value) return '–';
  const parsed=new Date(value.includes('T')?value:value.replace(' ','T')+'Z');
  return parsed.toLocaleString('de-DE',{timeZone:'Europe/Berlin',dateStyle:'short',timeStyle:'short'});
}
function postStatusText(state){
  if (!state.enabled) return 'Der automatische Dokumentenworkflow ist ausgeschaltet.';
  if (!state.configured) return 'Für den Dokumentenposteingang fehlt die Paperless-Konfiguration oder das Posteingangs-Tag.';
  if (!state.approved) return 'Die Paperless-Freigabe fehlt. Führt den Privatzugriffstest in den Hauseinstellungen durch.';
  if (!state.garlic_ready) return 'Für Garlic fehlen Serveradresse, Schlüssel oder gültige Modelleinstellungen.';
  if (state.error) return state.error;
  if (state.running) return 'Paperless wird abgeglichen oder Garlic prüft Dokumente.';
  return 'Letzter Abgleich: '+postTime(state.last_sync);
}
function postRelevantTasks(item){
  if (postFilter==='open') return item.tasks.filter(task=>task.status!=='done');
  if (postFilter==='deadlines') return item.tasks.filter(task=>task.status!=='done'&&task.due);
  if (postFilter==='done') return item.tasks.filter(task=>task.status==='done');
  return item.tasks;
}
function postDue(due,today){
  return due&&due<today?'<span class="overdue-text">'+dateDE(due)+'</span>':dateDE(due);
}
function postOverview(model){
  const {state,counts,items,today,total}=model;
  const configured=state.enabled&&state.configured&&state.approved;
  const actions=configured
    ?postButton('Prüfanweisungen','prompts')+(state.garlic_ready?postButton('Jetzt abgleichen','sync','','primary'):'')
    :'';
  const tabs=Object.entries(postSections).map(([key,label])=>
    '<button class="post-tab" type="button" aria-pressed="'+(key===postFilter)+'" data-post-command="filter" data-post-value="'+key+'">'+
    E(label)+' <span>'+Number(counts[key]||0)+'</span></button>').join('');
  const rows=items.map(item=>{
    const tasks=postRelevantTasks(item);
    const open=tasks.length?tasks.map(task=>'<div class="post-task-label"><strong>'+E(task.title)+'</strong> '+
      badge(postTaskStatus[task.status],task.status==='done'?'neutral':'')+
      (task.due?' <span class="muted tiny">'+postDue(task.due,today)+'</span>':'')+'</div>').join(''):
      item.review==='passed'&&!item.tasks.length?'Kein Handlungsbedarf':'–';
    return tr([
      '<strong>'+E(item.title)+'</strong><div class="muted tiny">'+E(postTypes[item.analysis?.type]||'')+'</div>',
      badge(postReview[item.review],['manual','failed'].includes(item.review)?'warn':'neutral'),
      open,
      item.payment&&!item.paid_at&&item.review==='passed'?'<strong>'+E(postMoney(item.payment))+'</strong><div class="tiny muted">'+postDue(item.payment.due,today)+'</div>':'–',
      postButton('Öffnen','open',item.id)
    ]);
  });
  const pages=Math.max(1,Math.ceil(total/25));
  const pager=pages>1?'<div class="post-pager">'+(postPage>1?postButton('Zurück','page',postPage-1):'')+
    '<span>Seite '+postPage+' von '+pages+'</span>'+(postPage<pages?postButton('Weiter','page',postPage+1):'')+'</div>':'';
  return page('Dokumente & Aufgaben','Posteingang, offene Vorgänge und Fristen.',actions)+
    '<div class="post-health card"><div><strong>KI-Verarbeitung</strong><div class="muted">'+E(postStatusText(state))+'</div></div>'+
    (state.garlic_ready?badge(state.model,'neutral'):'')+'</div>'+
    (configured?'<nav class="post-tabs" aria-label="Posteingangsfilter">'+tabs+'</nav><section class="card post-table">'+
      table(['Dokument','Prüfung','Vorgänge','Zahlung / Fälligkeit',''],rows,empty('◇','Hier ist alles frei','In dieser Ansicht liegen keine Einträge vor.'))+
      pager+'</section>':'');
}
function postTaskForm(task){
  const id=task?.id||'';
  return '<form data-post-form="task" data-post-task="'+id+'" class="post-form">'+
    '<label>Titel<input name="title" required maxlength="140" value="'+E(task?.title)+'"></label>'+
    '<label>Status<select name="status">'+postOptions(postTaskStatus,task?.status||'open')+'</select></label>'+
    '<label>Priorität<select name="priority">'+postOptions(postPriority,task?.priority||'normal')+'</select></label>'+
    '<label>Frist<input name="due" type="date" value="'+E(task?.due)+'"></label>'+
    '<label class="post-wide">Beschreibung<textarea name="description" maxlength="1000">'+E(task?.description)+'</textarea></label>'+
    '<div class="post-wide"><button class="btn primary small">Aufgabe speichern</button></div></form>';
}
function postPaymentForm(doc){
  const value=doc.payment;
  return '<form class="post-form" data-post-form="payment">'+
    '<label>Betrag<input name="amount" required type="number" step="0.01" min="0.01" max="1000000000" value="'+
    (value?(value.amount_cents/100).toFixed(2):'')+'"></label>'+
    '<label>Währung<select name="currency">'+postOptions({EUR:'EUR',USD:'USD',CHF:'CHF',GBP:'GBP'},value?.currency||'EUR')+'</select></label>'+
    '<label>Zahlungsempfänger<input name="recipient" required maxlength="180" value="'+E(value?.recipient||doc.analysis?.payment_recipient)+'"></label>'+
    '<label>Rechnungsnummer<input name="invoice_number" maxlength="180" value="'+E(value?.invoice_number||doc.analysis?.invoice_number)+'"></label>'+
    '<label>Rechnungsdatum<input name="invoice_date" type="date" value="'+E(doc.analysis?.invoice_date)+'"></label>'+
    '<label>Fälligkeit<input name="due" type="date" value="'+E(value?.due)+'"></label>'+
    '<div class="post-wide"><button class="btn primary small">Zahlungsdaten bestätigen</button></div></form>';
}
function postDetail(doc){
  const info=doc.analysis||{};
  const changeable=!['queued','running'].includes(doc.review);
  const payment=doc.payment;
  const active=doc.tasks.filter(task=>task.status!=='done');
  const taskState=active.length?(active.some(task=>task.status==='progress')?'In Bearbeitung':
    active.some(task=>task.status==='open')?'Offen':'Wartet auf Rückmeldung'):
    doc.tasks.length?'Erledigt':doc.review==='passed'?'Kein Handlungsbedarf':'Noch zu klären';
  const fields=[
    ['Dokumentenart',postTypes[info.type]],['Absender',info.sender],['Empfänger',info.recipient],
    ['Rechnungsnummer',info.invoice_number],['Rechnungsdatum',info.invoice_date?dateDE(info.invoice_date):null],
    ['Zahlungsempfänger',payment?.recipient||info.payment_recipient],['Zahlbetrag',payment?postMoney(payment):null],
    ['Fälligkeit',payment?.due?dateDE(payment.due):null],['Bezahlt am',doc.paid_at?postTime(doc.paid_at):null]
  ];
  const history=doc.history.map(entry=>tr([E(postTime(entry.at)),E(entry.actor),E(postEvents[entry.event]||entry.event),
    E(entry.event==='task_upsert'?postKinds[entry.detail]:entry.detail)])).join('');
  const actions=postButton('Zur Übersicht','back')+
    '<a class="btn primary small" href="'+E(doc.url)+'" target="_blank" rel="noopener noreferrer">Original in Paperless ↗</a>';
  return page(E(doc.title),'Paperless-Dokument '+doc.id,actions)+
    '<div class="post-status-grid">'+[['Dokumentenprüfung',postReview[doc.review]],['Vorgang',taskState],['Archiv',postArchive[doc.archive]]]
      .map(([label,text])=>'<div class="card"><div class="muted tiny">'+E(label)+'</div><strong>'+E(text)+'</strong></div>').join('')+
    '</div><div class="dashboard-grid"><section class="card"><h2>Dokumentenprüfung</h2>'+
      (doc.issue?'<p class="notice error">'+E(doc.issue)+'</p>':'')+
      (info.summary?'<p>'+E(info.summary)+'</p>':'')+
      (info.review_note?'<p class="muted">'+E(info.review_note)+'</p>':'')+
      '<dl class="post-fields">'+fields.filter(([,value])=>value).map(([label,value])=>'<dt>'+E(label)+'</dt><dd>'+E(value)+'</dd>').join('')+'</dl>'+
      '<div class="post-actions">'+(doc.review!=='running'?postButton('Erneut prüfen','retry'):'')+
      (changeable&&doc.review!=='passed'?postButton('Prüfung bestätigen','approve'):'')+
      (payment&&!doc.paid_at&&doc.review==='passed'?postButton('Als bezahlt markieren','paid','','primary'):'')+'</div>'+
      (changeable&&!doc.paid_at?'<details class="post-details"><summary>Zahlungsdaten bearbeiten</summary>'+postPaymentForm(doc)+'</details>':'')+
    '</section><section class="card"><h2>Aufgaben</h2>'+
      doc.tasks.map(task=>'<details class="post-details"><summary>'+E(task.title)+' '+badge(postTaskStatus[task.status],'neutral')+
        (task.due?' <span class="muted tiny">'+dateDE(task.due)+'</span>':'')+'</summary>'+postTaskForm(task)+'</details>').join('')+
      '<details class="post-details"><summary>Aufgabe anlegen</summary>'+postTaskForm()+'</details></section></div>'+
    '<section class="card post-history"><h2>Bearbeitungshistorie</h2>'+
    table(['Zeitpunkt','Bearbeitet von','Änderung','Details'],history?[history]:[],empty('◇','Noch keine Änderungen',''))+'</section>';
}
function postPrompts(prompts){
  return page('Prüfanweisungen','Bearbeitet die Systemanweisungen für die einzelnen Dokumentenarten.',postButton('Zur Übersicht','back'))+
    '<section class="card"><form class="post-form" data-post-form="prompts">'+Object.keys(prompts).map(key=>
      '<label>'+E(postTypes[key])+'<textarea required maxlength="500" name="'+key+'">'+E(prompts[key])+'</textarea></label>').join('')+
      '<div class="post-wide"><button class="btn primary">Prüfanweisungen speichern</button></div></form></section>';
}
async function renderPost(loading=true){
  clearTimeout(postPoll);
  const request=++postRequest;
  if (loading) root.innerHTML='<div class="loading">Dokumente & Aufgaben werden geladen …</div>';
  try {
    const model=await api(postMode==='prompts'?'/api/post/prompts':postMode==='detail'
      ?'/api/post/documents/'+postId:'/api/post?filter='+postFilter+'&page='+postPage);
    if (view!=='post'||request!==postRequest) return;
    // Avoid losing keyboard focus during a background refresh.
    if (loading||!root.contains(document.activeElement)) {
      root.innerHTML=postMode==='prompts'?postPrompts(model):postMode==='detail'?postDetail(model):postOverview(model);
    }
    if (postMode==='overview') postPoll=setTimeout(()=>renderPost(false),12000);
  } catch (err) {
    if (view!=='post'||request!==postRequest) return;
    root.innerHTML='<div class="notice error">'+E(err.message)+'</div>'+postButton('Zur Übersicht','back');
  }
}
async function postChange(change){
  await api('/api/post/documents/'+postId,{method:'PATCH',body:JSON.stringify(change)});
  notify('Änderung gespeichert.');
}
document.addEventListener('click',async event=>{
  const button=event.target.closest('[data-post-command]');
  if (!button||view!=='post'||button.disabled) return;
  const {postCommand:command,postValue:value}=button.dataset;
  button.disabled=true;
  try {
    if (command==='filter') {postFilter=value;postPage=1;}
    if (command==='page') postPage=Number(value);
    if (command==='open') {postId=Number(value);postMode='detail';}
    if (command==='back') postMode='overview';
    if (command==='prompts') postMode='prompts';
    if (command==='sync') {
      await api('/api/post/sync',{method:'POST'});
      notify('Abgleich gestartet.');
    }
    if (['retry','approve','paid'].includes(command)) {
      if (command==='paid'&&!confirm('Ist dieser Betrag tatsächlich bereits bezahlt?')) return;
      if (command==='approve'&&!confirm('Habt Ihr das Original geprüft und erforderliche Aufgaben erfasst? Unsichere Zahlungsdaten werden verworfen.')) return;
      await postChange({action:command});
    }
    await renderPost();
  } catch (err) { notify(err.message,true); }
  finally { button.disabled=false; }
});
document.addEventListener('submit',async event=>{
  const form=event.target;
  const kind=form.dataset.postForm;
  if (!kind||view!=='post') return;
  event.preventDefault();
  const button=form.querySelector('button');
  if (button.disabled) return;
  button.disabled=true;
  try {
    const values=Object.fromEntries(new FormData(form));
    if (kind==='prompts') {
      await api('/api/post/prompts',{method:'PATCH',body:JSON.stringify(values)});
      notify('Prüfanweisungen gespeichert.');
    }
    if (kind==='task') await postChange({...values,action:'task',task_id:form.dataset.postTask?Number(form.dataset.postTask):undefined});
    if (kind==='payment') {
      if (!confirm('Habt Ihr Betrag, Empfänger und Fälligkeit im Original geprüft?')) return;
      await postChange({...values,action:'payment',amount_cents:Math.round(Number(values.amount)*100)});
    }
    await renderPost();
  } catch (err) { notify(err.message,true); }
  finally { button.disabled=false; }
});
