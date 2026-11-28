'use strict';

const DELIVERY_AGE_MS=28*86400000;
const MAX_MOVES_PER_RUN=100;
const DELIVERY_FOLDER='HOM-Paketstatus';
const subjectSearch='-is:starred -is:important {subject:paket subject:sendung subject:lieferung subject:versand subject:versandt subject:zugestellt subject:abholung subject:abholbereit subject:geliefert subject:unterwegs subject:shipped subject:shipment subject:delivery subject:delivered subject:"out for delivery"}';
const protectedSubject=/rechnung|zahlungs|beleg|mahnung|retoure|rücksend|rückerstatt|erstattung|storni|widerruf|reklamat|beschädig|verspät|verzöger|fehlgeschlagen|fehlgeleitet|verloren|vermisst|nicht\s+(?:zugestellt|geliefert)|unzustellbar|zustellversuch|zustellproblem|problem|bestell(?:bestätigung|eingang)|invoice|payment|receipt|refund|return|cancel|damaged|delayed|exception|failed|missing|lost|not delivered|undeliverable|delivery attempt|action required|handlungsbedarf/i;
const shipmentContext=/paket|sendung|lieferung|versand|\bparcel\b|\bpackage\b|\bshipment\b|\bdelivery\b/i;
const deliveryStatus=/angekündigt|unterwegs|versandbestätigung|versandt|verschickt|wurde versendet|ist auf dem weg|voraussichtlich|wird.{0,40}zugestellt|kommt (heute|morgen|am |zwischen )|zugestellt|geliefert|übergeben|abgeholt|abholbereit|zur abholung|zustellung (heute|morgen|am |zwischen )|\bshipped\b|\bdelivered\b|out for delivery|on (?:its|the) way|ready for pickup|scheduled delivery|estimated delivery/i;
const carrierOrAmazon=/(?:^|\.)(?:amazon\.(?:de|com|co\.uk|fr|it|es|nl)|dhl\.(?:de|com)|dpd\.(?:de|com)|myhermes\.de|hermesworld\.com|ups\.com|fedex\.com|gls(?:-group)?\.(?:de|com|eu)|deutschepost\.de)$/i;
const uid={uid:true};
const metadata={flags:true,labels:true,envelope:true,threadId:true,internalDate:true,bodyStructure:true};

function hasAttachment(part) {
  return Boolean(part&&(part.disposition==='attachment'||
    ((part.dispositionParameters?.filename||part.parameters?.name)&&part.disposition!=='inline')||part.childNodes?.some(hasAttachment)));
}

function deliveryNotice(message) {
  const subject=String(message.envelope?.subject||'').normalize('NFKC');
  if (protectedSubject.test(subject)||!deliveryStatus.test(subject)) return false;
  const domain=String(message.envelope?.from?.[0]?.address||'').split('@').at(-1);
  return shipmentContext.test(subject)||carrierOrAmazon.test(domain);
}

function canArchiveNotice(message) {
  const subject=String(message.envelope?.subject||'');
  const sender=String(message.envelope?.from?.[0]?.address||'').split('@').at(-1);
  return carrierOrAmazon.test(sender)&&!message.envelope?.inReplyTo&&
    !/^\s*(?:re|aw|fw|fwd|wg):/i.test(subject)&&!/abholbereit|zur abholung|pick.?up/i.test(subject)&&
    message.bodyStructure&&!hasAttachment(message.bodyStructure)&&deliveryNotice(message);
}

function eligibleForTrash(message,now) {
  const received=+new Date(message.internalDate);
  return Boolean(message.internalDate&&Number.isFinite(received)&&now-received>=DELIVERY_AGE_MS&&
    message.bodyStructure&&!hasAttachment(message.bodyStructure)&&deliveryNotice(message));
}

function createDeliveryCleanup({db,account,clock,isProtected}) {
  db.exec('CREATE TABLE IF NOT EXISTS mail_triage_delivery (account TEXT NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY(account,message_id))');
  const moved=db.prepare('SELECT 1 FROM mail_triage_delivery WHERE account=? AND message_id=?');
  const remember=db.prepare('INSERT OR IGNORE INTO mail_triage_delivery VALUES(?,?)');
  const count=db.prepare('SELECT COUNT(*) AS total FROM mail_triage_delivery WHERE account=?');
  let inboxArchived=0;

  async function archiveInbox(client,mailboxes) {
    if (!client.capabilities.has('MOVE')) throw new Error('Gmail IMAP MOVE fehlt.');
    const lock=await client.getMailboxLock('INBOX');
    try {
      const ids=await client.search({gmraw:'in:inbox '+subjectSearch},uid);
      if (!ids?.length) return;
      let movedInRun=0;
      const folder=mailboxes.find(box=>box.path===DELIVERY_FOLDER);
      let folderExists=Boolean(folder);
      for (let start=0;start<ids.length&&movedInRun<MAX_MOVES_PER_RUN;start+=100) {
        for (const message of await client.fetchAll(ids.slice(start,start+100),metadata,uid)) {
          if (movedInRun>=MAX_MOVES_PER_RUN) break;
          if (!message.emailId||moved.get(account,message.emailId)||isProtected(message)||!canArchiveNotice(message)) continue;
          const latest=await client.fetchOne(message.uid,metadata,uid);
          if (!latest||latest.emailId!==message.emailId||isProtected(latest)||!canArchiveNotice(latest)) continue;
          if (!folderExists) {
            await client.mailboxCreate(DELIVERY_FOLDER);
            folderExists=true;
          }
          if (latest.flags?.has('\\Seen')&&!await client.messageFlagsRemove(latest.uid,['\\Seen'],uid))
            throw new Error('Paketmeldung konnte nicht als ungelesen markiert werden.');
          if (!await client.messageMove(latest.uid,DELIVERY_FOLDER,uid))
            throw new Error('Paketmeldung konnte nicht archiviert werden.');
          inboxArchived++;
          movedInRun++;
        }
      }
    } finally {lock.release();}
  }

  async function sync(client,mailboxes) {
    const allMail=mailboxes.find(box=>box.specialUse==='\\All')?.path;
    const trash=mailboxes.find(box=>box.specialUse==='\\Trash')?.path;
    if (!allMail||!trash||!client.capabilities.has('MOVE')) throw new Error('Gmail-Archiv oder Papierkorb ist über IMAP nicht verfügbar.');
    const lock=await client.getMailboxLock(allMail);
    try {
      const ids=await client.search({gmraw:'older_than:28d '+subjectSearch},uid);
      if (!ids?.length) return;
      const messages=await client.fetchAll(ids,metadata,uid);
      const eligible=messages.filter(message=>message.emailId&&!moved.get(account,message.emailId)&&
        !isProtected(message)&&eligibleForTrash(message,clock())).slice(0,MAX_MOVES_PER_RUN);
      for (const message of eligible) {
        const latest=await client.fetchOne(message.uid,metadata,uid);
        if (!latest||latest.emailId!==message.emailId||isProtected(latest)||!eligibleForTrash(latest,clock())) continue;
        if (!await client.messageMove(message.uid,trash,uid)) throw new Error('Gmail-Lieferstatus konnte nicht in den Papierkorb verschoben werden.');
        remember.run(account,message.emailId);
      }
    } finally {lock.release();}
  }

  return {sync,archiveInbox,inboxStatus:()=>({folder:DELIVERY_FOLDER,moved:inboxArchived}),status:()=>({trashed:count.get(account).total})};
}

module.exports={createDeliveryCleanup,deliveryNotice};
