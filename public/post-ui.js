'use strict';

const postSections={
  human:'Prüfstapel',actionable:'Zu bearbeiten',
  open:'Offene Aufgaben',payments:'Offene Zahlungen',deadlines:'Fristen',cancellations:'Kündigung prüfen',
  technical:'Technische Fehler',history:'Altbestand bezahlt',new:'Neue Dokumente',review:'Prüfbedarf',done:'Erledigte Vorgänge',irrelevant:'Nicht relevant',all:'Alle Dokumente'
};
const postReview={
  queued:'Wartet auf KI-Prüfung',running:'Wird geprüft',passed:'Erfolgreich geprüft',
  manual:'Manuelle Prüfung erforderlich',failed:'Technisch ungeprüft'
};
const postArchive={present:'In Paperless vorhanden',metadata:'Metadaten vollständig',complete:'Datei und Metadaten vorhanden'};
const postTaskStatus={open:'Offen',progress:'In Bearbeitung',waiting:'Wartet auf Rückmeldung',done:'Erledigt'};
const postPriority={low:'Niedrig',normal:'Normal',high:'Hoch'};
const postTypes={
  general:'Allgemeine Prüfanweisung',invoice:'Rechnung',contract:'Vertrag',insurance:'Versicherung',
  authority:'Behördenpost',reminder:'Mahnung',correspondence:'Korrespondenz',information:'Informationsschreiben',other:'Sonstiges'
};
const postEvents={
  local_review:'Lokal geprüft',expense_booked:'Ausgabe gebucht',expense_review:'Buchung prüfen',
  review_decision:'Prüfentscheidung',review_metadata:'Paperless-Rückschreibung',title_updated:'Paperless-Titel aktualisiert',title_skipped:'Paperless-Titel beibehalten',proposal_discarded:'Vorschlag verworfen',
  discovered:'Dokument erfasst',queued_change:'Änderung erkannt',started:'Prüfung gestartet',
  manual:'Manuelle Prüfung erforderlich',passed:'KI-Prüfung abgeschlossen',retry:'Wiederholung geplant',
  failed:'Technisch ungeprüft',task_upsert:'Aufgabe angelegt oder aktualisiert',access_removed:'Archivfreigabe entzogen',
  mail_send:'E-Mail-Versand',unchanged:'Analyse weiterhin gültig',manual_retry:'Erneute Prüfung angefordert',manual_approved:'Prüfung manuell bestätigt',
  payment_confirmed:'Zahlung manuell bestätigt',payment_edited:'Zahlungsdaten erfasst',task_created:'Aufgabe angelegt',task_edited:'Aufgabe bearbeitet',
  marked_irrelevant:'Als nicht relevant markiert',paperless_trashed:'In den Paperless-Papierkorb verschoben',paperless_restored:'Aus dem Paperless-Papierkorb zurückgeholt',paperless_trash_skipped:'Bleibt in Paperless',learned_irrelevant:'Automatisch als nicht relevant erkannt',marked_relevant:'Wieder als relevant markiert'
};
const postIrrelevant={foreign:'Nicht für dieses Haus',info:'Nur Information oder AGB',content:'Kein wichtiger Inhalt (KI)'};
const postKinds={pay:'Zahlung',repair:'Reparaturanfrage',cancel:'Kündigung',review:'Bescheidprüfung',reply:'Rückfrage oder Antwort',monitor:'Wiedervorlage',submit:'Unterlagen',other:'Sonstige Aufgabe'};
let postFilter='actionable',postPage=1,postId=null,postMode='overview',postRequest=0,postPoll=null;

const postDecisions={archive:'Geprüft und archivieren',none:'Geprüft und nicht weiterbearbeiten',tasks:'Geprüft und Folgeaufgaben anlegen'};
const postSelections=new Map();
let postBatch=null,postBusy=false,postMailTask=null,postAiPage=1,postAiReturn=false,postHuman=false;
let postBadgeTimer,postBadgeRequest=0;
function updatePostBadge(count){
  const badge=$('navPostCount');
  badge.hidden=!count;
  badge.textContent=count?number(count):'';
  $('navPost').setAttribute('aria-label',count?'Posteingang · '+number(count)+' zu bearbeiten':'Posteingang');
}
async function refreshPostBadge(){
  clearTimeout(postBadgeTimer);
  const request=++postBadgeRequest;
  if (!isAdmin()) return;
  try {
    const {count}=await api('/api/post/actionable-count');
    if (request!==postBadgeRequest) return;
    updatePostBadge(count);
  } catch {
    if (request!==postBadgeRequest) return;
    updatePostBadge(0);
  }
  postBadgeTimer=setTimeout(refreshPostBadge,12000);
}

async function renderMemberTasks(){
  root.innerHTML=page('Meine Aufgaben','Aufgaben zu Dokumenten mit dem Paperless-Tag „'+E(account.username)+'“.')+
    '<section class="card" id="memberTasks" aria-live="polite">Aufgaben werden geladen.</section>';
  const panel=$('memberTasks');
  try{
    const {tasks}=await api('/api/my-tasks');
    panel.innerHTML=table(['Aufgabe','Fällig am','Priorität','Status'],tasks.map(task=>tr([
      '<strong>'+E(task.title)+'</strong><div>'+E(task.description)+'</div>',
      E(dateDE(task.due)),E(postPriority[task.priority]),E(postTaskStatus[task.status])
    ])),empty('✓','Keine Aufgaben','Für diesen Benutzernamen sind keine Aufgaben freigegeben.'));
  }catch(err){panel.textContent=err.message;}
}

function closePost(){
  clearTimeout(postPoll);
  postRequest++;
  if (postBatch) {
    postBatch=null;
    postMode='overview';
  }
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
  if (state.running) return 'Paperless-Abgleich läuft.';
  return 'Letzter Abgleich: '+postTime(state.last_sync);
}
function postJobLabel(kind){
  return {gmail:'Gmail-Werbeprüfung',document:'Paperless-Dokument',draft:'KI-Mailentwurf'}[kind]||'KI-Auftrag';
}
function postActivityCard(state){
  const active=state.activity?.active;
  const jobs=state.preview|| (active?[{...active,status:'running'}]:[]);
  return '<section class="card post-job-card"><div class="card-head"><div><h2>KI-Verarbeitung</h2><p>'+
    E(state.model||'')+' · '+E(postStatusText(state))+'</p></div>'+
    '<button type="button" class="btn secondary small" data-nav="ki">Warteschlange öffnen</button></div>'+
    postJobTable(jobs.slice(0,jobs[0]?.status==='running'?4:3))+'</section>';
}
const jobStates={running:'Läuft',waiting:'Wartet',retry:'Wiederholung geplant',done:'Abgeschlossen',failed:'Fehlgeschlagen'};
function postJobTable(jobs){
  const headers=['Auftrag','Fortschritt','Gesamtdauer','Token/s · HOM berechnet','Token/s · Garlic-Generierung'];
  return table(headers,jobs.map(job=>{
    const section=job.section;
    const finished=job.status==='done';
    const percent=section&&(job.status==='running'||finished)
      ?Math.floor(100*(section.number-(finished?0:1))/section.total)
      :finished?100:null;
    const elapsed=job.duration_ms?? (job.started_at?Date.now()-job.started_at:null);
    const seconds=elapsed===null?null:Math.max(0,Math.floor(elapsed/1000));
    const runtime=seconds===null?'–':seconds<60?seconds+' s':Math.floor(seconds/60)+' min '+seconds%60+' s';
    const requestRate=job.request_tokens_per_second??(job.rate_source==='request'?job.tokens_per_second:null);
    const generationRate=job.generation_tokens_per_second??(job.rate_source==='server'?job.tokens_per_second:null);
    return tr([
      '<strong>'+E(job.title||postJobLabel(job.kind))+'</strong><div class="muted tiny">'+
        E((job.kind==='document'?postTypes[job.type]||'Dokumenttyp offen':'Gmail')+' · '+jobStates[job.status])+'</div>'+
        (job.error?'<div class="tiny">'+E(job.error)+'</div>':''),
      (percent===null?'–':percent+' %')+(section?'<div class="muted tiny">Abschnitt '+Number(section.number)+' von '+Number(section.total)+'</div>':''),
      E(job.status==='retry'?postTime(new Date(job.retry_at).toISOString()):runtime),
      requestRate==null?'–':'<span title="Antwort-Tokens geteilt durch die Dauer der gesamten Garlic-Anfrage">'+E(number(requestRate))+'</span>',
      generationRate==null?'–':E(number(generationRate))
    ],headers);
  }),'<p class="muted">Keine Aufträge in dieser Ansicht.</p>');
}

let kiFilter='all',kiPage=1;
function renderKiQueue(){
  root.innerHTML=page('KI-Warteschlange','Aktiver Auftrag, wartende Aufträge und letzte Ergebnisse.')+
    '<section class="card post-job-card"><label>Auftragstyp <select id="kiFilter">'+
    postOptions({all:'Alle Aufträge',gmail:'Gmail-Werbeprüfung',document:'Alle Dokumente',unknown:'Dokumenttyp offen',
      ...Object.fromEntries(Object.entries(postTypes).filter(([key])=>key!=='general'))},kiFilter)+'</select></label>'+
    '<div id="kiQueueRows"></div></section>';
  const target=$('kiQueueRows');
  $('kiFilter').addEventListener('change',event=>{
    kiFilter=event.target.value;
    kiPage=1;
    render();
    $('kiFilter').focus();
  });
  target.addEventListener('click',event=>{
    const button=event.target.closest('[data-ki-page]');
    if (!button) return;
    kiPage=Number(button.dataset.kiPage);
    render();
  });
  pollKiQueue(target);
}
async function pollKiQueue(target){
  try{
    const result=await api('/api/post/queue?filter='+encodeURIComponent(kiFilter)+'&page='+kiPage);
    if (!target.isConnected) return;
    const pages=Math.max(1,Math.ceil(result.total/result.page_size));
    if(kiPage>pages){kiPage=pages;return pollKiQueue(target);}
    const pageButton=(label,targetPage)=>'<button type="button" class="btn secondary small" data-ki-page="'+targetPage+'">'+label+'</button>';
    const progress=result.progress;
    const progressText=progress&&kiFilter!=='gmail'?'<div role="status"><h2>Dokumentenabgleich</h2><p>'+
      (result.automatic?'Automatische Prüfung aktiv. ':'Automatische Prüfung pausiert. ')+
      E(result.running?progress.stage:'Wartet auf den nächsten Abgleich')+'</p><p>'+Number(progress.checked)+' Dokumente abgeglichen · '+Number(progress.reused)+
      ' vorhandene Prüfergebnisse übernommen · '+Number(progress.analyzed)+' neue Prüfungen abgeschlossen.</p>'+
      '<p class="muted tiny">Zählung ab diesem Update. Übernommene Ergebnisse benötigen keine erneute KI-Anfrage. '+
      (progress.updated_at?'Letzte Verarbeitung: '+E(new Date(progress.updated_at).toLocaleString('de-DE')):'')+'</p></div>':'';
    target.innerHTML=(result.timing&&kiFilter!=='gmail'?'<div class="smart-box"><h2>Dokumente insgesamt</h2>'+smartTiming(result.timing,true)+'</div>':'')+progressText+'<h2>Warteschlange ('+Number(result.total)+')</h2>'+postJobTable(result.items)+
      '<div class="post-pager">'+(kiPage>1?pageButton('Zurück',kiPage-1):'')+
      '<span>Seite '+kiPage+' von '+pages+'</span>'+(kiPage<pages?pageButton('Weiter',kiPage+1):'')+'</div>'+
      '<h2>Letzte KI-Anfragen</h2><p class="muted tiny">Token/s stammen aus der Modellantwort oder dem Durchschnitt der abgeschlossenen Anfrage.</p>'+
      postJobTable(result.recent);
  }catch{
    if(target.isConnected) target.textContent='KI-Warteschlange zurzeit nicht abrufbar.';
  }
  if(target.isConnected) postPoll=setTimeout(()=>pollKiQueue(target),5000);
}
// Overview: only the running job as a progress bar; rates and the full table stay in the queue view.
function postActivityCompact(state){
  const jobs=state.preview||[];
  const job=jobs.find(item=>item.status==='running')||(state.activity?.active?{...state.activity.active,status:'running'}:null);
  const waiting=Number(state.activity?.waiting??jobs.filter(item=>item.status==='waiting').length);
  let body='<p class="muted tiny">Gerade läuft kein KI-Auftrag.</p>';
  if (job) {
    const section=job.section;
    const percent=section?Math.floor(100*(section.number-1)/section.total):null;
    const elapsed=job.duration_ms??(job.started_at?Date.now()-job.started_at:null);
    const seconds=elapsed===null?null:Math.max(0,Math.floor(elapsed/1000));
    const runtime=seconds===null?null:seconds<60?seconds+' s':Math.floor(seconds/60)+' min '+seconds%60+' s';
    const rate=job.generation_tokens_per_second??job.request_tokens_per_second??job.tokens_per_second;
    body='<div class="ki-job"><span class="ic tone-info"><svg class="symbol" aria-hidden="true"><use href="#i-ki"/></svg></span>'+
      '<div class="t"><b>'+E(job.title||postJobLabel(job.kind))+'</b><small>'+
      E((job.kind==='document'?postTypes[job.type]||'Dokumenttyp offen':'Gmail')+(section?' · Abschnitt '+Number(section.number)+' von '+Number(section.total):''))+
      '</small></div></div>'+
      (percent===null?'':'<div class="ki-bar" role="progressbar" aria-valuenow="'+percent+'" aria-valuemin="0" aria-valuemax="100"><i style="width:'+percent+'%"></i></div>')+
      '<div class="ki-meta">'+(percent===null?'':'<span>'+percent+' %</span>')+(runtime?'<span>'+runtime+'</span>':'')+
      (rate==null?'':'<span>'+E(number(rate))+' Token/s</span>')+'</div>';
  }
  return '<section class="card ki-mini"><div class="card-head"><div><h2>KI-Verarbeitung</h2><p>'+E(state.model||'KI')+' · '+E(postStatusText(state))+'</p></div>'+
    '<button type="button" class="btn secondary small" data-nav="ki">Warteschlange →</button></div>'+body+
    (waiting?'<p class="ki-next">Danach: '+number(waiting)+' weitere'+(waiting===1?'r Auftrag':' Aufträge')+'</p>':'')+'</section>';
}
async function pollDashboardActivity(target){
  try {
    const state=await api('/api/post/status');
    if (target.isConnected) target.innerHTML=postActivityCompact(state);
  } catch {
    if (target.isConnected) target.textContent='KI-Status zurzeit nicht abrufbar.';
  }
  if (target.isConnected) postPoll=setTimeout(()=>pollDashboardActivity(target),5000);
}
function postProposalNames(proposals){
  return [...new Set(proposals.map(proposal=>postKinds[proposal.kind]||postKinds.other))].join(', ');
}
// Open AI proposals need one decision: take them over as tasks or confirm there is nothing to do.
// Only then does the document leave "Zu bearbeiten"; in a batch both buttons move on to the next one.
function postProposalCard(doc,changeable){
  const proposals=doc.analysis?.proposals||[];
  if(!changeable||doc.review_control||doc.irrelevant||!proposals.length)return '';
  const next=postBatch?' & weiter':'';
  return '<section class="card post-proposal-card"><h2>Was ist zu tun?</h2>'+
    '<p>Die KI schlägt vor: <strong>'+E(postProposalNames(proposals))+'</strong></p>'+
    '<ul class="post-proposal-list">'+proposals.map(proposal=>'<li><strong>'+E(postKinds[proposal.kind]||postKinds.other)+'</strong>'+
      (proposal.due?' · bis '+dateDE(proposal.due):'')+(proposal.description?'<div class="muted">'+E(proposal.description)+'</div>':'')+'</li>').join('')+'</ul>'+
    '<div class="post-actions">'+postButton('Vorschläge übernehmen'+next,'accept-proposals','','primary')+postButton('Nichts zu tun'+next,'discard-proposals')+'</div>'+
    '<p class="muted tiny">Danach verschwindet das Dokument aus „Zu bearbeiten“. Einzelne Vorschläge kannst du unten unter „Aufgaben“ anpassen.</p></section>';
}
function postRelevantTasks(item){
  if (postFilter==='open'||postFilter==='actionable') return item.tasks.filter(task=>task.status!=='done');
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
    ?((state.human_review?postFilter==='human':postFilter==='actionable')&&total?postButton('Stapelbearbeitung starten','start-batch','','primary'):'')+
      (state.human_review?postButton('KI-Aufgaben','ai')+postButton('Dokumentregeln','rules'):'')+
      (postFilter==='actionable'?postButton('Alte Vorschläge aufräumen','stale-proposals'):'')+
      postButton('Prüfanweisungen','prompts')+
      (state.garlic_ready&&state.last_sync?postButton('Alle Dokumente erneut prüfen','recheck'):'')+
      (state.garlic_ready?postButton('Jetzt abgleichen','sync','','primary'):'')
    :'';
  const tabs=Object.entries(postSections).filter(([key])=>key!=='human'||state.human_review).map(([key,label])=>
    '<button class="post-tab" type="button" aria-pressed="'+(key===postFilter)+'" data-post-command="filter" data-post-value="'+key+'">'+
    E(label)+' <span>'+Number(counts[key]||0)+'</span></button>').join('');
  const headers=['Dokument','Prüfung','Vorgänge','Zahlung / Fälligkeit',''];
  const rows=items.map(item=>{
    const tasks=postRelevantTasks(item);
    const cancellation=item.analysis?.type==='invoice'?null:item.analysis?.cancellation;
    const open=tasks.length?tasks.map(task=>'<div class="post-task-label"><strong>'+E(task.title)+'</strong> '+
      badge(postTaskStatus[task.status],task.status==='done'?'neutral':'')+
      (task.due?' <span class="muted tiny">'+postDue(task.due,today)+'</span>':'')+'</div>').join(''):
      item.analysis?.proposals?.length?'<strong>Vorschlag offen:</strong> '+E(postProposalNames(item.analysis.proposals)):
      item.review==='passed'&&!item.tasks.length?'Kein Handlungsbedarf':'–';
    const marked=item.irrelevant?'<div>'+badge('Nicht relevant · '+(postIrrelevant[item.irrelevant]||'')+(item.trash==='trashed'?' · Papierkorb':''),'neutral')+'</div>':'';
    return tr([
      '<strong>'+E(item.title)+'</strong><div class="muted tiny">'+E(postTypes[item.analysis?.type]||'')+'</div>',
      badge(postReview[item.review],['manual','failed'].includes(item.review)?'warn':'neutral'),
      marked+(item.irrelevant?'':open)+
      (cancellation&&['actionable','cancellations','deadlines','all'].includes(postFilter)
        ?'<div class="post-task-label"><strong>Kündigung prüfen</strong> '+badge(postPriority[cancellation.priority],cancellation.priority==='high'?'warn':'neutral')+
          ' <span class="muted tiny">'+(cancellation.due?postDue(cancellation.due,today):'Termin offen')+'</span></div>':''),
      item.payment&&!item.paid_at&&item.review==='passed'?'<strong>'+E(postMoney(item.payment))+'</strong><div class="tiny muted">'+postDue(item.payment.due,today)+'</div>':
      postPaymentSuggestion(item)?E(postMoney(postPaymentSuggestion(item)))+'<div class="tiny muted">Vorschlag · bitte prüfen</div>':'–',
      postButton('Öffnen','open',item.id)
    ],headers);
  });
  const pages=Math.max(1,Math.ceil(total/25));
  const pager=pages>1?'<div class="post-pager">'+(postPage>1?postButton('Zurück','page',postPage-1):'')+
    '<span>Seite '+postPage+' von '+pages+'</span>'+(postPage<pages?postButton('Weiter','page',postPage+1):'')+'</div>':'';
  return page('Dokumente & Aufgaben',state.readable_archive
    ?'Fristen und Vorgänge für alle Dokumente, die das Paperless-Lesekonto abrufen darf.'
    :'Posteingang, offene Vorgänge und Fristen.',actions)+
    '<div id="postActivity">'+postActivityCard(state)+'</div>'+
    (configured?'<nav class="post-tabs" aria-label="Posteingangsfilter">'+tabs+'</nav><section class="card post-table post-inbox">'+
      table(headers,rows,empty('◇','Hier ist alles frei','In dieser Ansicht liegen keine Einträge vor.'))+
      pager+'</section>':'');
}
function postCancellation(info){
  const cancellation=info.cancellation;
  if (!cancellation||info.type==='invoice') return '';
  const draft='Betreff: Kündigung meines Vertrags [Vertragsnummer]\n\nSehr geehrte Damen und Herren,\n\n'+
    'hiermit kündige ich meinen Vertrag [Vertragsbezeichnung, Vertragsnummer] zum nächstmöglichen Termin. '+
    'Bitte bestätigen Sie mir den Eingang der Kündigung und teilen Sie mir das Vertragsende schriftlich mit.\n\nMit freundlichen Grüßen\n[Name]';
  return '<section class="post-details"><h3>Kündigung prüfen</h3>'+
    badge(postPriority[cancellation.priority],cancellation.priority==='high'?'warn':'neutral')+
    '<p>'+(cancellation.due?'Belegter Kündigungstag: '+E(dateDE(cancellation.due)):'Kündigungstermin offen')+'</p>'+
    '<p>'+E(cancellation.assessment)+'</p>'+
    (cancellation.draft_recommended
      ?'<div class="post-form"><label class="post-wide">E-Mail-Entwurf zur Prüfung<textarea readonly rows="8">'+E(draft)+'</textarea></label></div>'+
        '<p class="muted tiny">Vor Verwendung Vertragsdaten, Empfänger und zulässigen Kündigungsweg prüfen.</p>':'')+
    '</section>';
}
function postTaskForm(task,proposal=false){
  const id=task?.id||'';
  const type=task?.task_type||(Object.hasOwn(postKinds,task?.kind)?task.kind:'other');
  const draft=task?.draft||{};
  return '<form data-post-form="task" data-post-task="'+id+'" data-proposal="'+(proposal?'1':'0')+'" class="post-form">'+
    (proposal?'<input type="hidden" name="task_type" value="'+E(type)+'">':
      '<label>Aufgabenart<select name="task_type">'+postOptions(postKinds,type)+'</select></label>')+
    '<label>Titel<input name="title" required maxlength="140" value="'+E(task?.title)+'"></label>'+
    '<label>Status<select name="status">'+postOptions(postTaskStatus,task?.status||'open')+'</select></label>'+
    '<label>Priorität<select name="priority">'+postOptions(postPriority,task?.priority||'normal')+'</select></label>'+
    '<label>Frist<input name="due" type="date" value="'+E(task?.due)+'"></label>'+
    '<label class="post-wide">Beschreibung<textarea name="description" maxlength="1000">'+E(task?.description)+'</textarea></label>'+
    (id?'':'<fieldset class="post-wide post-correspondence" data-repair-draft'+(type==='repair'?'':' hidden disabled')+'><legend>Korrespondenz</legend>'+
    '<div class="post-correspondence-fields"><p class="post-wide muted tiny">Der E-Mail-Entwurf wird mit der Aufgabe gespeichert.</p>'+
    '<label>Firma oder Ansprechpartner<input name="draft_recipient" maxlength="180" value="'+E(draft.recipient)+'"></label>'+
    '<label>E-Mail-Adresse<input name="draft_email" type="email" maxlength="254" value="'+E(draft.email)+'"></label>'+
    '<label class="post-wide">Betreff<input name="draft_subject" maxlength="180" value="'+E(draft.subject)+'"></label>'+
    '<label class="post-wide">Nachricht<textarea name="draft_text" rows="7" maxlength="6000">'+E(draft.text)+'</textarea></label></div></fieldset>')+
    '<div class="post-wide"><button class="btn primary small">'+(proposal?'Vorschlag freigeben und Aufgabe anlegen':'Aufgabe speichern')+'</button>'+
    (proposal?' '+postButton('Verwerfen','discard_proposal',type):'')+'</div></form>';
}
function postMailPanel(task,doc){
  const draft=task.draft||{}, mail=task.mail||[];
  const contacts=doc.mail_contacts||{options:[]};
  const address=(task.ai?draft.email??contacts.suggested:draft.email||contacts.suggested)||'';
  const contactOptions=contacts.options.map(email=>'<option value="'+E(email)+'"></option>').join('');
  const unread=mail.some(entry=>entry.unread);
  const pending=mail.some(entry=>entry.state==='pending');
  const ready=doc.mail_ready&&task.status!=='done'&&!pending&&(!task.ai||Boolean(draft.text));
  const entries=mail.map(entry=>'<li><div><strong>'+E(entry.direction==='in'?'Empfangen':entry.state==='pending'?'Versandstatus offen':entry.state==='failed'?'Von Gmail abgewiesen':'Gesendet')+
    '</strong> <span class="muted tiny">'+E(postTime(entry.at))+'</span></div><div>'+E(entry.email)+' · '+E(entry.subject)+'</div>'+
    '<p>'+E(entry.body)+'</p>'+(entry.attachment?'<span class="tiny muted">Paperless-Dokument angehängt</span>':'')+
    (ready&&entry.direction==='in'?'<button type="button" class="btn secondary small" data-post-reply="'+entry.id+'" data-email="'+E(entry.email)+
      '" data-subject="'+E(entry.subject)+'">Antworten</button>':'')+'</li>').join('');
  return '<section data-post-mail-panel><form data-post-form="correspondence" data-post-task="'+task.id+'" class="post-form">'+
    '<input type="hidden" name="reply_id" value="'+E(draft.reply_id)+'">'+
    (task.ai?'<input type="hidden" name="draft_revision" value="'+E(task.ai.draft_revision)+'">':'')+
    '<label>Firma oder Ansprechpartner<input name="recipient" maxlength="180" value="'+E(draft.recipient)+'"></label>'+
    '<label>E-Mail-Adresse<input name="email" type="email" maxlength="254" list="post-contacts-'+task.id+'" value="'+E(address)+'">'+
    (address&&!draft.email?'<span class="muted tiny">Vorschlag aus dem Paperless-Beleg</span>':
      contactOptions&&!draft.email?'<span class="muted tiny">Adressen aus dem Beleg stehen zur Auswahl.</span>':'')+'</label>'+
    '<datalist id="post-contacts-'+task.id+'">'+contactOptions+'</datalist>'+
    '<label class="post-wide">Betreff<input name="subject" maxlength="180" value="'+E(draft.subject)+'"></label>'+
    '<label class="post-wide">Nachricht<textarea name="text" rows="7" maxlength="6000">'+E(draft.text)+'</textarea></label>'+
    '<label class="post-wide post-mail-attach"><input name="attachment" type="checkbox"'+(draft.attachment?' checked':'')+'> Paperless-Dokument anhängen</label>'+
    '<div class="post-wide post-actions"><button class="btn secondary small" name="action" value="draft">Entwurf speichern</button>'+
    '<button class="btn primary small" name="action" value="send"'+(ready?'':' disabled')+'>Versand prüfen</button></div></form>'+
    (task.gmail_draft?'<p class="muted tiny">In Gmail gespeichert · <a href="https://mail.google.com/mail/u/0/#drafts" target="_blank" rel="noopener noreferrer">Entwürfe öffnen</a></p>':'')+
    (!doc.mail_ready?'<p class="muted tiny">Gmail ist derzeit nicht eingerichtet. Entwürfe bleiben in HOM.</p>':'')+
    (pending?'<p class="notice info">Versandstatus offen. HOM prüft Gmail, bevor ein neuer Versand möglich ist.</p>':'')+
    (doc.mail_error?'<p class="muted tiny">'+E(doc.mail_error)+'</p>':'')+
    '<div class="post-details"><div class="post-mail-heading"><h3>Verlauf</h3><div class="post-actions">'+
    (doc.mail_ready&&(mail.length||task.gmail_draft)?postButton('Gmail abgleichen','mail_sync',task.id):'')+
    (unread?postButton('Als gelesen markieren','mail_read',task.id):'')+'</div></div>'+
    (entries?'<ol class="post-mail-timeline">'+entries+'</ol>':'<p class="muted">Versand und Antworten erscheinen hier.</p>')+
    (doc.mail_ready?'<details class="post-details"><summary>Gmail-Nachricht zuordnen</summary>'+
      '<form data-post-form="correspondence" data-post-task="'+task.id+'" class="post-form"><label class="post-wide">'+
      'Message-ID aus Gmail „Original anzeigen“<input name="message_id" maxlength="254" required></label>'+
      '<div><button class="btn secondary small" name="action" value="link">Nachricht zuordnen</button></div></form></details>':'')+
    '</div></section>';
}
function postTaskPanel(task,doc){
  const selected=postMailTask?.doc===doc.id&&postMailTask.task===task.id;
  const unread=task.mail?.some(entry=>entry.unread);
  const mailTab=selected&&postMailTask.tab?postMailTask.tab==='mail':Boolean(task.ai)||task.task_type==='repair'||Boolean(task.mail?.length);
  return '<section class="post-task-editor" aria-labelledby="post-task-title-'+task.id+'" data-post-task-panel="'+task.id+'">'+
    '<header class="post-task-heading"><h3 id="post-task-title-'+task.id+'">'+E(task.title)+'</h3>'+
    badge(unread?'Neue Antwort':postTaskStatus[task.status],unread?'warn':'neutral')+'</header>'+
    '<div class="post-mail-tabs" aria-label="Aufgabenansicht">'+
    '<button type="button" data-post-tab="task" aria-pressed="'+!mailTab+'">Aufgabe</button>'+
    '<button type="button" data-post-tab="mail" aria-pressed="'+mailTab+'">Korrespondenz</button></div>'+
    (task.ai?.error?'<p>'+E(task.ai.error)+'</p>':'')+
    (['failed','waiting_gmail'].includes(task.ai?.state)?postButton('Auftrag wiederholen','ai_retry',task.id):'')+
    (['running','queued'].includes(task.ai?.state)?postButton('Auftrag aktualisieren','refresh'):'')+
    '<div data-post-tab-content="task"'+(mailTab?' hidden':'')+'>'+postTaskForm(task)+
    (doc.review_control?.decision&&!doc.review_control.decision.stale&&(task.task_type||task.kind)!=='pay'&&task.description?
      '<details class="post-details"><summary>Als Regel vormerken</summary><form class="post-form" data-post-form="rule-candidate" data-post-task="'+task.id+'">'+
      '<label>Absender enthält<input name="contains_text" required maxlength="200" value="'+E(doc.analysis?.sender)+'"></label>'+
      '<div><button class="btn secondary">Korrektur vormerken</button></div></form></details>':'')+'</div>'+
    '<div data-post-tab-content="mail"'+(mailTab?'':' hidden')+'>'+postMailPanel(task,doc)+'</div></section>';
}
function postTaskWorkspace(doc){
  const open=doc.tasks.filter(task=>task.status!=='done');
  const done=doc.tasks.filter(task=>task.status==='done');
  const selected=(postMailTask?.doc===doc.id?doc.tasks.find(task=>task.id===postMailTask.task):null)||
    open.find(task=>task.mail?.some(entry=>entry.unread))||open.find(task=>task.task_type==='repair')||open[0]||done[0];
  const rows=tasks=>tasks.map(task=>{
    const unread=task.mail?.some(entry=>entry.unread);
    return '<button type="button" class="post-task-row" data-post-command="select_task" data-post-value="'+task.id+
      '" aria-pressed="'+(task.id===selected?.id)+'"><span class="post-task-row-title">'+E(task.title)+'</span>'+
      (task.due?'<time class="muted tiny" datetime="'+E(task.due)+'">'+E(dateDE(task.due))+'</time>':'')+
      badge(unread?'Neue Antwort':postTaskStatus[task.status],unread?'warn':'neutral')+'</button>';
  }).join('');
  return '<div class="post-task-list">'+rows(open)+'</div>'+
    (done.length?'<details class="post-task-completed"'+(selected?.status==='done'?' open':'')+'><summary>Erledigt ('+done.length+
      ')</summary><div class="post-task-list">'+rows(done)+'</div></details>':'')+
    (selected?postTaskPanel(selected,doc):'');
}
// Without a confirmed payment the form starts from HOM's unconfirmed suggestion, marked as such.
function postPaymentSuggestion(doc){
  return !doc.payment&&!doc.paid_at&&doc.analysis?.payment_suggestion||null;
}
function postPaymentForm(doc){
  const suggestion=postPaymentSuggestion(doc);
  const value=doc.payment||suggestion;
  return '<form class="post-form" data-post-form="payment">'+
    (suggestion?'<p class="notice info post-wide"><strong>Vorschlag '+(suggestion.source==='text'?'aus dem Dokumenttext':'der KI')+
      ', bitte mit dem Original vergleichen.</strong> '+E(suggestion.reason||'')+' Erst mit „Zahlungsdaten bestätigen“ wird daraus eine Zahlung.</p>':'')+
    '<label>Betrag<input name="amount" required type="number" step="0.01" min="0.01" max="1000000000" value="'+
    (value?(value.amount_cents/100).toFixed(2):'')+'"></label>'+
    '<label>Währung<select name="currency">'+postOptions({EUR:'EUR',USD:'USD',CHF:'CHF',GBP:'GBP'},value?.currency||'EUR')+'</select></label>'+
    '<label>Zahlungsempfänger<input name="recipient" required maxlength="180" value="'+E(value?.recipient||doc.analysis?.payment_recipient||'')+'"></label>'+
    '<label>Rechnungsnummer<input name="invoice_number" maxlength="180" value="'+E(value?.invoice_number||doc.analysis?.invoice_number)+'"></label>'+
    '<label>Rechnungsdatum<input name="invoice_date" type="date" value="'+E(doc.analysis?.invoice_date)+'"></label>'+
    '<label>Fälligkeit<input name="due" type="date" value="'+E(value?.due)+'"></label>'+
    '<div class="post-wide"><button class="btn primary small">Zahlungsdaten bestätigen</button></div></form>';
}
function postBatchControls(changeable,alreadyPassed){
  if (!postBatch) return '';
  const {ids,index}=postBatch;
  const last=index===ids.length-1;
  const confirmLabel=last?'Prüfung bestätigen und Stapel beenden':'Prüfung bestätigen und weiter';
  return '<div class="card post-batch-bar"><div><strong>Stapelbearbeitung</strong> <span class="muted">Dokument '+
    (index+1)+' von '+ids.length+'</span></div><div class="post-actions">'+
    (index>0?postButton('Vorheriges Dokument','previous-batch'):'')+
    postButton(last?'Stapel beenden':'Überspringen','skip-batch')+
    (changeable&&!postBatch.human?postButton(confirmLabel,'approve',alreadyPassed?'passed':'','primary'):'')+'</div></div>';
}
function postPreview(doc){
  if(doc.trashed)return '<section class="card post-preview"><h2>Dokumentvorschau</h2><p class="muted">Das Dokument liegt im Paperless-Papierkorb. Mit „Doch relevant“ holst du es zurück, dann ist die Vorschau wieder da.</p></section>';
  const url='/api/post/documents/'+doc.id+'/preview';
  return '<section class="card post-preview"><div class="post-preview-heading"><h2>Dokumentvorschau</h2>'+
    '<a class="inline-link" href="'+url+'" target="_blank" rel="noopener noreferrer">PDF in neuem Tab</a></div>'+
    '<iframe title="Paperless-Dokumentvorschau" src="'+url+'" referrerpolicy="no-referrer"></iframe></section>';
}
function learningHints(doc){
  if(!doc.hints?.length)return '';
  return '<section class="card"><h2>Aus deiner Prüfung gelernt</h2>'+
    doc.hints.map(item=>{
      const evidence=E(item.count)+' ähnliche Belege von '+E(item.sender);
      if(item.category==='field')return '<p><strong>'+E(item.label)+' prüfen</strong> · '+evidence+
        ' erforderten hier eine Korrektur. Bitte mit dem Original abgleichen.</p>';
      const add=item.accepted&&!doc.review_control&&!doc.analysis?.proposals?.some(p=>p.kind===item.key);
      return '<p><strong>'+E(item.label)+'</strong> · '+evidence+' · '+E(item.result)+'</p>'+
        (add?'<details class="post-details"><summary>Aufgabe vorbereiten</summary>'+
          postTaskForm({kind:item.key,title:postKinds[item.key]})+'</details>':'');
    }).join('')+'</section>';
}
function postDetail(doc){
  const info=doc.analysis||{};
  const changeable=!['queued','running'].includes(doc.review);
  const payment=doc.payment;
  const active=doc.tasks.filter(task=>task.status!=='done');
  const taskState=active.length?(active.some(task=>task.status==='progress')?'In Bearbeitung':
    active.some(task=>task.status==='open')?'Offen':'Wartet auf Rückmeldung'):
    doc.tasks.length?'Erledigt':info.proposals?.length?'Vorschlag offen':doc.review==='passed'?'Kein Handlungsbedarf':'Noch zu klären';
  const fields=[
    ['Dokumentenart',postTypes[info.type]],['Absender',info.sender],['Empfänger',info.recipient],
    ['Rechnungsnummer',info.invoice_number],['Rechnungsdatum',info.invoice_date?dateDE(info.invoice_date):null],
    ['Zahlungsempfänger',payment?.recipient||info.payment_recipient],['Zahlbetrag',payment?postMoney(payment):null],
    ['Fälligkeit',payment?.due?dateDE(payment.due):null],['Bezahlt am',doc.paid_at?postTime(doc.paid_at):null]
  ];
  const invoiceFacts=[['Rechnungsdatum','invoice_date'],['Reguläres Zahlungsziel','payment_due'],
    ['Skontofrist','discount_due'],['Zahlungsstatus','payment_status']];
  const statuses={paid:'Bezahlt',direct_debit:'Wird eingezogen',due:'Offen',unknown:'Unklar'};
  const invoiceEvidence=info.invoice_facts?'<h3>Zahlungsangaben und Fundstellen</h3><dl class="post-fields">'+
    invoiceFacts.map(([label,key])=>{
      const fact=info.invoice_facts[key];
      const value=fact?.value?(key==='payment_status'?statuses[fact.value]:dateDE(fact.value)):
        key==='payment_due'&&fact?.evidence?'Relative Frist':'Nicht belegt';
      return '<dt>'+E(label)+'</dt><dd>'+E(value)+(fact?.evidence?'<p class="tiny muted">'+E(fact.evidence)+'</p>':'')+'</dd>';
    }).join('')+'</dl>':'';
  const history=doc.history.map(entry=>tr([E(postTime(entry.at)),E(entry.actor),E(postEvents[entry.event]||entry.event),
    E(entry.event==='review_decision'?postDecisions[entry.detail]:['marked_irrelevant','learned_irrelevant','marked_relevant'].includes(entry.event)?postIrrelevant[entry.detail]:entry.event==='task_upsert'?postKinds[entry.detail]:entry.detail)])).join('');
  const actions=postButton(postAiReturn?'Zu den KI-Aufgaben':'Zur Übersicht','back')+
    '<a class="btn primary small" href="'+E(doc.url)+'" target="_blank" rel="noopener noreferrer">Original in Paperless ↗</a>';
  const reviewCard='<section class="card"><h2>Dokumentenprüfung</h2>'+
      (doc.issue?'<p class="notice error">'+E(doc.issue)+'</p>':'')+postDecisionState(doc.review_control)+
      (info.summary?'<p>'+E(info.summary)+'</p>':'')+
      (info.review_note?'<p class="muted">'+E(info.review_note)+'</p>':'')+
      postCancellation(info)+
      invoiceEvidence+
      (info.section_deadlines?.length?'<h3>Fristen aus der Abschnittsprüfung</h3><ul>'+
        info.section_deadlines.map(item=>'<li>'+E(dateDE(item.due))+' · '+E(item.description)+'</li>').join('')+'</ul>':'')+
      '<dl class="post-fields">'+fields.filter(([,value])=>value).map(([label,value])=>'<dt>'+E(label)+'</dt><dd>'+E(value)+'</dd>').join('')+'</dl>'+
      (doc.payment_qr?'<details class="post-details"><summary>QR-Code fürs Onlinebanking</summary>'+
        '<p>Vor der Freigabe in der Banking-App mit der Originalrechnung vergleichen.</p>'+
        '<img width="224" height="224" src="'+E(doc.payment_qr.image)+'" alt="SEPA-Überweisungsdaten als QR-Code">'+
        '<p>'+E(doc.payment_qr.recipient)+' · '+E(doc.payment_qr.iban)+' · '+E(doc.payment_qr.amount)+' EUR</p>'+
        '<p>Verwendungszweck: '+E(doc.payment_qr.reference||'Bitte der Originalrechnung entnehmen.')+'</p></details>':'')+
      '<div class="post-actions">'+(doc.review!=='running'?postButton('Erneut prüfen','retry'):'')+
      (!doc.review_control&&doc.review==='passed'&&info.type?postButton('Paperless-Titel aktualisieren','rename'):'')+
      (changeable&&!doc.review_control&&!postBatch&&doc.review!=='passed'?postButton('Prüfung bestätigen','approve'):'')+
      (payment&&doc.payment_revision&&!doc.paid_at&&doc.review==='passed'&&(!doc.review_control||doc.tasks.some(task=>task.kind==='pay'))?postButton('Als bezahlt markieren','paid',doc.payment_revision,'primary'):'')+'</div>'+
      (changeable&&!doc.paid_at?'<details class="post-details"'+(postPaymentSuggestion(doc)?' open':'')+'><summary>'+
        (postPaymentSuggestion(doc)?'Zahlbetrag prüfen: '+E(postMoney(postPaymentSuggestion(doc)))+' (Vorschlag)':'Zahlungsdaten bearbeiten')+
        '</summary>'+postPaymentForm(doc)+'</details>':'')+
    '</section>';
  const taskCard=    '<section class="card"><h2>Aufgaben</h2>'+
      (changeable&&!doc.review_control&&info.proposals?.length?'<h3>Vorschläge zur Freigabe</h3>'+
        info.proposals.map(task=>'<details class="post-details"><summary>'+E(postKinds[task.kind])+'</summary>'+
          postTaskForm({...task,title:postKinds[task.kind]},true)+'</details>').join(''):'')+
      postTaskWorkspace(doc)+
      '<details class="post-details"><summary>Aufgabe anlegen</summary>'+postTaskForm()+'</details></section>';
  const routing=doc.routing;
  const routingTarget=routing?.assignment?routing.assignment.target:routing?.suggestion?.target;
  const routingValue=target=>target?.kind+(target?.id?':'+target.id:'');
  const routingCard=routing?'<section class="card"><h2>Belegzuordnung</h2><p><strong>'+
    E(routingTarget?.name||'Zuordnung prüfen')+'</strong></p><p>'+E(routing.assignment?
      'Bestätigt von '+routing.assignment.actor+' · '+postTime(routing.assignment.changed_at):routing.suggestion?.reason||'Zuordnung noch offen')+'</p>'+
    (!routing.assignment&&routing.suggestion?.confidence?'<p class="notice info">'+E((routing.suggestion.suggestion?'Vorschlag · '+routing.suggestion.suggestion.name+' · ':'')+'Sicherheit · '+routing.suggestion.confidence)+'</p>':'')+
    '<form data-post-form="assignment" data-document-id="'+E(doc.id)+'"><input type="hidden" name="revision" value="'+E(routing.revision)+'"><input type="hidden" name="analysis_revision" value="'+E(routing.analysis_revision)+'">'+
    '<label>Ausgabe zuordnen <select name="target" required><option value="">Ziel auswählen</option>'+
      routing.targets.map(target=>'<option value="'+E(routingValue(target))+'"'+(routingValue(target)===routingValue(routingTarget)?' selected':'')+'>'+E(target.name)+'</option>').join('')+
    '</select></label> '+(routing.expense?'<p>'+E((routing.expense.linked?'Verknüpfte Ausgabe':'Vorhandene Ausgabe zur Prüfung')+': '+
       routing.expense.provider+' · '+routing.expense.invoice_number+' (#'+routing.expense.id+')')+'</p>':'')+
    (routing.expense&&!routing.expense.linked?'<label><input type="checkbox" name="expense_id" value="'+E(routing.expense.id)+'"> Mit dieser vorhandenen Ausgabe verknüpfen</label> ':'')+
    (routing.learning?'<p><label><input type="checkbox" name="remember"> Für künftige Scans merken ('+
      E(routing.learning.sender+' · '+routing.learning.label+' '+routing.learning.reference)+')</label></p>':'')+
    '<button type="submit" class="btn primary small">Zuordnung speichern</button></form></section>':'';
  return page(E(doc.title),'Paperless-Dokument '+doc.id,actions)+
    // A checked document with open proposals is decided in "Was ist zu tun?"; confirming the check alone would keep it in the list.
    postBatchControls(changeable&&!(postProposalCard(doc,changeable)&&doc.review==='passed'),doc.review==='passed')+
    '<div class="post-status-grid">'+[['Dokumentenprüfung',doc.irrelevant&&['queued','running'].includes(doc.review)?'Keine KI-Prüfung nötig':postReview[doc.review]],['Vorgang',doc.irrelevant?'Nicht relevant':taskState],['Archiv',postArchive[doc.archive]]]
      .map(([label,text])=>'<div class="card"><div class="muted tiny">'+E(label)+'</div><strong>'+E(text)+'</strong></div>').join('')+
    '</div><div class="post-review-layout">'+postPreview(doc)+
    '<div class="post-review-content">'+postProposalCard(doc,changeable)+postRelevanceCard(doc)+(doc.irrelevant?'':routingCard)+(routing?.booking?bookingCard(doc):routing?.bookingNote?'<p class="notice info">'+E(routing.bookingNote)+'</p>':'')+learningHints(doc)+postDecisionForm(doc,changeable)+
    (postAiReturn?taskCard+reviewCard:doc.review_control?reviewCard+taskCard:doc.tasks.length?taskCard+reviewCard:reviewCard+taskCard)+'</div></div>'+
    '<section class="card post-history"><h2>Bearbeitungshistorie</h2>'+
    table(['Zeitpunkt','Bearbeitet von','Änderung','Details'],history?[history]:[],empty('◇','Noch keine Änderungen',''))+'</section>';
}
function postRelevanceCard(doc){
  const marked=doc.irrelevant;
  const paperlessText=!doc.trash_enabled?'In Paperless bleibt es unverändert.':
    marked?.trash==='trashed'?'Es liegt seit '+postTime(marked.trash_at)+' im Paperless-Papierkorb. „Doch relevant“ holt es zurück.':
    marked?.trash==='kept'?'Es bleibt in Paperless: '+(marked.trash_note||''):
    marked?.trash==='pending'?'Es wird beim nächsten Lauf in den Paperless-Papierkorb verschoben'+(marked.trash_note?' (zuletzt: '+marked.trash_note+')':'')+'.':
    'In Paperless bleibt es unverändert.';
  const who=marked?(marked.actor==='KI-Bewertung'?'Von der KI als unwichtig eingestuft'+(doc.relevance?.reason?': '+doc.relevance.reason:''):
    marked.learned?'Automatisch erkannt aus deinen früheren Entscheidungen':'Markiert von '+marked.actor):'';
  if(marked)return '<section class="card"><h2>Nicht relevant</h2><p><strong>'+E(marked.label)+'</strong></p><p class="muted">'+
    E(who+' · '+postTime(marked.at))+
    '. Das Dokument erscheint in keiner Arbeitsliste, die KI prüft es nicht und es entstehen keine Aufgaben oder Buchungen. '+E(paperlessText)+'</p>'+
    '<div class="post-actions">'+postButton(marked.trash==='trashed'?'Doch relevant, zurückholen':'Doch relevant','relevant')+'</div></section>';
  return '<details class="card post-details"><summary><strong>Betrifft dieses Dokument das Haus nicht?</strong></summary>'+
    '<p class="muted">Das Dokument wird aus allen Arbeitslisten genommen, offene Aufgaben werden geschlossen. '+
    (doc.trash_enabled?'In Paperless kommt es in den Papierkorb und lässt sich von dort zurückholen, nie endgültig gelöscht. ':'In Paperless wird nichts gelöscht. ')+
    'Nach drei gleichen Entscheidungen zu Absender und Dokumentart ordnet HOM solche Dokumente selbst ein.</p>'+
    '<div class="post-actions">'+postButton('Nicht für dieses Haus','irrelevant','foreign')+postButton('Nur Information oder AGB','irrelevant','info')+'</div></details>';
}
function postDecisionForm(doc,changeable){
  const control=doc.review_control;
  if (!control||!changeable||control.stale||!control.pending) return '';
  const saved=postSelections.get(doc.id);
  const state=saved?.revision===control.revision?saved:{};
  const choice=state.choice||'archive';
  return '<section class="card"><h2>Prüfentscheidung</h2><form class="post-form" data-post-form="decision" data-revision="'+E(control.revision)+'">'+
    '<label class="post-wide">Entscheidung<select name="choice">'+postOptions(postDecisions,choice)+'</select></label>'+
    '<fieldset class="post-wide post-options" data-post-choice="archive"'+(choice==='archive'?'':' hidden')+'><legend>Paperless</legend>'+
    (doc.review==='passed'&&doc.analysis?.type?'<label><input type="checkbox" name="write_metadata"'+(state.write_metadata?' checked':'')+
      '> Freigegebene Metadaten übernehmen</label>':'<p>Vorhandenes Paperless-Dokument in HOM bestätigen.</p>')+'</fieldset>'+
    '<fieldset class="post-wide post-options" data-post-choice="tasks"'+(choice==='tasks'?'':' hidden')+'><legend>Folgeaufgaben</legend>'+
    (control.proposals.length?control.proposals.map(task=>'<label><input type="checkbox" name="task_types" value="'+E(task.kind)+'"'+
      (state.task_types?.includes(task.kind)?' checked':'')+'> <span><strong>'+E(postKinds[task.kind])+'</strong> '+E(task.description)+
      (task.due?' · '+E(dateDE(task.due)):'')+(task.rule_id?' · Regel '+task.rule_id+', Version '+task.rule_version:'')+'</span></label>').join(''):
      '<p>Für dieses Dokument liegen keine Folgeaufgaben zur Auswahl vor.</p>')+'</fieldset>'+
    '<div class="post-wide"><button class="btn primary">'+(postBatch?'Speichern und weiter':'Entscheidung speichern')+'</button></div></form></section>';
}
function postDecisionState(control){
  if (!control) return '';
  const decision=control.decision;
  return (control.stale?'<p class="notice error">Paperless meldet eine neue Dokumentfassung. Fordert eine erneute Prüfung an.</p>':'')+
    (decision?'<p><strong>'+E(postDecisions[decision.choice])+'</strong> · '+E(decision.actor)+' · '+E(postTime(decision.at))+
      (decision.stale?' · Frühere Entscheidung':'')+'</p>':'')+
    (decision?.metadata?'<p>'+E(decision.metadata_note||'Paperless-Rückschreibung ausstehend.')+'</p>'+
      (!decision.stale&&decision.metadata!=='saved'?postButton('Rückschreibung wiederholen','archive_retry'):''):'');
}
function postAiTasks(model){
  const labels={queued:'Wartet',running:'Läuft',ready:'Entwurf bereit',failed:'Fehlgeschlagen',
    waiting_gmail:'Gmail prüfen',waiting_input:'Eingabe nötig'};
  const gmail={pending:'Ausstehend',saved:'In Gmail-Entwürfen',failed:'Fehlgeschlagen',unavailable:'Nicht eingerichtet',incomplete:'Angaben fehlen',cleared:'Entwurf abgeglichen'};
  const delivery={sent:'Gesendet',pending:'Versandstatus offen',failed:'Versand abgewiesen'};
  const rows=model.items.map(item=>tr([
    '<strong>'+E(item.title)+'</strong><div class="muted tiny">'+E(item.document_title)+'</div>',
    badge(labels[item.state],item.state==='failed'?'warn':'neutral')+
      (item.delivery?'<div class="tiny">'+E(delivery[item.delivery])+'</div>':'')+
      (item.error?'<div class="tiny">'+E(item.error)+'</div>':''),
    E(gmail[item.gmail]),String(item.attempts),postButton('Öffnen','ai_open',item.document_id+'/'+item.task_id)
  ]));
  const pages=Math.max(1,Math.ceil(model.total/25));
  return page('KI-Aufgaben','Bestätigte Entwurfsaufträge, Gmail-Synchronisierung und Versandstatus.',
    postButton('Zur Übersicht','back')+postButton('Aktualisieren','refresh'))+
    '<section class="card post-table">'+table(['Aufgabe','Status','Gmail-Entwurf','Versuche',''],rows,
      empty('◇','Keine KI-Aufgaben',''))+
      (pages>1?'<div class="post-pager">'+(model.page>1?postButton('Zurück','ai_page',model.page-1):'')+
      '<span>Seite '+model.page+' von '+pages+'</span>'+(model.page<pages?postButton('Weiter','ai_page',model.page+1):'')+'</div>':'')+
    '</section>';
}
function postRuleEditor(rule={}){
  const types={ '':'Alle Dokumentarten',...postTypes };
  delete types.general;
  const kinds={...postKinds};
  delete kinds.pay;
  return '<form class="post-form" data-post-form="rule">'+
    (rule.rule_id?'<input type="hidden" name="rule_id" value="'+rule.rule_id+'"><input type="hidden" name="version" value="'+rule.version+'">':'')+
    '<label>Name<input name="name" required maxlength="120" value="'+E(rule.name)+'"></label>'+
    '<label>Reihenfolge<input type="number" name="position" min="0" max="10000" required value="'+(rule.position??100)+'"></label>'+
    '<label>Dokumentart<select name="document_type">'+postOptions(types,rule.document_type||'')+'</select></label>'+
    '<label>Feld<select name="field">'+postOptions({sender:'Absender',title:'Paperless-Titel',content:'OCR-Text'},rule.field||'sender')+'</select></label>'+
    '<label class="post-wide">Enthält<input name="contains_text" required maxlength="200" value="'+E(rule.contains_text)+'"></label>'+
    '<label>Aufgabenvorschlag<select name="kind">'+postOptions(kinds,rule.kind||'reply')+'</select></label>'+
    '<label>Priorität<select name="priority">'+postOptions(postPriority,rule.priority||'normal')+'</select></label>'+
    '<label class="post-wide">Beschreibung<textarea name="description" required maxlength="1000">'+E(rule.description)+'</textarea></label>'+
    '<label class="post-wide post-mail-attach"><input type="checkbox" name="active"'+(rule.active?' checked':'')+'> Regel aktiv</label>'+
    '<div class="post-wide"><button class="btn primary">Regel speichern</button></div></form>';
}
function postRules(rules){
  const fields={sender:'Absender',title:'Titel',content:'OCR-Text'};
  return page('Dokumentregeln','Aktive Regeln ergänzen die Vorschläge bei der nächsten Dokumentprüfung. Die Reihenfolge gilt aufsteigend.',
    postButton('Zur Übersicht','back'))+
    '<section class="card"><details><summary>Regel anlegen</summary>'+postRuleEditor()+'</details></section>'+
    rules.map(rule=>'<section class="card"><details><summary>'+E(rule.name)+' · Version '+rule.version+' · '+
      (rule.active?'Aktiv':'Inaktiv')+(rule.source_decision?' · Aus einer bestätigten Korrektur':'')+'</summary>'+postRuleEditor(rule)+
      '<details><summary>Versionsverlauf</summary><ul>'+rule.versions.map(version=>
        '<li><strong>Version '+version.version+' · '+E(version.name)+'</strong> · '+E(postTime(version.created_at))+' · '+E(version.actor)+
        ' · '+(version.active?'Aktiv':'Inaktiv')+' · '+E(postTypes[version.document_type]||'Alle Dokumentarten')+' · Reihenfolge '+version.position+
        '<div>'+E(fields[version.field])+' enthält „'+E(version.contains_text)+'“ · '+E(postKinds[version.kind])+' · '+E(postPriority[version.priority])+
        '</div><div>'+E(version.description)+'</div></li>').join('')+'</ul></details></details></section>').join('');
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
    const routes={prompts:'/api/post/prompts',rules:'/api/post/rules',ai:'/api/post/ai-tasks?page='+postAiPage,
      detail:'/api/post/documents/'+postId,overview:'/api/post?filter='+postFilter+'&page='+postPage};
    const model=await api(routes[postMode]);
    if (view!=='post'||request!==postRequest) return;
    // Avoid losing keyboard focus during a background refresh.
    if (loading||document.activeElement===root||!root.contains(document.activeElement)) {
      const render={prompts:postPrompts,rules:postRules,ai:postAiTasks,detail:postDetail,overview:postOverview};
      root.innerHTML=render[postMode](model);
    } else if (postMode==='overview'&&$('postActivity')) {
      $('postActivity').innerHTML=postActivityCard(model.state);
    }
    if (postMode==='overview') {
      postHuman=Boolean(model.state.human_review);
      postPoll=setTimeout(()=>renderPost(false),12000);
    }
    if (postMode==='detail'&&['queued','running'].includes(model.review)) postPoll=setTimeout(()=>renderPost(false),4000);
  } catch (err) {
    if (view!=='post'||request!==postRequest) return;
    root.innerHTML=postBatchControls(false,false)+'<div class="notice error">'+E(err.message)+'</div>'+
      postButton('Zur Übersicht','back');
  }
}
async function startPostBatch(id){
  clearTimeout(postPoll);
  const request=++postRequest;
  const {ids}=await api('/api/post/review-batch');
  if (view!=='post'||request!==postRequest) return;
  const index=id===null?0:ids.indexOf(id);
  if (index<0) {
    notify('Dieses Dokument steht nicht mehr in der Stapelprüfung.');
    postId=id;
    postMode='detail';
    return;
  }
  if (!ids.length) return;
  postBatch={ids,index,human:postHuman};
  postId=ids[index];
  postMode='detail';
}
function advancePostBatch(){
  if (++postBatch.index<postBatch.ids.length) {
    postId=postBatch.ids[postBatch.index];
    window.scrollTo(0,0);
    return;
  }
  postBatch=null;
  postMailTask=null;
  postMode='overview';
  notify('Ende des Stapels erreicht.');
}
async function postChange(change){
  const result=await api('/api/post/documents/'+postId,{method:'PATCH',body:JSON.stringify(change)});
  refreshPostBadge();
  notify(result?.notice||'Änderung gespeichert.');
}
async function postCorrespondence(task,fields){
  postMailTask={doc:postId,task:Number(task),tab:'mail'};
  const result=await api('/api/post/documents/'+postId+'/tasks/'+task+'/correspondence',{
    method:'POST',body:JSON.stringify(fields)
  });
  notify(result.notice);
  refreshPostBadge();
}
document.addEventListener('click',async event=>{
  if (view!=='post') return;
  const tab=event.target.closest('[data-post-tab]');
  if (tab) {
    const panel=tab.closest('[data-post-task-panel]');
    postMailTask={doc:postId,task:Number(panel.dataset.postTaskPanel),tab:tab.dataset.postTab};
    for (const button of panel.querySelectorAll('[data-post-tab]')) button.setAttribute('aria-pressed',String(button===tab));
    for (const content of panel.querySelectorAll('[data-post-tab-content]')) content.hidden=content.dataset.postTabContent!==tab.dataset.postTab;
    return;
  }
  const reply=event.target.closest('[data-post-reply]');
  if (reply) {
    const {elements}=reply.closest('[data-post-mail-panel]').querySelector('form[data-post-form]');
    elements.email.value=reply.dataset.email;
    elements.subject.value=('Re: '+reply.dataset.subject.replace(/^(?:re|aw):\s*/i,'')).slice(0,180);
    elements.reply_id.value=reply.dataset.postReply;
    elements.text.value='';
    elements.text.focus();
    return;
  }
  const button=event.target.closest('[data-post-command]');
  if (!button||view!=='post'||button.disabled||postBusy) return;
  const {postCommand:command,postValue:value}=button.dataset;
  button.disabled=true;
  postBusy=true;
  try {
    if (command==='filter') {postFilter=value;postPage=1;}
    if (command==='page') postPage=Number(value);
    if (command==='start-batch'||command==='open'&&postFilter===(postHuman?'human':'actionable'))
      await startPostBatch(command==='open'?Number(value):null);
    else if (command==='open') {postId=Number(value);postMode='detail';}
    if (command==='skip-batch'&&postBatch) advancePostBatch();
    if (command==='previous-batch'&&postBatch?.index>0) postId=postBatch.ids[--postBatch.index];
    if (command==='back') {postBatch=null;postMode=postAiReturn?'ai':'overview';postAiReturn=false;}
    if (command==='rules') postMode='rules';
    if (command==='ai') {postMode='ai';postAiPage=1;}
    if (command==='ai_page') postAiPage=Number(value);
    if (command==='ai_open') {
      const [doc,task]=value.split('/').map(Number);
      postId=doc;postMode='detail';postAiReturn=true;
      postMailTask={doc,task,tab:'mail'};
    }
    if (command==='ai_retry') await postChange({action:'ai_retry',task_id:Number(value)});
    if (command==='archive_retry') await postChange({action:'archive_retry'});
    if (command==='prompts') postMode='prompts';
    if (command==='sync') {
      await api('/api/post/sync',{method:'POST'});
      notify('Abgleich gestartet.');
    }
    if (command==='recheck') {
      const result=await api('/api/post/recheck',{method:'POST'});
      notify(result.queued?result.queued+' Dokumente für die Nachprüfung vorgemerkt.':'Keine zusätzlichen Dokumente vorgemerkt.');
    }
    if (['retry','approve','paid','rename'].includes(command)) {
      if (command==='paid'&&!confirm('Ist dieser Betrag tatsächlich bereits bezahlt?')) return;
      if (command==='approve'&&value!=='passed'&&!confirm('Habt Ihr das Original geprüft und erforderliche Aufgaben erfasst? Unsichere Zahlungsdaten werden verworfen.')) return;
      const batch=postBatch;
      await postChange({action:command,...(command==='paid'?{payment_revision:value}:{})});
      if (command==='approve'&&batch&&batch===postBatch) advancePostBatch();
    }
    if (command==='select_task') postMailTask={doc:postId,task:Number(value)};
    if (command==='mail_sync'||command==='mail_read') await postCorrespondence(value,{action:command.slice(5)});
    if (command==='discard_proposal') await postChange({action:'discard_proposal',task_type:value});
    if (command==='accept-proposals'||command==='discard-proposals') {
      const batch=postBatch;
      await postChange({action:command==='accept-proposals'?'accept_proposals':'discard_proposals'});
      if (batch&&batch===postBatch) advancePostBatch();
    }
    if (command==='stale-proposals') {
      const found=await api('/api/post/proposals/stale');
      if (!found.documents) notify('Keine offenen Vorschläge an Dokumenten vor dem '+dateDE(found.before)+'.');
      else if (confirm(found.proposals+' Vorschläge an '+found.documents+' Dokumenten vor dem '+dateDE(found.before)+
        ' verwerfen? Kündigungsvorschläge bleiben. Die Dokumente selbst bleiben unverändert, und HOM lernt daraus nichts.')) {
        const done=await api('/api/post/proposals/stale',{method:'POST'});
        notify(done.documents+' Dokumente aufgeräumt.');
      }
    }
    if (command==='irrelevant') {
      const batch=postBatch;
      await postChange({action:'irrelevant',reason:value});
      if (batch&&batch===postBatch) advancePostBatch();
    }
    if (command==='relevant') await postChange({action:'relevant'});
    if (view==='post') await renderPost();
  } catch (err) {
    notify(err.message,true);
    if (view==='post'&&postMode==='overview') await renderPost(false);
  }
  finally { button.disabled=false; postBusy=false; }
});
document.addEventListener('submit',async event=>{
  const form=event.target;
  const kind=form.dataset.postForm;
  if (!kind||view!=='post') return;
  event.preventDefault();
  const button=event.submitter||form.querySelector('button');
  if (button.disabled||postBusy) return;
  button.disabled=true;
  postBusy=true;
  try {
    const values=Object.fromEntries(new FormData(form));
    if(kind==='assignment'){
      const [targetKind,targetId]=values.target.split(':');
      await api('/api/post/documents/'+Number(form.dataset.documentId)+'/assignment',{method:'PATCH',body:JSON.stringify({
        revision:values.revision,analysis_revision:values.analysis_revision,target:{kind:targetKind,id:targetId?Number(targetId):undefined},
        expense_id:values.expense_id?Number(values.expense_id):undefined,remember:values.remember==='on'})});
      notify('Belegzuordnung gespeichert.');
    }
    if (kind==='decision') {
      const selection=savePostSelection(form);
      if (selection.choice==='tasks'&&!selection.task_types.length) {
        notify('Bitte wählt mindestens eine Folgeaufgabe aus.',true);
        return;
      }
      await postChange({action:'decision',choice:selection.choice,request_id:selection.request_id,review_revision:selection.revision,
        task_types:selection.choice==='tasks'?selection.task_types:[],write_metadata:selection.choice==='archive'&&selection.write_metadata});
      postSelections.delete(postId);
      if (postBatch) advancePostBatch();
    }
    if (kind==='rule') {
      await api('/api/post/rules',{method:'PATCH',body:JSON.stringify({...values,position:Number(values.position),
        active:values.active==='on',rule_id:values.rule_id?Number(values.rule_id):undefined,
        version:values.version?Number(values.version):undefined})});
      notify('Regelversion gespeichert.');
    }
    if (kind==='rule-candidate') await postChange({action:'rule_candidate',task_id:Number(form.dataset.postTask),contains_text:values.contains_text});
    if (kind==='prompts') {
      await api('/api/post/prompts',{method:'PATCH',body:JSON.stringify(values)});
      notify('Prüfanweisungen gespeichert.');
    }
    if (kind==='correspondence') {
      const action=button.value;
      if (action==='send') {
        if (!values.email?.trim()||!values.subject?.trim()||!values.text?.trim()) {
          notify('Bitte E-Mail-Adresse, Betreff und Nachricht angeben.',true);
          return;
        }
        if (!confirm('E-Mail an '+values.email+' senden?\n\nBetreff: '+values.subject+'\n'+
          (values.attachment?'Der Paperless-Beleg wird angehängt.':'Versand ohne Anhang.'))) return;
      }
      await postCorrespondence(form.dataset.postTask,{...values,action,attachment:values.attachment==='on',confirm_send:action==='send',
        reply_id:values.reply_id?Number(values.reply_id):undefined});
    }
    if (kind==='task') await postChange({...values,action:'task',proposal:form.dataset.proposal==='1',
      task_id:form.dataset.postTask?Number(form.dataset.postTask):undefined});
    if (kind==='payment') {
      if (!confirm('Habt Ihr Betrag, Empfänger und Fälligkeit im Original geprüft?')) return;
      await postChange({...values,action:'payment',amount_cents:Math.round(Number(values.amount)*100)});
    }
    if (view==='post') await renderPost();
  } catch (err) { notify(err.message,true); }
  finally { button.disabled=false; postBusy=false; }
});
function postRequestId(){
  if (typeof crypto.randomUUID==='function') return crypto.randomUUID();
  const bytes=crypto.getRandomValues(new Uint8Array(16));
  bytes[6]=(bytes[6]&15)|64;
  bytes[8]=(bytes[8]&63)|128;
  const hex=[...bytes].map(value=>value.toString(16).padStart(2,'0')).join('');
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
}
function savePostSelection(form){
  const values=new FormData(form);
  const choice=values.get('choice');
  const current={revision:form.dataset.revision,choice,task_types:values.getAll('task_types'),write_metadata:values.has('write_metadata')};
  const previous=postSelections.get(postId);
  const same=previous&&Object.entries(current).every(([key,value])=>JSON.stringify(previous[key])===JSON.stringify(value));
  current.request_id=same?previous.request_id:postRequestId();
  postSelections.set(postId,current);
  return current;
}
document.addEventListener('change',event=>{
  const form=event.target.form;
  if (form?.dataset.postForm==='decision') {
    const {choice}=savePostSelection(form);
    for (const fieldset of form.querySelectorAll('[data-post-choice]')) fieldset.hidden=fieldset.dataset.postChoice!==choice;
    return;
  }
  if (event.target.name!=='task_type'||event.target.form?.dataset.postForm!=='task') return;
  const draft=event.target.form.querySelector('[data-repair-draft]');
  if (draft) draft.disabled=draft.hidden=event.target.value!=='repair';
});
