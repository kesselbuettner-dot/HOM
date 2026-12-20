'use strict';

const {createHash}=require('node:crypto');
const KINDS=['advertising','newsletter','social'];
// Klingt der Betreff nach einem eigenen Vorgang, entscheidet immer die KI, auch bei bekannten Werbeabsendern.
const doubtfulSubject=/bestell|auftrag|vertrag|rechnung|beleg|quittung|konto|kunden(?:nummer|daten)|termin|frist|passwort|kennwort|sicherheit|anmeld|buchung|reservier|ticket|fahrkarte|liefer|versand|paket|sendung|guthaben|gutschrift|erstatt|kündig|versicher|police|beitrag|abrechnung|zahlung|steuer|bescheid|mahn|erinnerung|bestätig|änderung|garantie|rückruf|wichtig|persönlich|\b(?:order|receipt|invoice|payment|booking|account|password|security|contract|confirm\w*|appointment|refund|delivery|shipment|important|reminder)\b/i;
const hash=value=>createHash('sha256').update(value).digest('hex');
const address=message=>String(message.envelope?.from?.[0]?.address||'').trim().toLowerCase();
// Nummern und Daten wechseln in sonst gleichen Serienmails.
const subjectKey=message=>String(message.envelope?.subject||'').normalize('NFKC').toLowerCase().replace(/[^\p{L}]+/gu,' ').trim();

// Merkt sich je Absender, wie die KI seine Mails eingeordnet hat. Absender und Betreff liegen nur als Prüfsumme vor.
function createMailSenders({db,account,clock}) {
  db.exec('CREATE TABLE IF NOT EXISTS mail_sender_verdicts(account TEXT NOT NULL,message_id TEXT NOT NULL,sender TEXT NOT NULL,subject TEXT NOT NULL,category TEXT NOT NULL,imported INTEGER NOT NULL DEFAULT 0,at INTEGER NOT NULL,PRIMARY KEY(account,message_id));'+
    'CREATE INDEX IF NOT EXISTS mail_sender_lookup ON mail_sender_verdicts(account,sender);');
  const insert=db.prepare('INSERT INTO mail_sender_verdicts VALUES(?,?,?,?,?,?,?) ON CONFLICT(account,message_id) DO UPDATE SET category=excluded.category,imported=excluded.imported,at=excluded.at WHERE excluded.imported=0');
  const verdicts=db.prepare('SELECT subject,category,imported FROM mail_sender_verdicts WHERE account=? AND sender=?');
  const importKey='mail_senders_imported_'+account;

  function learn(message,kind,imported=0) {
    const sender=address(message);
    if (!sender||!message.emailId||kind!=='keep'&&!KINDS.includes(kind)) return;
    insert.run(account,message.emailId,hash(sender),hash(subjectKey(message)),kind,imported,clock());
  }

  // Liefert eine Kategorie nur, wenn die bisherigen KI-Urteile eindeutig sind, sonst null.
  function recognise(message,{bulk,rules}) {
    const sender=address(message);
    if (!sender||!bulk||doubtfulSubject.test(String(message.envelope?.subject||''))) return null;
    // Jede zehnte Mail geht zur Kontrolle trotzdem an die KI.
    if (parseInt(hash(String(message.emailId)).slice(0,8),16)%10===0) return null;
    const all=verdicts.all(account,hash(sender)),subject=subjectKey(message);
    const clear=(rows,needed)=>rows.every(row=>row.category!=='keep')&&
      (rows.filter(row=>!row.imported).length>=needed||rows.length>=needed+2);
    const same=subject?all.filter(row=>row.subject===hash(subject)):[];
    const rows=clear(all,3)?all:clear(same,2)?same:null;
    if (!rows) return null;
    // Werbung und Newsletter gehen beim selben Absender oft durcheinander: Es gilt die vorsichtigere Regel.
    const caution=kind=>rules[kind].action==='keep'?Infinity:rules[kind].days;
    return [...new Set(rows.map(row=>row.category))].sort((a,b)=>caution(a)===caution(b)?0:caution(b)-caution(a))[0];
  }

  // Einmalig aus den Mails lernen, die HOM nach einem KI-Urteil bereits in den Papierkorb gelegt hat.
  async function importTrash(client,trash) {
    if (db.prepare('SELECT 1 FROM settings WHERE key=?').get(importKey)) return;
    const moves=new Map(db.prepare("SELECT message_id,category FROM mail_rule_moves WHERE account=? AND verified=1 AND category IN ('advertising','newsletter','social')")
      .all(account).map(row=>[row.message_id,row.category]));
    if (!moves.size) return;
    const lock=await client.getMailboxLock(trash);
    try {
      const ids=await client.search({all:true},{uid:true})||[];
      for (let start=0;start<ids.length;start+=2000) {
        const messages=await client.fetchAll(ids.slice(start,start+2000),{envelope:true,threadId:true},{uid:true});
        db.exec('BEGIN');
        try {
          for (const message of messages) if (moves.has(message.emailId)) learn(message,moves.get(message.emailId),1);
          db.exec('COMMIT');
        } catch (error) {db.exec('ROLLBACK');throw error;}
      }
    } finally {lock.release();}
    db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run(importKey,'1');
  }

  // Geänderte Erkennungshilfen können die Einordnung ändern, alte Urteile gelten dann nicht mehr.
  function reset() {
    db.prepare('DELETE FROM mail_sender_verdicts WHERE account=?').run(account);
    db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run(importKey,'1');
  }
  return {learn,recognise,importTrash,reset};
}

module.exports={createMailSenders};
