'use strict';

const {findCoupon,couponExpired}=require('./mail-coupon');
const {deliveryNotice}=require('./mail-delivery');
const {createMailSenders}=require('./mail-senders');
const categories={advertising:'Werbung',newsletter:'Newsletter',social:'Soziale Netzwerke',delivery:'Zustellung',coupon:'Gutscheine'};
const DAY=86400000;
const uid={uid:true};
const meta={flags:true,labels:true,envelope:true,threadId:true,size:true,internalDate:true};
const protectedContent=/rechnung|mahnung|vertrags|bestellbestätigung|zahlungs|beitrags|kündigung|kontoauszug|sicherheitswarnung|anmeldeversuch|bestätigungscode|verification code|payment due|invoice|reklamation|zustellproblem|nicht zugestellt|fehlgeschlagen/i;
// Shop footers and payment-method blurbs ("Kauf auf Rechnung", "Zahlungsarten") are not a personal transaction.
const footerStart=/\n[^\S\n]*(?:impressum|datenschutz(?:erklärung|hinweise)?|rechtliche hinweise|newsletter abbestellen|abmelden|abbestellen|unsubscribe)\b/i;
const paymentBlurb=/\b(?:(?:kauf|kaufen|zahlung|zahlen|bezahlen|bestellen)\s+(?:bequem\s+)?(?:auf|per)\s+rechnung|(?:auf|per)\s+rechnung\s+(?:kaufen|bestellen|zahlen|bezahlen|einkaufen)|zahlungs(?:arten|methoden|möglichkeiten)|ratenzahlung)\b/gi;
const protectedText=(subject,text)=>protectedContent.test(String(subject||'')+'\n'+String(text||'').split(footerStart)[0].replace(paymentBlurb,' '));
const RETRYABLE=new Set(['garlic_timeout','invalid_response']);
const aiKinds=['advertising','newsletter','social'];
const normalize=value=>String(value||'').normalize('NFKC').toLowerCase();
// Anfang und Ende genügen zum Einordnen. Das Einlesen langer Texte dauert auf der PS4 über eine Minute je Mail;
// die Schutzprüfung auf Rechnungen, Verträge und Codes läuft weiterhin über den vollständigen Text.
const EXCERPT=2400;
const mailExcerpt=text=>text.length<=EXCERPT?text:text.slice(0,1800)+'\n[Auszug gekürzt]\n'+text.slice(-600);
const hasTrackingNumber=full=>[...full.matchAll(/\b(?:sendungsnummer|paketnummer|tracking(?:nummer| number| code)?|shipment number)(?:\s*[:#]\s*|\s+)([A-Z0-9-]{6,40})\b/gi)]
  .some(match=>/\d/.test(match[1]));
function defaults(){
  return {enabled:false,categories:Object.fromEntries(Object.keys(categories).map(key=>[key,{
    action:'keep',days:key==='delivery'?28:14,keepCodes:true,keepTracking:true,keywords:[]
  }]))};
}
function validateRules(input){
  if(!input||typeof input!=='object'||Array.isArray(input)||typeof input.enabled!=='boolean')
    throw Object.assign(new Error('Ungültige Mailregeln.'),{status:400});
  const rules={enabled:input.enabled,categories:{}};
  for(const key of Object.keys(categories)){
    const rule=input.categories?.[key]??(key==='social'?defaults().categories.social:undefined);
    if(!rule||!['keep','trash'].includes(rule.action)||!Number.isInteger(rule.days)||rule.days<0||rule.days>365||
      typeof rule.keepCodes!=='boolean'||typeof rule.keepTracking!=='boolean'||!Array.isArray(rule.keywords)||
      rule.keywords.length>5||rule.keywords.some(word=>typeof word!=='string'||word.trim().length<3||word.length>40))
      throw Object.assign(new Error('Je Kategorie sind 0 bis 365 Tage und bis zu fünf Schlagwörter mit 3 bis 40 Zeichen erlaubt.'),{status:400});
    rules.categories[key]={action:rule.action,days:rule.days,keepCodes:rule.keepCodes,keepTracking:rule.keepTracking,
      keywords:[...new Set(rule.keywords.map(word=>word.trim()))]};
  }
  return rules;
}
function createMailRules({db,account,clock,protectedCorrespondence,parse}){
  db.exec('CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  const key='mail_rules_'+account;
  const saved=db.prepare('SELECT value FROM settings WHERE key=?').get(key);
  let rules=saved?validateRules(JSON.parse(saved.value)):defaults();
  const progressKey='mail_rules_progress_'+account;
  const previous=db.prepare('SELECT value FROM settings WHERE key=?').get(progressKey);
  let progress=previous?JSON.parse(previous.value):null,lastError=null;
  if(progress)progress.stage='Letzter gespeicherter Stand';
  db.exec('CREATE TABLE IF NOT EXISTS mail_rule_checks(account TEXT NOT NULL,message_id TEXT NOT NULL,checked_at INTEGER NOT NULL,category TEXT,PRIMARY KEY(account,message_id));'+
    'CREATE TABLE IF NOT EXISTS mail_rule_suggestions(account TEXT NOT NULL,message_id TEXT NOT NULL,category TEXT NOT NULL,keyword TEXT NOT NULL,PRIMARY KEY(account,message_id,category,keyword));');
  db.exec('CREATE TABLE IF NOT EXISTS mail_rule_moves(account TEXT NOT NULL,message_id TEXT NOT NULL,moved_at INTEGER NOT NULL,category TEXT NOT NULL,PRIMARY KEY(account,message_id))');
  if(!db.prepare('PRAGMA table_info(mail_rule_moves)').all().some(column=>column.name==='verified'))
    db.exec('ALTER TABLE mail_rule_moves ADD COLUMN verified INTEGER NOT NULL DEFAULT 0');
  const senders=createMailSenders({db,account,clock});
  const wasMoved=db.prepare('SELECT 1 FROM mail_rule_moves WHERE account=? AND message_id=? AND verified=1');
  const engineKey='mail_rules_engine_verified_'+account;
  if(!db.prepare('SELECT value FROM settings WHERE key=?').get(engineKey)){
    db.prepare('DELETE FROM mail_rule_checks WHERE account=?').run(account);
    db.prepare('INSERT INTO settings VALUES(?,?)').run(engineKey,'1');
  }
  const revisionKey='mail_rules_revision_'+account;
  if(db.prepare('SELECT value FROM settings WHERE key=?').get(revisionKey)?.value!=='2'){
    db.prepare('DELETE FROM mail_rule_checks WHERE account=?').run(account);
    db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(revisionKey,'2');
  }
  function persist(){db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(progressKey,JSON.stringify(progress));}
  const checked=db.prepare('SELECT checked_at,category FROM mail_rule_checks WHERE account=? AND message_id=?');
  const remember=db.prepare('INSERT INTO mail_rule_checks VALUES(?,?,?,?) ON CONFLICT(account,message_id) DO UPDATE SET checked_at=excluded.checked_at,category=excluded.category');
  const saveSuggestion=db.prepare('INSERT OR IGNORE INTO mail_rule_suggestions VALUES(?,?,?,?)');
  // UID -> time until which a regular run can skip it without fetching its metadata again
  // (Infinity once checked). Only valid for one INBOX UIDVALIDITY and one set of rules.
  const settled=new Map();
  let settledValidity=null;
  // Wiederholt gescheiterte Mails warten länger (10 Minuten, 1 Stunde, dann 1 Tag).
  const failed=new Map();
  // Scheitert ein Stapel, prüft HOM einen Tag lang einzeln, statt jeden Stapel doppelt zu bezahlen.
  let singleUntil=0;
  const isProtected=message=>protectedCorrespondence(message)||['\\Flagged','\\Answered','\\Draft','\\Deleted'].some(flag=>message.flags?.has(flag))||
    message.labels?.has('\\Important')||message.labels?.has('Paperless-importiert');
  function status(){
    return {rules,progress,lastError,totals:db.prepare('SELECT COALESCE(SUM(verified=1),0) AS moved,COALESCE(SUM(verified=0),0) AS legacy FROM mail_rule_moves WHERE account=?').get(account),suggestions:db.prepare(
      'SELECT category,keyword,COUNT(*) AS occurrences FROM mail_rule_suggestions WHERE account=? GROUP BY category,keyword HAVING COUNT(*)>=3 ORDER BY occurrences DESC,keyword LIMIT 8'
    ).all(account)};
  }
  function save(input){
    const next=validateRules(input);
    db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,JSON.stringify(next));
    if(aiKinds.some(kind=>JSON.stringify(rules.categories[kind].keywords)!==JSON.stringify(next.categories[kind].keywords)))senders.reset();
    rules=next;
    db.prepare('DELETE FROM mail_rule_checks WHERE account=?').run(account);
    settled.clear();
    return status();
  }
  async function sync(client,mailboxes,garlic,{fullSince=0}={}){
    const snapshot=JSON.stringify(rules),policy=JSON.parse(snapshot);
    const trash=mailboxes.find(box=>box.specialUse==='\\Trash')?.path;
    if(!trash||!client.capabilities.has('MOVE'))throw new Error('Gmail-Papierkorb ist nicht verfügbar.');
    // Nur eine Starthilfe: Scheitert sie, lernt HOM aus den laufenden KI-Urteilen und versucht es später erneut.
    try{await senders.importTrash(client,trash);}catch{}
    const lock=await client.getMailboxLock('INBOX');
    progress={stage:'Posteingang lesen',checked:0,learned:0,moved:0,remaining:0,total:0,scanned:0,processed:0,startedAt:clock(),updatedAt:clock(),finishedAt:null};
    lastError=null;
    const checkpoint=()=>{progress.updatedAt=clock();persist();};
    // Negative timestamps are deferred attempts, not completed checks.
    const settle=(message,until)=>{if(!fullSince)settled.set(message.uid,until);};
    const retry=(message,at=clock()+600000,category=null)=>{remember.run(account,message.emailId,-at,category);settle(message,at);};
    const retryFailed=message=>{
      const attempts=(failed.get(message.emailId)||0)+1;
      failed.set(message.emailId,attempts);
      retry(message,clock()+[600000,3600000,DAY][Math.min(attempts,3)-1]);
    };
    const trackingNumber=hasTrackingNumber;
    const candidates=[];
    let successes=0,failures=0,lastFailure=null;
    // Keep the IMAP socket busy while the local model works, so long AI waits cannot drop the connection.
    async function keepAlive(work){
      const timer=typeof client.noop==='function'?setInterval(()=>{client.noop().catch(()=>{});},60000):null;
      try{return await work();}finally{clearInterval(timer);}
    }
    async function finish(item,category){
      if(JSON.stringify(rules)!==snapshot)return;
      const {message,coupon,full}=item;
      if(category){
        // A trash rule that is not yet due: remember the category and come back when it is,
        // instead of marking the mail read (read mails are never revisited by the regular run).
        const rule=policy.categories[category],received=+new Date(message.internalDate);
        const exempt=(rule.keepCodes&&coupon&&!couponExpired(coupon.expires,clock()))||(rule.keepTracking&&trackingNumber(full));
        if(rule.action==='trash'&&!exempt&&message.internalDate&&Number.isFinite(received)&&clock()-received<rule.days*DAY){
          retry(message,received+rule.days*DAY,category);
          progress.processed++;progress.remaining--;checkpoint();
          return;
        }
      }
      const markRead=async latest=>{
        if(JSON.stringify(rules)!==snapshot||latest?.emailId!==message.emailId||!(latest.labels instanceof Set)||!(latest.flags instanceof Set)||
          isProtected(latest)||latest.flags?.has('\\Seen'))return;
        if(!await client.messageFlagsAdd(latest.uid,['\\Seen'],uid))
          throw new Error('Gmail-Lesestatus konnte nicht gesetzt werden.');
      };

      if(category){
        const rule=policy.categories[category],received=+new Date(message.internalDate);
        if(rule.action==='trash'&&!(rule.keepCodes&&coupon&&!couponExpired(coupon.expires,clock()))&&
          !(rule.keepTracking&&trackingNumber(full))&&message.internalDate&&Number.isFinite(received)&&clock()-received>=rule.days*DAY){
          const latest=await client.fetchOne(message.uid,meta,uid);
          if(latest&&latest.emailId===message.emailId&&latest.flags instanceof Set&&latest.labels instanceof Set&&
            (fullSince||!latest.flags.has('\\Seen'))&&!isProtected(latest)&&
            JSON.stringify(latest.envelope)===JSON.stringify(message.envelope)&&JSON.stringify(rules)===snapshot){
            const moved=await client.messageMove(message.uid,trash,uid);
            if(!moved)throw new Error('Mail konnte nicht in den Papierkorb verschoben werden.');
            // Gmail may acknowledge UID MOVE even when the source UID no longer exists.
            // Confirm the destination and stable Gmail ID before recording success.
            if(client.mailboxOpen){
              try{
                await client.mailboxOpen(trash);
                const found=await client.search({emailId:message.emailId},uid);
                if(found?.length!==1)throw new Error('Gmail hat die Mail nicht im Papierkorb bestätigt.');
                const destination=await client.fetchOne(found[0],meta,uid);
                if(!destination||destination.emailId!==message.emailId)
                  throw new Error('Gmail hat die Mail nicht im Papierkorb bestätigt.');
                await markRead(destination);
              }finally{await client.mailboxOpen('INBOX');}
            }
            db.prepare('INSERT INTO mail_rule_moves(account,message_id,moved_at,category,verified) VALUES(?,?,?,?,1) ON CONFLICT(account,message_id) DO UPDATE SET moved_at=excluded.moved_at,category=excluded.category,verified=1').run(account,message.emailId,clock(),category);
            progress.moved++;
          }
        }else if(aiKinds.includes(category)&&
          !(rule.keepCodes&&coupon&&!couponExpired(coupon.expires,clock()))&&
          !(rule.keepTracking&&trackingNumber(full))&&JSON.stringify(rules)===snapshot){
          await markRead(await client.fetchOne(message.uid,meta,uid));
        }
      }
      remember.run(account,message.emailId,clock(),category);
      settle(message,Infinity);
      progress.checked++;progress.processed++;progress.remaining--;
      checkpoint();
    }
    async function flush(){
      if(!candidates.length)return;
      const batch=candidates.splice(0);
      progress.stage='KI prüft '+batch.length+' Mails';checkpoint();
      // The mail text is sent once, as numbered excerpts the model quotes from by index;
      // sending it a second time as plain text doubled the load on the local model.
      const inputs=batch.map(item=>{
        const subject=String(item.mail.subject||'').slice(0,400),text=mailExcerpt(item.text.replace(/[^\S\n]+/g,' ').replace(/ ?\n(?: ?\n)+ ?/g,'\n'));
        return {subject,mailingList:Boolean(item.mail.headers?.has('list-unsubscribe')||item.mail.headers?.has('list-id')),
          evidenceOptions:[subject.slice(0,300),...(text.match(/[\s\S]{10,300}/g)||[])].filter(quote=>quote.trim().length>=10),
          rules:Object.fromEntries(aiKinds.map(key=>[key,{keywords:policy.categories[key].keywords}]))};
      });
      let results=null;
      if(garlic.classifyMails&&inputs.length>1){
        try{results=await keepAlive(()=>garlic.classifyMails(inputs));}
        catch(error){
          if(!RETRYABLE.has(error.code)){for(const item of batch)retry(item.message);throw error;}
          singleUntil=clock()+DAY;
        }
      }
      for(let index=0;index<batch.length;index++){
        const item=batch[index];
        let result=results?.[index];
        if(!results){
          // Classify one by one: a mail the model cannot handle in time is deferred alone
          // and the rest of the batch still makes progress.
          if(inputs.length>1){progress.stage='KI-Einzelprüfung '+(index+1)+' von '+inputs.length;checkpoint();}
          try{result=await keepAlive(()=>garlic.classifyMail(inputs[index]));}
          catch(error){
            if(!RETRYABLE.has(error.code)){for(const rest of batch.slice(index))retry(rest.message);throw error;}
            retryFailed(item.message);failures++;lastFailure=error;
            progress.processed++;progress.remaining--;checkpoint();
            continue;
          }
        }
        successes++;failed.delete(item.message.emailId);
        const quote=Number.isInteger(result?.evidence_index)?inputs[index].evidenceOptions[result.evidence_index]:result?.evidence;
        const evidence=normalize(quote);
        let category=null;
        if(result?.kind==='keep')senders.learn(item.message,'keep');
        if(aiKinds.includes(result?.kind)&&evidence.length>=10&&evidence.length<=350&&normalize(item.full).includes(evidence)){
          category=result.kind;
          senders.learn(item.message,category);
          for(const word of (Array.isArray(result.keywords)?result.keywords:[]).slice(0,3)){
            if(typeof word==='string'&&/^[\p{L} -]{3,32}$/u.test(word)&&normalize(item.text).includes(normalize(word)))
              saveSuggestion.run(account,item.message.emailId,category,normalize(word).trim());
          }
        }
        await finish(item,category);
      }
    }
    try{
      const ids=await client.search(fullSince?{all:true}:{seen:false},uid);
      progress.total=ids.length;checkpoint();
      const validity=String(client.mailbox?.uidValidity??'');
      if(validity!==settledValidity){settled.clear();settledValidity=validity;}
      // Regular runs only fetch metadata for mails that still need a decision.
      const fresh=fullSince?ids:ids.filter(id=>!(settled.get(id)>clock()));
      progress.scanned+=ids.length-fresh.length;progress.processed+=ids.length-fresh.length;
      const promotions=new Set(await client.search({gmraw:'category:promotions'},uid));
      const social=new Set(await client.search({gmraw:'category:social'},uid)),pending=[];
      for(let offset=0;offset<fresh.length;offset+=2000){
        const messages=await client.fetchAll(fresh.slice(offset,offset+2000),meta,uid);
        for(const message of messages){
          progress.scanned++;
          if(!message.emailId){progress.processed++;continue;}
          // Liegt eine von HOM verschobene Mail wieder im Posteingang, hat sie jemand zurückgeholt. Sie bleibt dort.
          if(wasMoved.get(account,message.emailId)){
            senders.learn(message,'keep');
            remember.run(account,message.emailId,clock(),null);settle(message,Infinity);progress.processed++;continue;
          }
          const row=checked.get(account,message.emailId),checkedAt=row?.checked_at||0;
          if(checkedAt>0&&!fullSince)settle(message,Infinity);
          else if(checkedAt<0&&clock() < -checkedAt)settle(message,-checkedAt);
          if(!fullSince&&message.flags?.has('\\Seen')||
            checkedAt>0&&(!fullSince||checkedAt>=fullSince)||
            checkedAt<0&&clock() < -checkedAt){progress.processed++;continue;}
          if(isProtected(message)||message.size>512*1024){remember.run(account,message.emailId,clock(),null);settle(message,Infinity);progress.processed++;continue;}
          pending.push({message,checkedAt,known:checkedAt<0&&categories[row?.category]?row.category:null});
        }
        progress.remaining=pending.length;checkpoint();
      }
      // Neue Mails zuerst. Zurückgestellte (negative Zeit) folgen nach Fälligkeit, damit sie nichts blockieren.
      pending.sort((a,b)=>Number(a.checkedAt<0)-Number(b.checkedAt<0)||b.checkedAt-a.checkedAt||Number(promotions.has(b.message.uid)||social.has(b.message.uid))-Number(promotions.has(a.message.uid)||social.has(a.message.uid))||b.message.uid-a.message.uid);
      let inspected=0,classifications=0;
      for(const {message,known} of pending){
        if(inspected>=500||classifications>=32)break;
        if(JSON.stringify(rules)!==snapshot)break;
        inspected++;progress.stage='Nachrichteninhalt lesen';
        const raw=await client.fetchOne(message.uid,{source:true},uid);
        if(!raw?.source||raw.emailId!==message.emailId||raw.source.length>512*1024){retry(message);continue;}
        const mail=await parse(raw.source),text=String(mail.text||''),full=String(mail.subject||'')+'\n'+text;
        const coupon=findCoupon(mail.subject,text),item={message,mail,text,full,coupon};
        if(text.length<20||mail.inReplyTo||mail.references?.length||protectedText(mail.subject,text)||
          mail.attachments?.some(file=>!(file.contentDisposition==='inline'&&file.contentId&&/^image\//i.test(file.contentType||'')))){
          await finish(item,null);continue;
        }
        const category=coupon?'coupon':deliveryNotice(message)?'delivery':null;
        if(category){await finish(item,category);continue;}
        // Already classified earlier and only waiting for its retention period: no second AI call.
        if(known){await finish(item,known);continue;}
        const received=+new Date(message.internalDate);
        const rulesForMessage=aiKinds.map(key=>policy.categories[key])
          .filter(rule=>!(rule.keepTracking&&trackingNumber(full)));
        const actionable=message.internalDate&&Number.isFinite(received)&&
          rulesForMessage.some(rule=>rule.action==='keep'||clock()-received>=rule.days*DAY);
        // Mailing-list headers and Gmail categories are hints, never prerequisites.
        if(!actionable){
          const next=rulesForMessage.map(rule=>received+rule.days*DAY).filter(at=>at>clock());
          if(next.length&&message.internalDate){
            retry(message,Math.min(...next));progress.processed++;progress.remaining--;checkpoint();
          }else await finish(item,null);
          continue;
        }
        // Absender, die laut KI immer nur Werbung oder Rundmails schicken, brauchen keine neue Anfrage.
        const bulk=Boolean(mail.headers?.has('list-unsubscribe')||mail.headers?.has('list-id')||promotions.has(message.uid)||social.has(message.uid));
        const learned=senders.recognise(message,{bulk,rules:policy.categories});
        if(learned){progress.learned++;await finish(item,learned);continue;}
        if(candidates.reduce((sum,item)=>sum+Math.min(item.text.length,EXCERPT),0)+Math.min(text.length,EXCERPT)>2*EXCERPT)await flush();
        candidates.push(item);classifications++;
        if(candidates.length>=4||clock()<singleUntil)await flush();
      }
      await flush();
      // Only a run in which the model handled nothing at all counts as a failure.
      if(failures&&!successes)throw lastFailure;
      if(failures)lastError=failures+(failures===1?' Mail wurde':' Mails wurden')+' von der KI nicht rechtzeitig geprüft und werden in zehn Minuten erneut versucht.';
      progress.stage=progress.remaining?'Stapel abgeschlossen – Prüfung wird fortgesetzt':'Posteingang vollständig geprüft';
      progress.finishedAt=clock();
    }catch(error){
      lastError=error.code==='garlic_timeout'?'Die KI-Prüfung hat das Zeitlimit überschritten. Der nächste Durchlauf versucht es erneut.':
        error.code==='garlic_unreachable'?'Die KI ist derzeit nicht erreichbar.':'Mailprüfung fehlgeschlagen. Verbindung und KI-Status prüfen.';
      progress.stage='Prüfung unterbrochen';
      throw error;
    }finally{try{checkpoint();}finally{lock.release();}}
  }
  return {status,save,sync};
}
module.exports={createMailRules,validateRules,defaults,categories,hasTrackingNumber};

