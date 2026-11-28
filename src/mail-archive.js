'use strict';

const ARCHIVED_MAIL_LABEL='Paperless-importiert';
const HOLD_MS=14*86400000;
const uid={uid:true};
const metadata={flags:true,labels:true,envelope:true,threadId:true};
const isRead=message=>message.flags?.has('\\Seen');

function createArchivedMailCleanup({db,account,clock,isProtected}) {
  db.exec('CREATE TABLE IF NOT EXISTS mail_triage_archive (account TEXT NOT NULL, message_id TEXT NOT NULL, observed_at INTEGER NOT NULL, state TEXT NOT NULL, PRIMARY KEY(account,message_id))');
  const lookup=db.prepare('SELECT observed_at,state FROM mail_triage_archive WHERE account=? AND message_id=?');
  const save=db.prepare('INSERT OR IGNORE INTO mail_triage_archive (account,message_id,observed_at,state) VALUES(?,?,?,\'retained\')');
  const trashed=db.prepare("UPDATE mail_triage_archive SET state='trashed' WHERE account=? AND message_id=?");
  const counts=db.prepare('SELECT state,COUNT(*) AS total FROM mail_triage_archive WHERE account=? GROUP BY state');

  async function sync(client,mailboxes) {
    const allMail=mailboxes.find(box=>box.specialUse==='\\All')?.path;
    if (!allMail) throw new Error('Die Gmail-Ansicht Alle Nachrichten ist über IMAP nicht verfügbar.');
    const trash=mailboxes.find(box=>box.specialUse==='\\Trash')?.path;
    if (!trash||!client.capabilities.has('MOVE')) throw new Error('Gmail-Papierkorb oder IMAP MOVE fehlt.');
    const lock=await client.getMailboxLock(allMail);
    try {
      const ids=await client.search({gmraw:`label:${ARCHIVED_MAIL_LABEL}`},uid);
      if (!ids?.length) return;
      const messages=(await client.fetchAll(ids,metadata,uid)).filter(message=>
        message.emailId&&message.labels?.has(ARCHIVED_MAIL_LABEL)&&!message.flags?.has('\\Deleted'));
      const untracked=messages.filter(message=>!lookup.get(account,message.emailId));
      const unread=untracked.filter(message=>!isRead(message));
      if (unread.length&&!await client.messageFlagsAdd(unread.map(message=>message.uid),['\\Seen'],uid)) {
        throw new Error('Importierte Gmail-Nachrichten konnten nicht als gelesen markiert werden.');
      }
      for (const message of untracked) save.run(account,message.emailId,clock());
      for (const message of messages) {
        const row=lookup.get(account,message.emailId);
        if (!row||row.state==='trashed'||clock()-row.observed_at<HOLD_MS||!isRead(message)||isProtected(message)) continue;
        const latest=await client.fetchOne(message.uid,metadata,uid);
        if (!latest||latest.emailId!==message.emailId||!latest.labels?.has(ARCHIVED_MAIL_LABEL)||!isRead(latest)||isProtected(latest)) continue;
        if (!await client.messageMove(message.uid,trash,uid)) throw new Error('Archivierte Gmail-Nachricht konnte nicht in den Papierkorb verschoben werden.');
        trashed.run(account,message.emailId);
      }
    } finally {lock.release();}
  }

  return {sync,status:()=>Object.fromEntries(counts.all(account).map(row=>[row.state,row.total]))};
}

module.exports={ARCHIVED_MAIL_LABEL,createArchivedMailCleanup};
