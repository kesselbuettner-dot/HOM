'use strict';

const {createHash,randomUUID}=require('node:crypto');
const {readFileSync}=require('node:fs');

const uid={uid:true};
const address=/^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/;
const messageId=/^<[^<>\s]+@[^<>\s]+>$/;
const refPattern=/\[HOM-([a-f0-9]{16})\]/i;
const failure=(message,status=400)=>Object.assign(new Error(message),{status});
const digest=value=>createHash('sha256').update(value).digest('hex');
const meta={envelope:true,threadId:true,size:true,internalDate:true};
const now=()=>new Date().toISOString();

function parseDraft(input) {
  const draft={};
  for (const [field,max] of Object.entries({recipient:180,email:254,subject:180,text:6000})) {
    const value=typeof input[field]==='string'?input[field].trim():'';
    if (value.length>max||field!=='text'&&/[\r\n\0]/.test(value))
      throw failure('Die Entwurfsangaben sind ungültig.');
    draft[field]=value;
  }
  if (draft.email&&!address.test(draft.email)) throw failure('Die E-Mail-Adresse ist ungültig.');
  return draft;
}

function createCorrespondence({db,atomic,config=process.env,smtp,imap,parse,compose,readSecret=readFileSync}) {
  const user=String(config.HOM_MAIL_USER||'').trim().toLowerCase();
  const secretFile=String(config.HOM_MAIL_PASSWORD_FILE||'').trim();
  const account=digest(user);
  const ready=address.test(user)&&Boolean(secretFile)&&config.HOM_POST_CORRESPONDENCE!=='0';
  let timer=null,running=null,lastError=null;
  const sending=new Set();
  const draftWriting=new Set();
  db.exec(
    'CREATE TABLE IF NOT EXISTS post_correspondence ('+
    'task_id INTEGER PRIMARY KEY REFERENCES post_tasks(id) ON DELETE CASCADE, account TEXT NOT NULL,'+
    ' reference TEXT NOT NULL UNIQUE, checked TEXT);'+
    'CREATE TABLE IF NOT EXISTS post_correspondence_threads ('+
    'task_id INTEGER NOT NULL REFERENCES post_correspondence(task_id) ON DELETE CASCADE,'+
    ' thread TEXT NOT NULL, PRIMARY KEY(task_id,thread));'+
    'CREATE TABLE IF NOT EXISTS post_correspondence_messages ('+
    'id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES post_correspondence(task_id) ON DELETE CASCADE,'+
    ' direction TEXT NOT NULL, state TEXT NOT NULL, email TEXT NOT NULL, subject TEXT NOT NULL, body TEXT NOT NULL,'+
    ' at TEXT NOT NULL, message_id TEXT, gmail_id TEXT, fingerprint TEXT, attachment INTEGER NOT NULL DEFAULT 0,'+
    ' unread INTEGER NOT NULL DEFAULT 0, UNIQUE(task_id,gmail_id), UNIQUE(task_id,fingerprint));'+
    'CREATE TABLE IF NOT EXISTS post_gmail_drafts ('+
    'task_id INTEGER PRIMARY KEY REFERENCES post_correspondence(task_id) ON DELETE CASCADE,'+
    ' message_id TEXT NOT NULL, subject TEXT NOT NULL, email TEXT NOT NULL, body TEXT NOT NULL, attachment INTEGER NOT NULL, saved_at TEXT NOT NULL);'+
    'CREATE INDEX IF NOT EXISTS post_correspondence_thread_lookup ON post_correspondence_threads(thread);'+
    'CREATE TABLE IF NOT EXISTS post_gmail_completion (message_id INTEGER PRIMARY KEY REFERENCES post_correspondence_messages(id) ON DELETE CASCADE);'
  );
  const forTask=db.prepare('SELECT * FROM post_correspondence WHERE task_id=? AND account=?');
  const stored=db.prepare('SELECT * FROM post_correspondence_messages WHERE task_id=? AND id=?');
  const byMessage=db.prepare('SELECT * FROM post_correspondence_messages WHERE task_id=? AND message_id=?');
  const byGmail=db.prepare('SELECT 1 FROM post_correspondence_messages WHERE task_id=? AND gmail_id=?');
  const byThread=db.prepare('SELECT 1 FROM post_correspondence_threads t JOIN post_correspondence c USING(task_id) WHERE c.account=? AND t.thread=?');
  const taskThreads=db.prepare('SELECT thread FROM post_correspondence_threads WHERE task_id=?');
  const rememberThread=db.prepare('INSERT OR IGNORE INTO post_correspondence_threads(task_id,thread) VALUES(?,?)');
  const byRef=db.prepare('SELECT 1 FROM post_correspondence WHERE account=? AND reference=?');

  function isProtected(message) {
    const ref=refPattern.exec(message.envelope?.subject||'')?.[1]?.toLowerCase();
    return Boolean(message.threadId&&byThread.get(account,String(message.threadId))||ref&&byRef.get(account,ref));
  }

  function secret() {
    let pass='';
    try { pass=readSecret(secretFile,'utf8').replace(/\s+/g,''); } catch {}
    if (!pass) throw failure('Das Gmail-App-Passwort ist nicht verfügbar.',503);
    return pass;
  }

  async function deliver(options,pass) {
    if (smtp) return smtp(options,pass);
    const transport=require('nodemailer').createTransport({
      host:'smtp.gmail.com',port:465,secure:true,auth:{user,pass},
      connectionTimeout:10000,greetingTimeout:10000,socketTimeout:25000,
      disableFileAccess:true,disableUrlAccess:true
    });
    try { return await transport.sendMail(options); } finally { transport.close(); }
  }

  async function connect() {
    const pass=secret();
    if (imap) return imap(user,pass);
    const {ImapFlow}=require('imapflow');
    const client=new ImapFlow({host:'imap.gmail.com',port:993,secure:true,auth:{user,pass},
      logger:false,connectionTimeout:10000,greetingTimeout:10000,socketTimeout:15000,disableAutoIdle:true});
    client.on('error',()=>{});
    try { await client.connect();return client; } catch(err) {client.close();throw err;}
  }

  function history(taskId) {
    if (!forTask.get(taskId,account)) return [];
    return db.prepare('SELECT id,direction,state,email,subject,body,at,attachment,unread FROM '+
      'post_correspondence_messages WHERE task_id=? ORDER BY at DESC,id DESC LIMIT 100').all(taskId).reverse();
  }

  const savedDraft=db.prepare('SELECT * FROM post_gmail_drafts WHERE task_id=?');
  const clearDraft=db.prepare('DELETE FROM post_gmail_drafts WHERE task_id=? AND message_id=?');
  const hasDraft=id=>Boolean(forTask.get(id,account)&&savedDraft.get(id));

  function markRead(id) {
    if (forTask.get(id,account)) db.prepare('UPDATE post_correspondence_messages SET unread=0 WHERE task_id=?').run(id);
  }

  function queueCompletion(taskId) {
    db.prepare(`INSERT OR IGNORE INTO post_gmail_completion(message_id)
      SELECT m.id FROM post_correspondence_messages m JOIN post_correspondence c USING(task_id)
      WHERE m.task_id=? AND c.account=? AND m.direction='in' AND m.gmail_id IS NOT NULL`).run(taskId,account);
  }

  async function completeMail(client,all) {
    const jobs=db.prepare(`SELECT m.id,m.task_id,m.gmail_id FROM post_gmail_completion j
      JOIN post_correspondence_messages m ON m.id=j.message_id JOIN post_correspondence c USING(task_id)
      JOIN post_tasks t ON t.id=m.task_id WHERE c.account=? AND t.status='done' ORDER BY m.id LIMIT 30`).all(account);
    if(!jobs.length)return;
    const lock=await client.getMailboxLock(all);
    try {
      for(const job of jobs){
        const ids=await client.search({emailId:job.gmail_id},uid);
        if(ids?.length!==1)continue;
        const message=await client.fetchOne(ids[0],{flags:true,labels:true},uid);
        if(message?.emailId!==job.gmail_id||!(message.labels instanceof Set)||
          db.prepare('SELECT status FROM post_tasks WHERE id=?').get(job.task_id)?.status!=='done')continue;
        if(!message.flags?.has('\\Seen')&&!await client.messageFlagsAdd(message.uid,['\\Seen'],uid))continue;
        if(message.labels.has('\\Inbox')&&!await client.messageFlagsRemove(message.uid,['\\Inbox'],{...uid,useLabels:true}))continue;
        const verified=await client.fetchOne(message.uid,{flags:true,labels:true},uid);
        if(verified?.emailId===job.gmail_id&&verified.flags?.has('\\Seen')&&
          verified.labels instanceof Set&&!verified.labels.has('\\Inbox')){
          atomic(()=>{
            db.prepare('UPDATE post_correspondence_messages SET unread=0 WHERE id=?').run(job.id);
            db.prepare('DELETE FROM post_gmail_completion WHERE message_id=?').run(job.id);
          });
        }
      }
    } finally {lock.release();}
  }

  function markSent(taskId,id) {
    atomic(()=>{
      db.prepare("UPDATE post_correspondence_messages SET state='sent' WHERE id=?").run(id);
      db.prepare("UPDATE post_tasks SET status='waiting',custom=1 WHERE id=? AND status<>'done'").run(taskId);
    });
  }

  function ensureThread(taskId) {
    db.prepare('INSERT OR IGNORE INTO post_correspondence(task_id,account,reference) VALUES(?,?,?)')
      .run(taskId,account,randomUUID().replace(/-/g,'').slice(0,16));
    const thread=forTask.get(taskId,account);
    if (!thread) throw failure('Die Korrespondenz gehört zu einem anderen Gmail-Konto.',409);
    return thread;
  }

  function draftMailbox(boxes) {
    const draft=boxes.find(box=>box.specialUse==='\\Drafts')?.path;
    const trash=boxes.find(box=>box.specialUse==='\\Trash')?.path;
    if (!draft||!trash) throw new Error('Gmail draft folder unavailable');
    return {draft,trash};
  }

  async function removeStoredDraft(client,trash,original) {
    const identifier=original.message_id;
    const candidates=await client.search({header:{'message-id':identifier}},uid);
    for (const candidate of candidates||[]) {
      const current=await client.fetchOne(candidate,{envelope:true,flags:true,size:true},uid);
      if (current?.envelope?.messageId!==identifier||!current.flags?.has('\\Draft')) continue;
      if (current.envelope.subject!==original.subject||current.envelope.to?.[0]?.address?.toLowerCase()!==original.email.toLowerCase()||
          !current.size||current.size>23*1024*1024) return false;
      const raw=(await client.fetchOne(candidate,{source:true},uid))?.source;
      if (!raw) return false;
      const parsed=await (parse||require('mailparser').simpleParser)(raw,{skipImageLinks:true});
      const trim=value=>String(value||'').replace(/\r\n/g,'\n').trim();
      if (trim(parsed.text)!==trim(original.body)) return false;
      if (!await client.messageMove(candidate,trash,uid)) return false;
    }
    return true;
  }

  async function saveDraft(task,input,loadAttachment) {
    if (draftWriting.has(task.id)) throw failure('Der Gmail-Entwurf wird bereits gespeichert.',409);
    draftWriting.add(task.id);
    let client;
    try {
      const draft=parseDraft(input);
      const thread=ensureThread(task.id);
      const reply=input.reply_id===undefined?null:stored.get(task.id,Number(input.reply_id));
      if (input.reply_id!==undefined&&(!reply||reply.direction!=='in'||reply.email.toLowerCase()!==draft.email.toLowerCase()||
          !messageId.test(reply.message_id||''))) throw failure('Die Antwortadresse passt nicht zur ausgewählten Nachricht.');
      const subject=reply?('Re: '+reply.subject.replace(/^(?:re|aw):\s*/i,'')):
        draft.subject.replace(/\s*\[HOM-[a-f0-9]{16}\]/ig,'')+' [HOM-'+thread.reference+']';
      const attachment=input.attachment===true?await loadAttachment():null;
      const signature=digest(JSON.stringify([draft.email,subject,draft.text,reply?.message_id,attachment&&digest(attachment)]));
      const identifier='<hom.draft.'+thread.reference+'.'+signature.slice(0,24)+'@'+user.split('@')[1]+'>';
      const original=savedDraft.get(task.id);
      const options={from:user,to:draft.email,subject,text:draft.text,messageId:identifier,
        ...(reply?{inReplyTo:reply.message_id,references:reply.message_id}:{}),
        ...(attachment?{attachments:[{filename:'Paperless-'+task.document_id+'.pdf',content:attachment,contentType:'application/pdf'}]}:{})};
      const raw=compose?await compose(options):(await require('nodemailer').createTransport({
        streamTransport:true,buffer:true,newline:'windows',disableFileAccess:true,disableUrlAccess:true
      }).sendMail(options)).message;
      client=await connect();
      const folders=draftMailbox(await client.list());
      const lock=await client.getMailboxLock(folders.draft);
      try {
        const existing=await client.search({header:{'message-id':identifier}},uid);
        let found=false;
        for (const candidate of existing||[]) {
          const result=await client.fetchOne(candidate,{envelope:true,flags:true},uid);
          if (result?.envelope?.messageId===identifier&&result.flags?.has('\\Draft')) {found=true;break;}
        }
        if (!found&&!await client.append(folders.draft,raw,['\\Draft','\\Seen']))
          throw new Error('Gmail draft append failed');
        const replaced=!original||original.message_id===identifier||await removeStoredDraft(client,folders.trash,original).catch(()=>false);
        db.prepare('INSERT OR REPLACE INTO post_gmail_drafts VALUES(?,?,?,?,?,?,?)')
          .run(task.id,identifier,subject,draft.email,draft.text,Number(Boolean(attachment)),now());
        return {gmail_saved:true,notice:replaced?'Entwurf in Gmail unter „Entwürfe“ gespeichert.':
          'Entwurf in Gmail gespeichert. Eine ältere Fassung konnte dort nicht entfernt werden.'};
      } finally {lock.release();}
    } catch (err) {
      if (err.status) throw err;
      return {gmail_saved:false,notice:'Entwurf in HOM gespeichert. Das Speichern in Gmail ist fehlgeschlagen.'};
    } finally {client?.close();draftWriting.delete(task.id);}
  }

  async function send(task,input,loadAttachment) {
    if (!ready) throw failure('Das Gmail-Konto ist noch nicht für HOM eingerichtet.',503);
    if (task.status==='done') throw failure('Öffnet die erledigte Aufgabe vor dem Versand erneut.',409);
    const draft=parseDraft(input);
    if (!draft.email||!draft.subject||!draft.text) throw failure('Für den Versand fehlen E-Mail-Adresse, Betreff oder Nachricht.');
    const reply=input.reply_id===undefined?null:stored.get(task.id,Number(input.reply_id));
    if (input.reply_id!==undefined&&(!reply||reply.direction!=='in'||reply.email!==draft.email||!messageId.test(reply.message_id||'')))
      throw failure('Die Antwort muss an den Absender der ausgewählten Nachricht gehen.');
    const pass=secret();
    const attach=input.attachment===true;
    const attachment=attach?await loadAttachment():null;
    const fingerprint=digest(JSON.stringify([draft.email,draft.subject,draft.text,attach,reply?.id??null]));
    const prepared=atomic(()=>{
      const thread=ensureThread(task.id);
      if (db.prepare("SELECT 1 FROM post_correspondence_messages WHERE task_id=? AND state='pending'").get(task.id))
        throw failure('Der letzte Versandstatus ist noch offen. Prüft den Gmail-Abgleich.',409);
      if (db.prepare('SELECT 1 FROM post_correspondence_messages WHERE task_id=? AND fingerprint=?').get(task.id,fingerprint))
        throw failure('Diese Nachricht wurde bereits zum Versand erfasst.',409);
      const subject=(reply?('Re: '+reply.subject.replace(/^(?:re|aw):\s*/i,'')):
        draft.subject.replace(/\s*\[HOM-[a-f0-9]{16}\]/ig,'')+' [HOM-'+thread.reference+']');
      const identifier='<hom.'+randomUUID()+'@'+user.split('@')[1]+'>';
      db.prepare('UPDATE post_tasks SET custom=1 WHERE id=?').run(task.id);
      const id=Number(db.prepare(
        "INSERT INTO post_correspondence_messages(task_id,direction,state,email,subject,body,at,message_id,fingerprint,attachment) VALUES(?,'out','pending',?,?,?,?,?,?,?)"
      ).run(task.id,draft.email,subject,draft.text,now(),identifier,fingerprint,Number(attach)).lastInsertRowid);
      return {id,subject,identifier};
    });
    sending.add(prepared.id);
    try {
      const result=await deliver({
        from:user,to:draft.email,subject:prepared.subject,text:draft.text,messageId:prepared.identifier,
        ...(reply?{inReplyTo:reply.message_id,references:reply.message_id}:{}),
        ...(attachment?{attachments:[{filename:'Paperless-'+task.document_id+'.pdf',content:attachment,contentType:'application/pdf'}]}:{})
      },pass);
      if (!result?.accepted?.length) {
        const err=new Error('SMTP acceptance missing');
        if (result?.rejected?.length) err.code='EENVELOPE';
        throw err;
      }
      markSent(task.id,prepared.id);
      const saved=db.prepare('SELECT details FROM post_tasks WHERE id=?').get(task.id);
      const details=JSON.parse(saved.details||'{}');
      if (details.draft?.text===draft.text) {
        details.draft={recipient:draft.recipient,email:draft.email,subject:draft.subject,text:''};
        db.prepare('UPDATE post_tasks SET details=? WHERE id=?').run(JSON.stringify(details),task.id);
      }
      const original=savedDraft.get(task.id);
      if (original&&original.email===draft.email&&original.subject===prepared.subject&&
          original.body===draft.text&&Boolean(original.attachment)===attach) {
        let client;
        try {
          client=await connect();
          const folders=draftMailbox(await client.list());
          const lock=await client.getMailboxLock(folders.draft);
          try {
            if (await removeStoredDraft(client,folders.trash,original)) clearDraft.run(task.id,original.message_id);
          } finally {lock.release();}
        } catch { /* Versand ist bereits bestätigt. Ein Entwurf kann in Gmail verbleiben. */ }
        finally {client?.close();}
      }
      return {notice:'E-Mail gesendet.'};
    } catch(err) {
      if (['EAUTH','EENVELOPE'].includes(err.code)||err.responseCode>=500&&err.responseCode<=599) {
        db.prepare("UPDATE post_correspondence_messages SET state='failed',fingerprint=NULL WHERE id=?").run(prepared.id);
        return {notice:'Gmail hat die Nachricht abgewiesen. Prüft die Adresse und die Gmail-Einstellungen.'};
      }
      return {notice:'Versandstatus unklar. HOM gleicht mit Gmail „Gesendet“ ab. Ein erneuter Versand bleibt gesperrt.'};
    } finally {
      sending.delete(prepared.id);
    }
  }

  async function receive(client,thread,mail,manual=false) {
    if (!mail.emailId||byGmail.get(thread.task_id,mail.emailId)) return;
    const identifier=mail.envelope?.messageId;
    const known=identifier&&byMessage.get(thread.task_id,identifier);
    if (known) {
      if (known.direction==='out') {
        if (known.state==='pending'&&!sending.has(known.id)) markSent(thread.task_id,known.id);
        db.prepare('UPDATE post_correspondence_messages SET gmail_id=? WHERE id=?').run(mail.emailId,known.id);
      }
      return;
    }
    const from=String(mail.envelope?.from?.[0]?.address||'').toLowerCase();
    if (!address.test(from)||from===user) return;
    const recipients=db.prepare("SELECT email,message_id FROM post_correspondence_messages WHERE task_id=? AND direction='out'").all(thread.task_id);
    if (!manual&&!recipients.some(row=>row.email.toLowerCase()===from)) return;

    let body='Die Nachricht ist in Gmail verfügbar.';
    let linked=manual||taskThreads.all(thread.task_id).some(row=>row.thread===String(mail.threadId));
    if (mail.size>0&&mail.size<=2*1024*1024) {
      const source=(await client.fetchOne(mail.uid,{source:true},uid))?.source;
      if (!source) return;
      const parsed=await (parse||require('mailparser').simpleParser)(source,{skipHtmlToText:false,skipImageLinks:true});
      const references=[parsed.inReplyTo,...(Array.isArray(parsed.references)?parsed.references:[parsed.references])];
      linked||=recipients.some(row=>references.includes(row.message_id));
      body=String(parsed.text||body).slice(0,16000);
      if (parsed.attachments?.length) body+='\n\nAnhänge in Gmail: '+parsed.attachments.map(file=>file.filename||'Anhang').join(', ').slice(0,600);
    }
    if (!linked) return;
    const date=new Date(mail.internalDate||Date.now());
    return atomic(()=>{
      const result=db.prepare("INSERT OR IGNORE INTO post_correspondence_messages(task_id,direction,state,email,subject,body,at,message_id,gmail_id,unread) "+
        "VALUES(?,'in','received',?,?,?,?,?,?,1)").run(thread.task_id,from,String(mail.envelope?.subject||'').slice(0,250),
          body,Number.isFinite(date.getTime())?date.toISOString():now(),messageId.test(identifier||'')?identifier:null,mail.emailId);
      if (result.changes) db.prepare("UPDATE post_tasks SET status='open',custom=1 WHERE id=? AND status='waiting'").run(thread.task_id);
      return Boolean(result.changes);
    });
  }

  async function reconcileDraft(client,thread) {
    const draft=savedDraft.get(thread.task_id);
    if (!draft||draftWriting.has(thread.task_id)) return;
    const matches=await client.search({header:{'message-id':draft.message_id}},uid);
    let sent;
    for (const candidate of matches||[]) {
      const message=await client.fetchOne(candidate,meta,uid);
      if (message?.envelope?.messageId===draft.message_id) {sent=message;break;}
    }
    if (!sent) {
      // Gmail kann beim Versand aus dem Entwurfseditor eine neue Message-ID vergeben.
      const alternate=await client.search({subject:draft.subject},uid);
      for (const candidate of (alternate||[]).slice(-20).reverse()) {
        const message=await client.fetchOne(candidate,meta,uid);
        if (!message?.emailId||byGmail.get(thread.task_id,message.emailId)||message.envelope?.subject!==draft.subject||
            String(message.envelope?.from?.[0]?.address||'').toLowerCase()!==user||
            String(message.envelope?.to?.[0]?.address||'').toLowerCase()!==draft.email.toLowerCase()||
            !(+new Date(message.internalDate)>=+new Date(draft.saved_at)-1000)||!message.size||message.size>23*1024*1024) continue;
        const raw=(await client.fetchOne(candidate,{source:true},uid))?.source;
        if (!raw) continue;
        const parsed=await (parse||require('mailparser').simpleParser)(raw,{skipImageLinks:true});
        const trim=value=>String(value||'').replace(/\r\n/g,'\n').trim();
        if (trim(parsed.text)===trim(draft.body)) {sent=message;break;}
      }
    }
    if (!sent?.emailId||String(sent.envelope?.from?.[0]?.address||'').toLowerCase()!==user) return;
    if (sent.threadId) rememberThread.run(thread.task_id,String(sent.threadId));
    atomic(()=>{
      const result=db.prepare("INSERT OR IGNORE INTO post_correspondence_messages "+
        "(task_id,direction,state,email,subject,body,at,message_id,gmail_id,attachment) VALUES(?,'out','sent',?,?,?,?,?,?,?)")
        .run(thread.task_id,draft.email,String(sent.envelope?.subject||draft.subject).slice(0,250),draft.body,
          sent.internalDate&&Number.isFinite(+new Date(sent.internalDate))?new Date(sent.internalDate).toISOString():now(),
          messageId.test(sent.envelope?.messageId||'')?sent.envelope.messageId:draft.message_id,sent.emailId,draft.attachment);
      if (result.changes) db.prepare("UPDATE post_tasks SET status='waiting',custom=1 WHERE id=? AND status<>'done'").run(thread.task_id);
      clearDraft.run(thread.task_id,draft.message_id);
    });
  }

  async function reconcileSent(client,thread) {
    await reconcileDraft(client,thread);
    const outgoing=db.prepare("SELECT * FROM post_correspondence_messages WHERE task_id=? AND direction='out' AND (gmail_id IS NULL OR state='pending')")
      .all(thread.task_id);
    for (const entry of outgoing) {
      if (sending.has(entry.id)) continue;
      const matches=await client.search({header:{'message-id':entry.message_id}},uid);
      if (!matches?.length) continue;
      const sent=await client.fetchOne(matches.at(-1),meta,uid);
      if (!sent||sent.envelope?.messageId!==entry.message_id||
          String(sent.envelope?.from?.[0]?.address||'').toLowerCase()!==user) continue;
      if (sent.threadId) rememberThread.run(thread.task_id,String(sent.threadId));
      await receive(client,thread,sent);
    }
  }

  async function scanThread(client,thread) {
    const matches=new Set(await client.search({subject:'[HOM-'+thread.reference+']'},uid)||[]);
    for (const {thread:threadId} of taskThreads.all(thread.task_id)) {
      for (const id of await client.search({threadId},uid)||[]) matches.add(id);
    }
    for (const message of matches.size?await client.fetchAll([...matches],meta,uid):[]) {
      await receive(client,thread,message);
    }
  }

  function sync(taskId) {
    if (!ready) return Promise.resolve(false);
    if (running) return taskId?running.then(()=>sync(taskId)):running;
    const threads=taskId?db.prepare('SELECT * FROM post_correspondence WHERE account=? AND task_id=?').all(account,taskId):
      db.prepare('SELECT * FROM post_correspondence WHERE account=? ORDER BY checked NULLS FIRST,checked LIMIT 20').all(account);
    if (!threads.length) return Promise.resolve(true);
    running=(async()=>{
      let client;
      try {
        client=await connect();
        const boxes=await client.list();
        const sent=boxes.find(mailbox=>mailbox.specialUse==='\\Sent')?.path;
        const all=boxes.find(mailbox=>mailbox.specialUse==='\\All')?.path;
        if (!sent||!all) throw new Error('Gmail mailboxes unavailable');
        const sentLock=await client.getMailboxLock(sent,{readOnly:true});
        try {
          for (const thread of threads) await reconcileSent(client,thread);
        } finally { sentLock.release(); }
        const lock=await client.getMailboxLock(all,{readOnly:true});
        try {
          for (const thread of threads) {
            await scanThread(client,thread);
            db.prepare('UPDATE post_correspondence SET checked=? WHERE task_id=?').run(now(),thread.task_id);
          }
        } finally { lock.release(); }
        await completeMail(client,all);
        lastError=null;
        return true;
      } catch {
        lastError='Gmail konnte nicht abgeglichen werden.';
        return false;
      } finally {
        client?.close();
        running=null;
      }
    })();
    return running;
  }

  async function link(task,input) {
    if (!ready) throw failure('Das Gmail-Konto ist noch nicht eingerichtet.',503);
    let identifier=String(input.message_id||'').trim();
    if (!identifier.startsWith('<')) identifier='<'+identifier+'>';
    if (identifier.length>254||!messageId.test(identifier)) throw failure('Bitte die Message-ID aus Gmail „Original anzeigen“ eingeben.');
    const thread=forTask.get(task.id,account);
    let client;
    try {
      client=await connect();
      const box=(await client.list()).find(mailbox=>mailbox.specialUse==='\\All')?.path;
      if (!box) throw failure('„Alle Nachrichten“ ist in Gmail nicht verfügbar.',503);
      const lock=await client.getMailboxLock(box,{readOnly:true});
      try {
        const matches=await client.search({header:{'message-id':identifier}},uid);
        const messages=matches?.length?await client.fetchAll(matches,meta,uid):[];
        const candidates=messages.filter(item=>item.envelope?.messageId===identifier&&item.emailId);
        if (candidates.length!==1) throw failure('Diese Message-ID ist in Gmail nicht eindeutig auffindbar.',404);
        const mail=candidates[0];
        if (db.prepare('SELECT 1 FROM post_correspondence_messages m JOIN post_correspondence c USING(task_id) WHERE c.account=? AND m.gmail_id=?')
          .get(account,mail.emailId)) throw failure('Diese Nachricht ist bereits einem Vorgang zugeordnet.',409);
        db.prepare('INSERT OR IGNORE INTO post_correspondence(task_id,account,reference) VALUES(?,?,?)')
          .run(task.id,account,randomUUID().replace(/-/g,'').slice(0,16));
        const target=thread||forTask.get(task.id,account);
        if (!target) throw failure('Die Korrespondenz gehört zu einem anderen Gmail-Konto.',409);
        if (!await receive(client,target,mail,true)) throw failure('Diese Nachricht ist keine zuordenbare eingegangene E-Mail.');
        if (mail.threadId) rememberThread.run(task.id,String(mail.threadId));
        return {notice:'Gmail-Nachricht mit dem Vorgang verknüpft.'};
      } finally {lock.release();}
    } catch(err) {
      if (err.status) throw err;
      throw failure('Gmail konnte nicht abgeglichen werden.',502);
    } finally {client?.close();}
  }

  function start(){
    if (!ready||timer) return;
    timer=setInterval(()=>sync(),120000);
    timer.unref();
    sync();
  }
  function stop(){clearInterval(timer);timer=null;}
  return {ready,isProtected,history,hasDraft,markRead,queueCompletion,saveDraft,send,sync,link,start,stop,status:()=>lastError};
}

module.exports={createCorrespondence,parseDraft};
