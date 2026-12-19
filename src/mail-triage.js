'use strict';

const {createHash}=require('node:crypto');
const {readFileSync}=require('node:fs');
const {findCoupon,couponExpired}=require('./mail-coupon');
const {ARCHIVED_MAIL_LABEL,createArchivedMailCleanup}=require('./mail-archive');
const {createDeliveryCleanup,deliveryNotice}=require('./mail-delivery');
const {createMailRules}=require('./mail-rules');

const QUARANTINE='HOM-Werbung-Pruefen';
const COUPON='COUPON!';
const HOLD_MS=14*86400000;
const MAINTENANCE_MS=10*60000;
const MAX_SOURCE=192*1024;
const MAX_NEWSLETTER_SOURCE=512*1024;
const MAX_TEXT=12000;
const BATCH=8;
const FAST_BATCH=48;
const promotionalCampaign=/black[ -]friday|black[ -]week|cyber[ -]monday|\b(?:flash sale|sonderaktion|sale ends|rabattaktion)\b|\b\d{1,2}\s*%\s*(?:rabatt|günstiger|sparen|off)\b/i;
const importantSubject=/\b(?:angebot\s+(?:nr|zur|für|vom)|versicherung|abbuchung|terminbestätigung|kalender|lieferstatus|paket|sendung|zustellung|auftragsannahme)\b|^\s*(?:re|aw|fw|fwd|wg)\s*:/i;
const directOffer=/\b(?:jetzt (?:sparen|shoppen|bestellen|kaufen|sichern)|nur (?:heute|noch bis|bis zum)|rabattaktion|\d{1,2}\s*%\s*(?:rabatt|off|sparen)|shop now)\b/i;

function campaignAdvertising(parsed,isPromotion) {
  const subject=String(parsed?.subject||'');
  const body=String(parsed?.text||'');
  if (!promotionalCampaign.test(subject)||importantSubject.test(subject)||transaction.test(subject)||
      parsed?.inReplyTo||parsed?.references?.length) return false;
  const unsubscribe=parsed?.headers?.has('list-unsubscribe');
  if (!unsubscribe&&!isPromotion) return false;
  if (parsed.attachments?.some(file=>!(file.contentDisposition==='inline'&&file.contentId&&/^image\//i.test(file.contentType||'')))) return false;
  const main=body.split(/\n\s*(?:impressum|datenschutzhinweise|rechtliche hinweise)\s*(?:[:\n]|$)/i)[0];
  return main.length>=20&&!transaction.test(main)&&!importantSubject.test(main.split(/\r?\n/,1)[0])&&directOffer.test(main);
}
const classificationErrors=new Map([
  ['garlic_timeout','Qwen hat bei der Gmail-Prüfung das Zeitlimit überschritten.'],
  ['garlic_unreachable','Der lokale Qwen-Dienst war bei der Gmail-Prüfung nicht erreichbar.'],
  ['garlic_http','Der lokale Qwen-Dienst hat die Gmail-Anfrage mit einem HTTP-Fehler beantwortet.'],
  ['invalid_response','Qwen hat bei der Gmail-Prüfung keine vollständig lesbare JSON-Antwort geliefert.']
]);
const normalize=value=>String(value||'').normalize('NFKC').toLowerCase().replace(/\s+/g,' ').trim();
const transaction=/rechnung|mahnung|vertrags|bestell(?:ung|nummer|bestätigung)|zahlungs|beitrags|fälligkeit|fristablauf|kündigung|lieferbestätigung|auftragsbestätigung|kontoauszug|sicherheitswarnung|anmeldeversuch|bestätigungscode|versandbestätigung|\binvoice\b|order confirmation|payment (?:due|receipt|failed)|security alert|verification code/i;
const promotion=/angebot|rabatt|gutschein|newsletter|sonderaktion|spar(?:en|preis)|\bsale\b|\bdeal[s]?\b|\bdiscount\b|\boffers?\b|\d+\s*%/i;

const isRead=message=>Boolean(message.flags?.has('\\Seen'));

function touched(message,alreadyRead=false) {
  return (!alreadyRead&&isRead(message))||
    ['\\Flagged','\\Answered','\\Draft','\\Deleted'].some(flag=>message.flags?.has(flag))||
    message.labels?.has('\\Important');
}

function decision(parsed,message,isPromotion,includeNewsletters) {
  const subject=String(parsed.subject||'');
  const text=String(parsed.text||'').trim();
  const attachment=parsed.attachments?.some(item=>!includeNewsletters||
    !(item.contentDisposition==='inline'&&item.contentId&&/^image\//i.test(item.contentType||'')));
  if (attachment||text.length<20||(!includeNewsletters&&text.length>MAX_TEXT)||importantSubject.test(subject)||
      parsed.inReplyTo||parsed.references?.length||transaction.test(subject+'\n'+text)) return null;
  const bulk=parsed.headers?.has('list-unsubscribe')||/\b(?:bulk|list)\b/i.test(String(parsed.headers?.get('precedence')||''));
  const mailingList=includeNewsletters&&(bulk||parsed.headers?.has('list-id'));
  if (!(isPromotion||bulk||mailingList)||(!includeNewsletters&&!promotion.test(subject+'\n'+text))) return null;
  const from=message.envelope?.from?.[0];
  return {subject:subject.slice(0,400),sender:String(from?.address||'').slice(0,260),text:text.slice(0,MAX_TEXT),
    ...(includeNewsletters?{mailingList:Boolean(mailingList),gmailPromotion:isPromotion}:{})};
}

function confirmedAdvertising(result,text) {
  const evidence=typeof result?.evidence==='string'?normalize(result.evidence):'';
  return result?.kind==='advertising'&&evidence.length>=10&&evidence.length<=350&&normalize(text).includes(evidence);
}

function createMailTriage({db,garlic,config=process.env,clock=Date.now,connect,parse,automaticOverride,inboxCleanupOverride=false,protectedCorrespondence=()=>false}){
  const initiallyEnabled=['preview','quarantine'].includes(config.HOM_MAIL_MODE);
  const mode=config.HOM_MAIL_MODE==='quarantine'?'quarantine':'preview';
  let automatic=automaticOverride??initiallyEnabled;
  let activated=initiallyEnabled||automaticOverride!==undefined;
  const defaultIncludeNewsletters=config.HOM_MAIL_INCLUDE_NEWSLETTERS==='1';
  let inboxCleanup=inboxCleanupOverride;
  const includeCoupons=config.HOM_MAIL_COUPONS==='1';
  const archiveCleanupEnabled=mode==='quarantine'&&config.HOM_MAIL_ARCHIVE_CLEANUP==='1';
  const deliveryCleanupEnabled=mode==='quarantine'&&config.HOM_MAIL_DELIVERY_CLEANUP==='1';
  const sourceLimit=()=>defaultIncludeNewsletters||includeCoupons||inboxCleanup?MAX_NEWSLETTER_SOURCE:MAX_SOURCE;
  const user=String(config.HOM_MAIL_USER||'').trim();
  const secretFile=String(config.HOM_MAIL_PASSWORD_FILE||'').trim();
  const account=createHash('sha256').update(user.toLowerCase()).digest('hex');
  const mailRules=createMailRules({db,account,clock,protectedCorrespondence,
    parse:source=>(parse||require('mailparser').simpleParser)(source,{skipTextLinks:true,skipImageLinks:true})});
  const ready=garlic.ready&&Boolean(user&&secretFile);
  let running=null,timer=null,backlogTimer=null,lastError=null,lastRun=null,fullSince=0;
  let inboxValidity=null;
  let lastMaintenance=-Infinity,maintenanceError=null,deliveryError=null;
  let seenPromotions=null,fastMoved=0;
  const checkedUids=new Set();
  db.exec("CREATE TABLE IF NOT EXISTS mail_triage (account TEXT NOT NULL, message_id TEXT NOT NULL, state TEXT NOT NULL, "+
    "changed_at INTEGER NOT NULL, read_at_move INTEGER, newsletter_checked INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(account,message_id));"+
    "CREATE TABLE IF NOT EXISTS mail_triage_preview (account TEXT NOT NULL, message_id TEXT NOT NULL, subject TEXT NOT NULL, PRIMARY KEY(account,message_id));"+
    "CREATE TABLE IF NOT EXISTS mail_triage_coupon (account TEXT NOT NULL, message_id TEXT NOT NULL, expires TEXT, PRIMARY KEY(account,message_id));");
  const columns=db.prepare('PRAGMA table_info(mail_triage)').all().map(column=>column.name);
  if (!columns.includes('read_at_move')) {
    db.exec('ALTER TABLE mail_triage ADD COLUMN read_at_move INTEGER');
  }
  if (!columns.includes('newsletter_checked')) {
    db.exec('ALTER TABLE mail_triage ADD COLUMN newsletter_checked INTEGER NOT NULL DEFAULT 0');
  }
  if (!columns.includes('campaign_checked')) db.exec('ALTER TABLE mail_triage ADD COLUMN campaign_checked INTEGER NOT NULL DEFAULT 0');
  const lookup=db.prepare('SELECT state,changed_at,read_at_move,newsletter_checked,campaign_checked FROM mail_triage WHERE account=? AND message_id=?');
  const campaignChecked=db.prepare('UPDATE mail_triage SET campaign_checked=1 WHERE account=? AND message_id=?');
  const write=db.prepare('INSERT INTO mail_triage (account,message_id,state,changed_at,read_at_move,newsletter_checked) VALUES(?,?,?,?,?,?) '+
    'ON CONFLICT(account,message_id) DO UPDATE SET state=excluded.state,changed_at=excluded.changed_at,read_at_move=excluded.read_at_move,newsletter_checked=excluded.newsletter_checked');
  const set=(id,state,readAtMove=null,newsletters=defaultIncludeNewsletters)=>write.run(account,id,state,clock(),readAtMove,Number(newsletters));
  const couponLookup=db.prepare('SELECT expires FROM mail_triage_coupon WHERE account=? AND message_id=?');
  const saveCoupon=db.prepare('INSERT OR REPLACE INTO mail_triage_coupon (account,message_id,expires) VALUES(?,?,?)');
  const dueCoupons=db.prepare("SELECT c.message_id,c.expires FROM mail_triage_coupon c JOIN mail_triage t USING(account,message_id) "+
    "WHERE c.account=? AND c.expires IS NOT NULL AND t.state='coupon'");
  const archiveCleanup=archiveCleanupEnabled?createArchivedMailCleanup({db,account,clock,isProtected:message=>
    protectedCorrespondence(message)||touched(message,true)||message.labels?.has(COUPON)||lookup.get(account,message.emailId)?.state==='coupon'}):null;
  const deliveryCleanup=mode==='quarantine'?createDeliveryCleanup({db,account,clock,isProtected:message=>
    protectedCorrespondence(message)||touched(message,true)||message.labels?.has(COUPON)||message.labels?.has(ARCHIVED_MAIL_LABEL)||
    lookup.get(account,message.emailId)?.state==='coupon'}):null;
  const uid={uid:true};
  const protectedMeta={flags:true,labels:true,envelope:true,threadId:true};
  const meta={...protectedMeta,size:true};

  async function open(pass){
    if (connect) return connect(user,pass);
    const {ImapFlow}=require('imapflow');
    const client=new ImapFlow({host:'imap.gmail.com',port:993,secure:true,auth:{user,pass},logger:false,
      connectionTimeout:15000,greetingTimeout:15000,socketTimeout:300000,disableAutoIdle:true});
    client.on('error',()=>{});
    try {await client.connect();return client;} catch (error) {client.close();throw error;}
  }

  async function labelCoupon(client,message,coupon){
    const latest=await client.fetchOne(message.uid,protectedMeta,uid);
    if (!latest||latest.emailId!==message.emailId||protectedCorrespondence(latest)||latest.flags?.has('\\Deleted')) return false;
    if (!latest.labels?.has(COUPON)&&!await client.messageFlagsAdd(message.uid,[COUPON],{...uid,useLabels:true})) {
      throw new Error('Gmail-Gutscheinlabel konnte nicht gesetzt werden.');
    }
    saveCoupon.run(account,message.emailId,coupon.expires);
    set(message.emailId,'coupon',Number(isRead(latest)));
    return true;
  }

  async function expireCoupons(client,trash){
    const candidates=new Set(dueCoupons.all(account).filter(row=>
      couponExpired(row.expires,clock())).map(row=>row.message_id));
    if (!candidates.size) return;
    const lock=await client.getMailboxLock(COUPON);
    try {
      const messages=await client.fetchAll({all:true},protectedMeta,uid);
      for (const message of messages) {
        if (!candidates.has(message.emailId)) continue;
        const latest=await client.fetchOne(message.uid,protectedMeta,uid);
        if (!latest||latest.emailId!==message.emailId||protectedCorrespondence(latest)||!latest.labels?.has(COUPON)||touched(latest,true)) continue;
        if (!await client.messageMove(message.uid,trash,uid)) throw new Error('Abgelaufener Gutschein konnte nicht verschoben werden.');
        set(message.emailId,'trashed');
      }
    } finally {lock.release();}
  }

  async function readMessage(client,message){
    const source=await client.fetchOne(message.uid,{source:true},uid);
    if (!source?.source||source.emailId!==message.emailId) return undefined;
    if (source.source.length>sourceLimit()) return null;
    const parseMail=parse||require('mailparser').simpleParser;
    try {return await parseMail(source.source,{skipTextLinks:true,skipImageLinks:true});}
    catch {return null;}
  }

  function couponFrom(parsed){
    if (!parsed) return null;
    const text=String(parsed.text||'');
    const withoutFutureOrderOffers=text.replace(/\b(?:für|bei|auf)\s+(?:(?:deine|ihre|eure|die|der)[rmn]?\s+)?(?:erste|nächste|kommende)[rmn]?\s+bestellung\b/gi,'');
    if (transaction.test(`${parsed.subject||''}\n${withoutFutureOrderOffers}`)) return null;
    return findCoupon(parsed.subject||'',text);
  }

  async function quarantine(client,mailboxes){
    const trash=mailboxes.find(item=>item.specialUse==='\\Trash')?.path;
    if (!trash||!client.capabilities.has('MOVE')) throw new Error('Gmail-Papierkorb oder IMAP MOVE fehlt.');
    if (includeCoupons) {
      if (!mailboxes.some(item=>item.path===COUPON)) await client.mailboxCreate(COUPON);
      await expireCoupons(client,trash);
    }
    if (!mailboxes.some(item=>item.path===QUARANTINE)) await client.mailboxCreate(QUARANTINE);
    const eligible=db.prepare("SELECT message_id FROM mail_triage WHERE account=? AND state IN ('pending','held')").all(account);
    if (!eligible.length) return;
    const lock=await client.getMailboxLock(QUARANTINE);
    try {
      const messages=await client.fetchAll({all:true},protectedMeta,uid);
      const candidates=new Set(eligible.map(row=>row.message_id));
      for (const message of messages) {
        if (!candidates.has(message.emailId)) continue;
        const row=lookup.get(account,message.emailId);
        if (protectedCorrespondence(message)) {set(message.emailId,'protected',row.read_at_move);continue;}
        if (includeCoupons&&!couponLookup.get(account,message.emailId)) {
          const parsed=await readMessage(client,message);
          if (parsed===undefined) continue;
          const coupon=couponFrom(parsed);
          if (coupon) {await labelCoupon(client,message,coupon);continue;}
          saveCoupon.run(account,message.emailId,null);
        }
        const alreadyRead=row.read_at_move===1;
        if (touched(message,alreadyRead)) {set(message.emailId,'protected',row.read_at_move??0);continue;}
        if (row.state==='held'&&clock()-row.changed_at<HOLD_MS) continue;
        const latest=await client.fetchOne(message.uid,protectedMeta,uid);
        if (!latest||latest.emailId!==message.emailId) continue;
        if (archiveCleanup&&latest.labels?.has(ARCHIVED_MAIL_LABEL)) continue;
        if (deliveryCleanupEnabled&&deliveryNotice(latest)) continue;
        if (protectedCorrespondence(latest)||touched(latest,alreadyRead)) {set(message.emailId,'protected',row.read_at_move??0);continue;}
        if (row.state==='pending') {set(message.emailId,'held',row.read_at_move);continue;}
        if (!await client.messageMove(message.uid,trash,uid)) throw new Error('Papierkorb-Verschiebung fehlgeschlagen.');
        set(message.emailId,'trashed');
      }
    } finally {lock.release();}
  }

  async function scanInbox(client,tidyInbox){
    const includeNewsletters=defaultIncludeNewsletters||tidyInbox;
    const limit=includeNewsletters||includeCoupons?MAX_NEWSLETTER_SOURCE:MAX_SOURCE;
    const lock=await client.getMailboxLock('INBOX',{readOnly:mode==='preview'});
    try {
      if (client.mailbox.uidValidity!==inboxValidity) {
        inboxValidity=client.mailbox.uidValidity;
        checkedUids.clear();
      }
      const uids=await client.search({all:true},uid);
      const newest=(uids||[]).filter(id=>!checkedUids.has(id)).sort((a,b)=>b-a);
      const promotions=await client.search({gmraw:'category:promotions'},uid);
      const advertising=new Set(promotions||[]);
      seenPromotions=advertising.size;
      if (!newest.length) return;
      const first=newest.slice(0,60);
      const ordered=[...first,...newest.slice(60).filter(id=>advertising.has(id)).slice(0,180),...newest.slice(60)];
      const slots=[...new Set(ordered)].slice(0,300);
      const remember=db.prepare('INSERT OR REPLACE INTO mail_triage_preview VALUES(?,?,?)');
      let checked=0,fast=0,classificationFailure=null;
      for (let index=0;index<slots.length;index+=60) {
        const messages=await client.fetchAll(slots.slice(index,index+60),meta,uid);
        for (const message of messages.sort((a,b)=>b.uid-a.uid)) {
          if (!message.emailId||isRead(message)) continue;
          if (protectedCorrespondence(message)) {checkedUids.add(message.uid);continue;}
          if (archiveCleanup&&message.labels?.has(ARCHIVED_MAIL_LABEL)) {checkedUids.add(message.uid);continue;}
          if ((deliveryCleanupEnabled||tidyInbox)&&deliveryNotice(message)) {checkedUids.add(message.uid);continue;}
          const previous=lookup.get(account,message.emailId);
          const mark=(state,readAtMove)=>{set(message.emailId,state,readAtMove,includeNewsletters);checkedUids.add(message.uid);};
          const alreadyRead=false;
          const retryNewsletter=includeNewsletters&&previous?.state==='kept'&&!previous.newsletter_checked;
          const fastCandidate=(tidyInbox||!isRead(message))&&promotionalCampaign.test(message.envelope?.subject||'');
          const retryCampaign=fastCandidate&&previous?.state==='kept'&&!previous.campaign_checked;
          const retryMove=mode==='quarantine'&&previous&&['candidate','pending'].includes(previous.state);
          const checkCoupon=includeCoupons&&mode==='quarantine'&&(!previous||['kept','protected','candidate','pending'].includes(previous.state))&&
            !couponLookup.get(account,message.emailId);
          if (previous&&!retryMove&&!retryNewsletter&&!checkCoupon&&!retryCampaign) {checkedUids.add(message.uid);continue;}
          if (message.flags?.has('\\Deleted')||!message.size||message.size>limit) {
            if (checkCoupon) saveCoupon.run(account,message.emailId,null);
            if (!previous||retryMove||retryNewsletter) mark('kept');
            else checkedUids.add(message.uid);
            continue;
          }
          const protectedMail=mode==='quarantine'&&touched(message,alreadyRead);
          if (protectedMail&&!checkCoupon) {
            mark('protected',touched(message,true)?0:null);
            continue;
          }
          if (checked>=BATCH&&!fastCandidate&&!checkCoupon) continue;
          const parsed=await readMessage(client,message);
          if (parsed===undefined) continue;
          if (checkCoupon) {
            const coupon=couponFrom(parsed);
            if (coupon) {
              if (await labelCoupon(client,message,coupon)) checkedUids.add(message.uid);
              continue;
            }
            saveCoupon.run(account,message.emailId,null);
          }
          if (previous&&!retryMove&&!retryNewsletter&&!retryCampaign) {checkedUids.add(message.uid);continue;}
          if (protectedMail) {mark('protected',touched(message,true)?0:null);continue;}
          if (!parsed) {mark('kept');continue;}
          const campaign=fastCandidate&&campaignAdvertising(parsed,advertising.has(message.uid));
          if (campaign&&fast>=FAST_BATCH) continue;
          let confirmed=campaign;
          if (campaign) fast++;
          else {
            const input=decision(parsed,message,advertising.has(message.uid),includeNewsletters);
            if (input) {
              if (checked>=BATCH||classificationFailure) continue;
              checked++;
              try {confirmed=confirmedAdvertising(await garlic.classifyMail(input),input.text);}
              catch (error) {classificationFailure=error?.code||'unknown';continue;}
            }
          }
          if (!confirmed) {mark('kept');if (fastCandidate) campaignChecked.run(account,message.emailId);}
          else if (mode==='preview') {
            remember.run(account,message.emailId,String(parsed.subject||'').slice(0,400));
            mark('candidate');
          }
          else {
            const latest=await client.fetchOne(message.uid,protectedMeta,uid);
            if (!latest||latest.emailId!==message.emailId||protectedCorrespondence(latest)||touched(latest,alreadyRead)||
                archiveCleanup&&latest.labels?.has(ARCHIVED_MAIL_LABEL)) {mark('protected',0);}
            else {
              const readAtMove=Number(isRead(latest));
              set(message.emailId,'pending',readAtMove,includeNewsletters);
              if (!await client.messageMove(message.uid,QUARANTINE,uid)) throw new Error('Werbeablage nicht erreichbar.');
              mark('held',readAtMove);
              if (campaign) fastMoved++;
            }
          }
          if (fastCandidate) campaignChecked.run(account,message.emailId);
        }
      }
      if (classificationFailure) throw Object.assign(new Error('Qwen'),{classificationCode:classificationFailure});
    } finally {lock.release();}
  }

  function startFullReview(){
    if(!ready||!activated||mode!=='quarantine'||!mailRules.status().rules.enabled)
      throw Object.assign(new Error('Für die Vollprüfung müssen die Gmail-Mailregeln aktiv sein.'),{status:409});
    if(running||fullSince)throw Object.assign(new Error('Eine Gmail-Prüfung läuft bereits.'),{status:409});
    fullSince=clock();
    return sync();
  }

  function sync(){
    if (!ready||!activated||running) return running;
    const tidyInbox=mode==='quarantine'&&inboxCleanup;
    running=Promise.resolve().then(async()=>{
      let client;
      let stage='Die Gmail-App-Passwortdatei ist leer oder nicht lesbar.';
      try {
        const pass=readFileSync(secretFile,'utf8').replace(/\s+/g,'');
        if (!pass) throw new Error('Gmail-App-Passwort fehlt.');
        stage='Die Gmail-IMAP-Verbindung oder Anmeldung ist fehlgeschlagen.';
        client=await open(pass);
        stage='Die Gmail-IMAP-Erweiterungen sind nicht verfügbar.';
        if (!client.capabilities.has('X-GM-EXT-1')) throw new Error('Gmail-IMAP-Erweiterungen fehlen.');
        stage='Der Gmail-Posteingang konnte nicht vollständig geprüft werden.';
        if(mode==='quarantine'&&mailRules.status().rules.enabled){
          const mailboxes=await client.list();
          // The rules replace the inbox scan and "Posteingang aufräumen", not the background housekeeping:
          // emptying the old ad folder, expiring coupons, Paperless-imported and old delivery mails.
          // It runs at most every ten minutes, so the five-second backlog loop stays fast, and its
          // failure never blocks the rules.
          if(clock()-lastMaintenance>=MAINTENANCE_MS){
            lastMaintenance=clock();
            maintenanceError=null;
            try{
              if(archiveCleanup){
                stage='Als importiert markierte Paperless-Mails konnten nicht vollständig bearbeitet werden.';
                await archiveCleanup.sync(client,mailboxes);
              }
              if(deliveryCleanupEnabled){
                stage='Ältere Paketmeldungen konnten nicht vollständig bearbeitet werden.';
                await deliveryCleanup.sync(client,mailboxes);
              }
              if(includeCoupons||mailboxes.some(box=>box.path===QUARANTINE)){
                stage='Die Werbeablage konnte nicht vollständig bearbeitet werden.';
                await quarantine(client,mailboxes);
              }
            }catch{maintenanceError=stage;}
            stage='Der Gmail-Posteingang konnte nicht vollständig geprüft werden.';
          }
          // Paketmeldungen bei jedem Lauf ablegen, vor den Regeln. Ein Fehler hält die Regeln nicht auf.
          deliveryError=null;
          if(tidyInbox){
            try{await deliveryCleanup.archiveInbox(client,mailboxes);}
            catch{deliveryError='Paketmeldungen konnten nicht aus dem Posteingang verschoben werden.';}
          }
          await mailRules.sync(client,mailboxes,garlic,{fullSince});
          if(!mailRules.status().progress?.remaining)fullSince=0;
          lastError=null;
          return;
        }
        if (mode==='quarantine') {
          const mailboxes=await client.list();
          if (archiveCleanup) {
            stage='Als importiert markierte Paperless-Mails konnten nicht vollständig bearbeitet werden.';
            await archiveCleanup.sync(client,mailboxes);
            stage='Der Gmail-Posteingang konnte nicht vollständig geprüft werden.';
          }
          if (deliveryCleanupEnabled) {
            stage='Ältere Paketmeldungen konnten nicht vollständig bearbeitet werden.';
            await deliveryCleanup.sync(client,mailboxes);
          }
          if (tidyInbox) {
            stage='Paketmeldungen konnten nicht aus dem Posteingang verschoben werden.';
            await deliveryCleanup.archiveInbox(client,mailboxes);
          }
          stage='Der Gmail-Posteingang konnte nicht vollständig geprüft werden.';
          await quarantine(client,mailboxes);
        }
        await scanInbox(client,tidyInbox);
        lastError=null;
      } catch (error) {
        fullSince=0;
        lastError=error?.classificationCode
          ?classificationErrors.get(error.classificationCode)||'Qwen konnte eine Gmail-Nachricht nicht klassifizieren.'
          :mailRules.status().lastError||stage;
      } finally {
        if (client) client.close();
        lastRun=new Date(clock()).toISOString();
        const ruleState=mailRules.status();
        if((fullSince||timer&&automatic)&&!lastError&&ruleState.rules.enabled&&ruleState.progress?.remaining>0){
          clearTimeout(backlogTimer);
          backlogTimer=setTimeout(()=>{backlogTimer=null;if(fullSince||automatic)sync();},5000);
          backlogTimer.unref();
        }
      }
    }).finally(()=>{running=null;});
    return running;
  }

  function status(){
    const counts=Object.fromEntries(db.prepare('SELECT state,COUNT(*) AS total FROM mail_triage WHERE account=? GROUP BY state')
      .all(account).map(row=>[row.state,row.total]));
    const candidates=mode==='preview'?db.prepare("SELECT p.subject FROM mail_triage_preview p JOIN mail_triage t "+
      "ON t.account=p.account AND t.message_id=p.message_id WHERE p.account=? AND t.state='candidate' ORDER BY t.changed_at DESC LIMIT 10")
      .all(account).map(row=>row.subject):[];
    return {mailRules:{...mailRules.status(),ai:garlic.activity?.()??null},mode:activated?mode:'off',ready,automatic,running:Boolean(running),lastRun,lastError:lastError||(mailRules.status().rules.enabled?maintenanceError||deliveryError:null),counts,candidates,folder:QUARANTINE,
      inboxPromotions:seenPromotions,fastMoved,inboxCleanup:mode==='quarantine'&&inboxCleanup,
      inboxCleanupAvailable:mode==='quarantine'&&ready,deliveryInbox:deliveryCleanup?.inboxStatus()??null,
      couponLabel:includeCoupons&&mode==='quarantine'?COUPON:null,archiveCleanup:archiveCleanup?.status()??null,
      deliveryCleanup:deliveryCleanupEnabled?deliveryCleanup.status():null};
  }

  function start(){
    if (!ready||!automatic||timer) return;
    timer=setInterval(()=>{if (automatic) sync();},120000);
    timer.unref();
    sync();
  }

  function stop(){clearInterval(timer);clearTimeout(backlogTimer);timer=null;backlogTimer=null;}
  function setAutomatic(value,persist){
    if (value&&!ready) throw Object.assign(new Error('Gmail und Garlic müssen zuerst eingerichtet sein.'),{status:503});
    if (value===automatic) return;
    persist(value);
    if (value) activated=true;
    automatic=value;
    if (automatic) start();
    else stop();
  }
  function setInboxCleanup(value,persist){
    if (value&&(mode!=='quarantine'||!ready))
      throw Object.assign(new Error('Aktiviert zuerst den Gmail-Modus Werbeablage.'),{status:409});
    if (value===inboxCleanup) return;
    persist(value);
    inboxCleanup=value;
    checkedUids.clear();
    if (value&&automatic) sync();
  }
  function saveRules(input){
    if(input?.enabled&&(mode!=='quarantine'||!ready))
      throw Object.assign(new Error('Gmail-Werbeablage und KI müssen eingerichtet sein.'),{status:409});
    mailRules.save(input);
    return status();
  }
  return {sync,startFullReview,status,start,stop,setAutomatic,setInboxCleanup,saveRules};
}

module.exports={createMailTriage,campaignAdvertising};
