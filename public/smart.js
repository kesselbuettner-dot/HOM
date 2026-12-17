'use strict';
const smartPost=(action,data={})=>api('/api/post/smart/'+action,{method:'POST',body:JSON.stringify(data)});
function smartButton(action,label,value='',primary=false){
  return '<button type="button" class="btn small '+(primary?'primary':'secondary')+'" data-smart="'+action+'" data-value="'+E(value)+'">'+E(label)+'</button>';
}
function smartTime(seconds){
  if(seconds==null)return 'noch offen';
  if(seconds<60)return Math.ceil(seconds)+' s';
  const min=Math.ceil(seconds/60);
  return min<60?min+' min':Math.floor(min/60)+' h '+min%60+' min';
}
function smartTiming(t,full=false){
  return '<strong>'+E(t.waiting)+' in Arbeit oder vorgemerkt</strong><p>'+E(t.retry)+' erneut prüfbar · '+E(t.local)+' lokal geprüft</p>'+
    '<p>Geschätzte Prüfzeit '+smartTime(t.eta)+'</p>'+
    (full?'<p class="muted">Ø '+smartTime(t.average)+' pro Dokument aus '+t.samples+' Abschlüssen. Einschließlich erneut prüfbarer Ausfälle, ohne Pausen und Wartezeiten.</p>'+
      smartButton('filter','Technische Fehler','technical')+' '+(t.retry?smartButton('retry','Bis zu 20 erneut prüfen'):''):smartButton('queue','Warteschlange'));
}
function bookingCard(doc){
  const plan=doc.routing.booking,c=plan.candidate;
  return '<section class="card smart-box" data-doc="'+E(doc.id)+'" data-plan="'+E(JSON.stringify(plan))+'" data-revision="'+E(doc.routing.analysis_revision)+'">'+
    '<h2>Ausgabe vorbereiten</h2><p><strong>'+E(c.provider)+' · '+E(c.invoice_number)+'</strong></p><p>'+
    E(kinds[c.kind]||'Kostenart offen')+' · '+E(doc.routing.assignment.target.name)+'</p><p>'+E(plan.source||'Gesamtbetrag offen')+'</p>'+
    (plan.reasons.length?'<p class="notice info">'+plan.reasons.map(E).join(' · ')+'</p>':
      '<p>'+dateDE(c.period_start)+' – '+dateDE(c.period_end)+'</p>'+
      (c.household_id?'<p>Direktkosten für diesen Haushalt</p>':'<label>Verteilen nach<select name="split">'+optionHTML([
        {value:'',label:'Bitte wählen'},{value:'area',label:'Wohnfläche'},{value:'persons',label:'Personen'},{value:'equal',label:'Gleichen Teilen'}],plan.rule||'')+'</select></label>')+
      '<label class="smart-check"><input type="checkbox" name="remember"> Künftig passende Rechnungen automatisch mit dieser Verteilung buchen</label>'+
      '<p class="muted">Nur neue Belege mit gleichem Anbieter, Zuordnungsmerkmal, Ziel und Kostenart. Gleich aufgebaute, bezahlte Rechnungen können lokal geprüft werden. Keine Zahlung.</p>'+smartButton('book','Als Ausgabe buchen','',true)+' ')+
      smartButton('draft','Entwurf bearbeiten')+'</section>';
}
function smartExpenses({pending,rules}){
  return '<div class="card-head"><h2>Aus Paperless</h2>'+badge((pending[0]?.total||0)+' ohne Verknüpfung','neutral')+'</div>'+
    '<p class="muted">Die letzten acht zugeordneten Rechnungen. Vor dem Buchen prüft HOM die Freigabe und den aktuellen Beleg.</p>'+
    pending.map(p=>'<div class="smart-row"><span>'+E(p.title)+'</span>'+smartButton('doc','Prüfen',p.id)+'</div>').join('')+
    '<details><summary>Buchungsregeln ('+rules.length+')</summary>'+
    (rules.map(r=>'<div class="smart-row"><span>'+E(r.provider)+' · '+E(kinds[r.kind])+' · '+E(r.target)+' · '+currency(r.amount)+'</span>'+
      smartButton('remove','Deaktivieren',r.key)+'</div>').join('')||'<p>Beim Buchen einer geprüften Rechnung kannst du eine Regel für künftige Belege speichern.</p>')+'</details>';
}
function smartTags(ids){
  return '<details><summary>Tags bei exakten Kopien zusammenführen</summary><p>Nur ausdrücklich erlaubte Sach-Tags. Keine Benutzer-, Freigabe- oder Workflow-Tags eintragen. Prüfe vorher, ob ein Tag in Paperless Aktionen auslöst.</p>'+
    '<label>Freigegebene Tag-IDs, durch Kommas getrennt<input name="tags" value="'+E(ids.join(', '))+'"></label><p class="muted">Leer lassen zum Deaktivieren. Gilt ab dem nächsten automatischen Lauf.</p>'+smartButton('tags','Tag-Auswahl speichern')+'</details>';
}
function smartDashboard({day,timing:t,payments:p,tasks,learning:l}){
  return '<div class="card-head"><h2>Heute im Blick</h2><span class="muted">'+dateDE(day)+'</span></div><div class="smart-grid">'+
    '<div><h3>Offene Zahlungen · '+p.n+'</h3><strong>'+currency(p.euros)+'</strong>'+
    (p.other?'<p>Weitere Währungen · '+p.other+'</p>':'')+'<p>'+(p.due?'Früheste Fälligkeit '+dateDE(p.due):'Kein festes Zahlungsziel')+'</p>'+smartButton('filter','Zahlungen ansehen','payments')+'</div>'+
    '<div><h3>Fällig bis heute · '+(tasks[0]?.total||0)+'</h3>'+(tasks.map(x=>'<p>'+smartButton('doc',dateDE(x.due)+' · '+x.title,x.id)+'</p>').join('')||'<p>Keine fälligen Aufgaben</p>')+smartButton('filter','Alle Fristen','deadlines')+'</div>'+
    '<div><h3>Dokumentenprüfung</h3>'+smartTiming(t)+'</div><div><h3>Lernzentrum'+(l.enabled?'':' · pausiert')+'</h3><strong>'+l.samples+' Zuordnungsbeispiele</strong><p>'+l.active+' eindeutige Muster · '+l.conflicts+' Widersprüche</p>'+smartButton('learning','Muster prüfen')+'</div></div>';
}
async function memberToday(anchor){
  const box=document.createElement('section');
  box.className='card smart-box';
  box.hidden=true;anchor.after(box);
  try{
    const {tasks}=await api('/api/my-tasks');
    if(!box.isConnected)return;
    const day=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Berlin'}).format(new Date());
    const due=tasks.filter(x=>x.status!=='done'&&x.due&&x.due<=day);
    box.innerHTML='<div class="card-head"><h2>Meine fälligen Aufgaben · '+due.length+'</h2><button class="btn secondary small" data-nav="myTasks">Alle Aufgaben</button></div>'+
      due.slice(0,4).map(x=>'<p>'+dateDE(x.due)+' · '+E(x.title)+'</p>').join('');
    box.hidden=false;
  }catch{ /* The member view handles missing archive access. */ }
}
async function loadSmart(area,anchor){
  const box=document.createElement('section');
  box.className='card smart-box';
  box.hidden=true;
  anchor.after(box);
  try{
    const model=await api('/api/post/smart/overview');
    if(!box.isConnected)return;
    box.innerHTML=area==='tags'?smartTags(model.mergeTags):area==='expenses'?smartExpenses(model):smartDashboard(model);
    box.hidden=false;
  }catch(e){if(area!=='dashboard'){box.textContent=e.message;box.hidden=false;}}
}
function monthlyCosts(rows,source,month,id){
  const totals={shared:0,direct:0,alerts:[]};
  const byId=new Map(source.map(i=>[i.id,i]));
  // A bill counts with the share of its service period that falls into the month,
  // so a yearly bill adds about a twelfth per month instead of everything in its last month.
  const day=86400000,first=Date.parse(month+'-01T00:00:00Z');
  const next=new Date(first);next.setUTCMonth(next.getUTCMonth()+1);
  for(const row of rows){
    // Receipts without a period count fully on their date.
    const end=Date.parse(row.period_end+'T00:00:00Z')+day;
    const start=row.period_start?Date.parse(row.period_start+'T00:00:00Z'):end-day;
    if(!Number.isFinite(start)||!Number.isFinite(end)||end<=start)continue;
    const overlap=Math.min(end,next.getTime())-Math.max(start,first);
    if(overlap<=0)continue;
    const full=id?row.shares?.[id]||0:row.amount_cents;
    const value=Math.round(full*overlap/(end-start));
    if(!value)continue;
    const inv=row.source!=='monthly_contract'&&byId.get(row.id);
    totals[inv?.household_id?'direct':'shared']+=value;
    // Price alerts belong to the month in which the bill period ends.
    if(!inv||row.period_end.slice(0,7)!==month)continue;
    const past=source.filter(x=>x.provider===inv.provider&&x.kind===inv.kind&&x.household_id===inv.household_id&&x.period_end<inv.period_start&&
      Math.abs((Date.parse(x.period_end)-Date.parse(x.period_start))-(Date.parse(inv.period_end)-Date.parse(inv.period_start)))<=4*86400000);
    if(past.length<3)continue;
    const mean=past.reduce((n,x)=>n+x.amount_cents,0)/past.length;
    if(mean>0&&inv.amount_cents>mean*1.5)totals.alerts.push(inv.provider+' · '+Math.round((inv.amount_cents/mean-1)*100)+' % über dem bisherigen Mittel');
  }
  return totals;
}
async function renderMonthly(anchor){
  const box=document.createElement('section');
  box.className='card smart-box month-card';
  anchor.after(box);
  const now=new Date(),m=now.getMonth(),month=year+'-'+String(m+1).padStart(2,'0');
  const previous=(m?year:year-1)+'-'+String(m||12).padStart(2,'0');
  box.innerHTML='<div class="card-head"><h2>Kosten im '+new Date(year,m,1).toLocaleDateString('de-DE',{month:'long',year:'numeric'})+
    '</h2><label>Ansicht <select>'+optionHTML([{value:'',label:'Gesamtes Haus'},...hhOpts()],'')+'</select></label></div><div data-costs></div>';
  let prior=report;
  if(!m)try{prior=await api('/api/report?year='+(year-1));}catch{prior=null;}
  if(!box.isConnected)return;
  const select=box.querySelector('select');
  const draw=()=>{
    const sum=monthlyCosts(report.invoices,db.invoices,month,select.value);
    const before=prior&&monthlyCosts(prior.invoices,db.invoices,previous,select.value);
    const total=sum.shared+sum.direct,diff=before?total-before.shared-before.direct:null;
    // One compact line: the month total leads, the split and the change follow as smaller figures.
    box.querySelector('[data-costs]').innerHTML='<dl class="month-line">'+
      [['Zusammen',currency(total),'lead'],['Gemeinschaftskosten',currency(sum.shared)],['Direktkosten',currency(sum.direct)],
        ['Zum Vormonat',diff===null?'–':(diff>0?'+':'')+currency(diff),diff>0?'up':diff<0?'down':'']]
      .map(([k,v,tone])=>'<div'+(tone?' class="'+tone+'"':'')+'><dt>'+k+'</dt><dd>'+v+'</dd></div>').join('')+'</dl>'+
      '<p class="muted tiny">Rechnungen anteilig nach Leistungszeitraum, einschließlich Monatspauschalen. Rechnungen, deren Zeitraum erst im Folgejahr endet, und noch nicht erfasste Rechnungen fehlen.</p>'+
      sum.alerts.map(x=>'<p class="notice info">'+E(x)+'</p>').join('');
  };
  select.onchange=draw;draw();
}
document.addEventListener('click',async event=>{
  const b=event.target.closest('[data-smart]');
  if(!b||!isAdmin())return;
  const action=b.dataset.smart,value=b.dataset.value,box=b.closest('.smart-box');
  b.disabled=true;
  try{
    if(action==='filter'||action==='doc'){
      postBatch=null;postAiReturn=false;postMode=action==='doc'?'detail':'overview';
      if(action==='doc')postId=Number(value);else{postFilter=value;postPage=1;}
      go('post');
    }else if(action==='queue')go('ki');
    else if(action==='learning'){go('settings');root.querySelector('[data-area="learning"]')?.click();}
    else if(action==='learn'){
      let after=0,added=0,skipped=0;
      do{
        const r=await smartPost('learn',{after});added+=r.added;skipped+=r.skipped;after=r.next;
        b.textContent=(added+skipped)+' geprüft …';
      }while(after&&b.isConnected);
      await loadLearning();notify(added+' Beispiele ergänzt · '+skipped+' übersprungen');
    }else if(action==='retry'){
      const r=await smartPost('retry');notify(r.queued+' Dokumente vorgemerkt');
    }else if(action==='remove'){
      await smartPost('forget-rule',{key:value});notify('Regel deaktiviert');render();
    }else if(action==='tags'){
      const value=box.querySelector('input').value.trim();
      if(value&&!/^\d+(?:\s*,\s*\d+)*$/.test(value))throw Error('Bitte nur IDs durch Kommas getrennt angeben.');
      await smartPost('merge-tags',{ids:value?value.split(',').map(Number):[]});notify('Tag-Auswahl gespeichert');
    }else if(action==='draft'){
      const c=JSON.parse(box.dataset.plan).candidate;
      if(!db.households.length)throw Error('Bitte zuerst einen Haushalt anlegen.');
      openModal('invoice',c);
      for(const [key,val] of Object.entries(c)){
        const field=$('entryForm').elements.namedItem(key);
        if(field)field.value=val??'';
      }
      updateModalFields();
    }else if(action==='book'){
      const plan=JSON.parse(box.dataset.plan);
      await smartPost('book',{id:Number(box.dataset.doc),revision:plan.revision,analysis_revision:box.dataset.revision,
        distribution:box.querySelector('select')?.value,remember:box.querySelector('input').checked});
      notify('Ausgabe gebucht. Zahlungsstatus unverändert.');await refresh();
    }
  }catch(e){notify(e.message,true);}
  finally{b.disabled=false;}
});
