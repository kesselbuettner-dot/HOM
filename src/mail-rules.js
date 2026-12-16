'use strict';

const {findCoupon,couponExpired}=require('./mail-coupon');
const {deliveryNotice}=require('./mail-delivery');
const categories={advertising:'Werbung',newsletter:'Newsletter',social:'Soziale Netzwerke',delivery:'Zustellung',coupon:'Gutscheine'};
const DAY=86400000;
const uid={uid:true};
const meta={flags:true,labels:true,envelope:true,threadId:true,size:true,internalDate:true};
const protectedContent=/rechnung|mahnung|vertrags|bestellbestätigung|zahlungs|beitrags|kündigung|kontoauszug|sicherheitswarnung|anmeldeversuch|bestätigungscode|verification code|payment due|invoice|reklamation|zustellproblem|nicht zugestellt|fehlgeschlagen/i;
const normalize=value=>String(value||'').normalize('NFKC').toLowerCase();
const mailExcerpt=text=>text.length<=6000?text:text.slice(0,4500)+'\n[Auszug gekürzt]\n'+text.slice(-1500);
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
  const checked=db.prepare('SELECT checked_at FROM mail_rule_checks WHERE account=? AND message_id=?');
  const remember=db.prepare('INSERT INTO mail_rule_checks VALUES(?,?,?,?) ON CONFLICT(account,message_id) DO UPDATE SET checked_at=excluded.checked_at,category=excluded.category');
  const saveSuggestion=db.prepare('INSERT OR IGNORE INTO mail_rule_suggestions VALUES(?,?,?,?)');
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
    rules=next;
    db.prepare('DELETE FROM mail_rule_checks WHERE account=?').run(account);
    return status();
  }
  async function sync(client,mailboxes,garlic,{fullSince=0}={}){
    const snapshot=JSON.stringify(rules),policy=JSON.parse(snapshot);
    const trash=mailboxes.find(box=>box.specialUse==='\\Trash')?.path;
    if(!trash||!client.capabilities.has('MOVE'))throw new Error('Gmail-Papierkorb ist nicht verfügbar.');
    const lock=await client.getMailboxLock('INBOX');
    progress={stage:'Posteingang lesen',checked:0,moved:0,remaining:0,total:0,scanned:0,processed:0,startedAt:clock(),updatedAt:clock(),finishedAt:null};
    lastError=null;
    const checkpoint=()=>{progress.updatedAt=clock();persist();};
    // Negative timestamps are deferred attempts, not completed checks.
    const retry=(message,at=clock()+600000)=>remember.run(account,message.emailId,-at,null);
    const trackingNumber=hasTrackingNumber;
    const candidates=[];
    async function finish(item,category){
      if(JSON.stringify(rules)!==snapshot)return;
      const {message,coupon,full}=item;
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
        }else if(['advertising','newsletter','social'].includes(category)&&
          !(rule.keepCodes&&coupon&&!couponExpired(coupon.expires,clock()))&&
          !(rule.keepTracking&&trackingNumber(full))&&JSON.stringify(rules)===snapshot){
          await markRead(await client.fetchOne(message.uid,meta,uid));
        }
      }
      remember.run(account,message.emailId,clock(),category);
      progress.checked++;progress.processed++;progress.remaining--;
      checkpoint();
    }
    async function flush(){
      if(!candidates.length)return;
      progress.stage='KI prüft '+candidates.length+' Mails';checkpoint();
      const inputs=candidates.map(item=>{
        const subject=String(item.mail.subject||'').slice(0,400),text=mailExcerpt(item.text);
        return {subject,text,mailingList:Boolean(item.mail.headers?.has('list-unsubscribe')||item.mail.headers?.has('list-id')),
          evidenceOptions:[subject.slice(0,300),...(text.match(/[\s\S]{10,300}/g)||[])].filter(quote=>quote.length>=10),rules:policy.categories};
      });
      let results;
      try{
        results=garlic.classifyMails?await garlic.classifyMails(inputs):await Promise.all(inputs.map(input=>garlic.classifyMail(input)));
      }catch(error){
        if(error.code==='invalid_response'&&garlic.classifyMails){
          results=[];
          for(let index=0;index<inputs.length;index++){
            progress.stage='KI-Einzelprüfung '+(index+1)+' von '+inputs.length;checkpoint();
            try{results.push(await garlic.classifyMail(inputs[index]));}
            catch(singleError){for(const item of candidates)retry(item.message);throw singleError;}
          }
        }else{for(const item of candidates)retry(item.message);throw error;}
      }
      for(let index=0;index<candidates.length;index++){
        const item=candidates[index],result=results[index];
        const quote=Number.isInteger(result?.evidence_index)?inputs[index].evidenceOptions[result.evidence_index]:result?.evidence;
        const evidence=normalize(quote);
        let category=null;
        if(['advertising','newsletter','social'].includes(result?.kind)&&evidence.length>=10&&evidence.length<=350&&normalize(item.full).includes(evidence)){
          category=result.kind;
          for(const word of (Array.isArray(result.keywords)?result.keywords:[]).slice(0,3)){
            if(typeof word==='string'&&/^[\p{L} -]{3,32}$/u.test(word)&&normalize(item.text).includes(normalize(word)))
              saveSuggestion.run(account,item.message.emailId,category,normalize(word).trim());
          }
        }
        await finish(item,category);
      }
      candidates.length=0;
    }
    try{
      const ids=await client.search(fullSince?{all:true}:{seen:false},uid);
      progress.total=ids.length;checkpoint();
      const promotions=new Set(await client.search({gmraw:'category:promotions'},uid));
      const social=new Set(await client.search({gmraw:'category:social'},uid)),pending=[];
      for(let offset=0;offset<ids.length;offset+=2000){
        const messages=await client.fetchAll(ids.slice(offset,offset+2000),meta,uid);
        for(const message of messages){
          progress.scanned++;
          if(!message.emailId){progress.processed++;continue;}
          const checkedAt=checked.get(account,message.emailId)?.checked_at||0;
          if(!fullSince&&message.flags?.has('\\Seen')||
            checkedAt>0&&(!fullSince||checkedAt>=fullSince)||
            checkedAt<0&&clock() < -checkedAt){progress.processed++;continue;}
          if(isProtected(message)||message.size>512*1024){remember.run(account,message.emailId,clock(),null);progress.processed++;continue;}
          pending.push({message,checkedAt});
        }
        progress.remaining=pending.length;checkpoint();
      }
      pending.sort((a,b)=>a.checkedAt-b.checkedAt||Number(promotions.has(b.message.uid)||social.has(b.message.uid))-Number(promotions.has(a.message.uid)||social.has(a.message.uid))||b.message.uid-a.message.uid);
      let inspected=0,classifications=0;
      for(const {message} of pending){
        if(inspected>=500||classifications>=32)break;
        if(JSON.stringify(rules)!==snapshot)break;
        inspected++;progress.stage='Nachrichteninhalt lesen';
        const raw=await client.fetchOne(message.uid,{source:true},uid);
        if(!raw?.source||raw.emailId!==message.emailId||raw.source.length>512*1024){retry(message);continue;}
        const mail=await parse(raw.source),text=String(mail.text||''),full=String(mail.subject||'')+'\n'+text;
        const coupon=findCoupon(mail.subject,text),item={message,mail,text,full,coupon};
        if(text.length<20||mail.inReplyTo||mail.references?.length||protectedContent.test(full)||
          mail.attachments?.some(file=>!(file.contentDisposition==='inline'&&file.contentId&&/^image\//i.test(file.contentType||'')))){
          await finish(item,null);continue;
        }
        const category=coupon?'coupon':deliveryNotice(message)?'delivery':null;
        if(category){await finish(item,category);continue;}
        const received=+new Date(message.internalDate);
        const rulesForMessage=['advertising','newsletter','social'].map(key=>policy.categories[key])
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
        if(candidates.reduce((sum,item)=>sum+Math.min(item.text.length,6020),0)+Math.min(text.length,6020)>8000)await flush();
        candidates.push(item);classifications++;
        if(candidates.length>=4)await flush();
      }
      await flush();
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

