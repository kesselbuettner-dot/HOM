'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {createCorrespondence,parseDraft}=require('../src/post-correspondence');

test('HOM-Korrespondenz verbindet Versand, Paperless-Beleg und Gmail-Antwort ohne Duplikate',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec("CREATE TABLE post_tasks (id INTEGER PRIMARY KEY, document_id INTEGER, status TEXT, custom INTEGER DEFAULT 0, details TEXT DEFAULT '{}'); INSERT INTO post_tasks(id,document_id,status) VALUES(1,12,'open'),(2,13,'open')");
  const atomic=fn=>{
    db.exec('BEGIN');
    try { const result=fn();db.exec('COMMIT');return result; }
    catch(err) {db.exec('ROLLBACK');throw err;}
  };
  const account='hom@example.test', vendor='service@example.test';
  const outgoing=[],seen=[];
  let accepted=true;
  const client={
    async list(){return [{path:'All',specialUse:'\\All'},{path:'Sent',specialUse:'\\Sent'}];},
    async getMailboxLock(path,opts){assert.ok(['All','Sent'].includes(path));if(opts)assert.equal(opts.readOnly,true);return {release(){}};},
    async search(query){
      if (query.emailId) return seen.filter(row=>row.emailId===query.emailId).map(row=>row.uid);
      if (query.header) return seen.filter(row=>row.envelope.messageId===query.header['message-id']).map(row=>row.uid);
      return seen.filter(row=>query.threadId?row.threadId===query.threadId:row.envelope.subject.includes(query.subject)).map(row=>row.uid);
    },
    async fetchOne(uid){return seen.find(row=>row.uid===uid);},
    async fetchAll(ids){return seen.filter(row=>ids.includes(row.uid));},
    async messageFlagsAdd(id,flags){flags.forEach(flag=>seen.find(row=>row.uid===id).flags.add(flag));return true;},
    async messageFlagsRemove(id,flags,opts){assert.equal(opts.useLabels,true);flags.forEach(flag=>seen.find(row=>row.uid===id).labels.delete(flag));return true;},
    close(){}
  };
  const service=createCorrespondence({db,atomic,config:{HOM_MAIL_USER:account,HOM_MAIL_PASSWORD_FILE:'mock'},
    readSecret:()=> 'test',imap:()=>client,parse:async()=>({text:'Dienstag ist möglich.',attachments:[{filename:'Angebot.pdf'}]}),
    smtp:async options=>{
      outgoing.push(options);
      if (!accepted) throw new Error('connection lost');
      return {accepted:[vendor]};
    }});
  const sendRequest={recipient:'Musterbetrieb',email:vendor,subject:'Reparatur',text:'Bitte um ein Angebot.',attachment:true};
  const tasks=id=>db.prepare('SELECT * FROM post_tasks WHERE id=?').get(id);
  const pdf=Buffer.from('%PDF-1.4');
  assert.throws(()=>parseDraft({...sendRequest,subject:'Betreff\r\nBcc: test@example.test'}),{status:400});
  assert.match((await service.send(tasks(1),sendRequest,()=>pdf)).notice,/gesendet/);
  assert.equal(tasks(1).status,'waiting');
  assert.deepEqual(outgoing[0].attachments[0].content,pdf);
  assert.equal(outgoing[0].attachments[0].filename,'Paperless-12.pdf');
  assert.equal(service.isProtected({envelope:{subject:outgoing[0].subject}}),true);
  await assert.rejects(service.send(tasks(1),sendRequest,()=>pdf),{status:409});
  assert.equal(outgoing.length,1);
  const gmail=(uid,mail,from,threadId)=>({uid,emailId:String(uid),threadId,size:58,source:Buffer.from('mail'),
    envelope:{from:[{address:from}],messageId:mail.messageId,subject:mail.subject},internalDate:'2026-11-29T08:00:00Z'});
  seen.push(gmail(30,outgoing[0],account,'thread-one'));
  seen.push(gmail(31,{messageId:'<reply@vendor.test>',subject:'Re: '+outgoing[0].subject},vendor,'thread-one'));
  seen.push(gmail(32,{messageId:'<other@else.test>',subject:'Re: '+outgoing[0].subject},'other@example.test','thread-one'));
  assert.equal(await service.sync(1),true);
  assert.equal(await service.sync(1),true);
  assert.equal(service.isProtected({threadId:'thread-one'}),true);
  const reply=service.history(1).find(row=>row.direction==='in');
  assert.match(reply.body,/Angebot.pdf/);
  assert.equal(reply.unread,1);
  assert.equal(service.history(1).length,2);
  assert.equal(tasks(1).status,'open');
  const inboxReply=seen.find(row=>row.uid===31);
  inboxReply.flags=new Set();inboxReply.labels=new Set(['\\Inbox','\\Important']);
  service.queueCompletion(1);
  assert.equal(await service.sync(1),true);
  assert.equal(inboxReply.flags.has('\\Seen'),false);
  assert.equal(inboxReply.labels.has('\\Inbox'),true);
  db.prepare("UPDATE post_tasks SET status='done' WHERE id=1").run();
  assert.equal(await service.sync(1),true);
  assert.equal(inboxReply.flags.has('\\Seen'),true);
  assert.equal(inboxReply.labels.has('\\Inbox'),false);
  assert.equal(inboxReply.labels.has('\\Important'),true);
  db.prepare("UPDATE post_tasks SET status='open' WHERE id=1").run();
  service.markRead(1);
  assert.equal(service.history(1).find(row=>row.id===reply.id).unread,0);
  await service.send(tasks(1),{...sendRequest,text:'Dienstag passt.',reply_id:reply.id,attachment:false});
  assert.equal(outgoing[1].inReplyTo,'<reply@vendor.test>');
  assert.equal(outgoing[1].attachments,undefined);

  accepted=false;
  assert.match((await service.send(tasks(2),{...sendRequest,attachment:false})).notice,/unklar/);
  assert.equal(service.history(2)[0].state,'pending');
  await assert.rejects(service.send(tasks(2),{...sendRequest,attachment:false}),{status:409});
  seen.push(gmail(40,outgoing[2],account,'thread-two'));
  assert.equal(await service.sync(2),true);
  assert.equal(service.history(2)[0].state,'sent');
  assert.equal(tasks(2).status,'waiting');
  assert.equal(outgoing.length,3);
  seen.push(gmail(50,{messageId:'<manual@vendor.test>',subject:'Angebot separat'},'other@example.test','thread-manual'));
  await service.link(tasks(2),{message_id:'manual@vendor.test'});
  assert.equal(service.history(2).length,2);
  assert.equal(service.isProtected({threadId:'thread-manual'}),true);
  await assert.rejects(service.link(tasks(1),{message_id:'manual@vendor.test'}),{status:409});
});

test('Speichern legt den Entwurf in Gmail ab, ersetzt die eigene alte Version und erkennt Versand',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec("CREATE TABLE post_tasks (id INTEGER PRIMARY KEY, document_id INTEGER, status TEXT, custom INTEGER DEFAULT 0, details TEXT DEFAULT '{}'); INSERT INTO post_tasks VALUES(1,12,'open',0,'{}')");
  const atomic=fn=>{
    db.exec('BEGIN');
    try {const value=fn();db.exec('COMMIT');return value;}
    catch(error){db.exec('ROLLBACK');throw error;}
  };
  let selected='', next=0, appended=0;
  const entries=[];
  const user='hom@example.test';
  const client={
    async list(){return [{path:'Drafts',specialUse:'\\Drafts'},{path:'Trash',specialUse:'\\Trash'},
      {path:'Sent',specialUse:'\\Sent'},{path:'All',specialUse:'\\All'}];},
    async getMailboxLock(box){selected=box;return {release(){}};},
    async search(query){return entries.filter(item=>item.box===selected&&(query.header?
      item.envelope.messageId===query.header['message-id']:
      query.subject?item.envelope.subject===query.subject:item.threadId===query.threadId)).map(item=>item.uid);},
    async fetchOne(uid){return entries.find(item=>item.uid===uid);},
    async append(box,raw,flags){
      assert.equal(box,'Drafts');
      assert.ok(flags.includes('\\Draft'));
      const options=JSON.parse(raw.toString());
      entries.push({box,uid:++next,emailId:String(next),source:raw,size:raw.length,flags:new Set(flags),
        envelope:{subject:options.subject,messageId:options.messageId,from:[{address:options.from}],to:[{address:options.to}]}});
      appended++;
      return {uid:next};
    },
    async messageMove(uid,box){entries.find(item=>item.uid===uid).box=box;return true;},
    async fetchAll(items){return entries.filter(item=>items.includes(item.uid));},
    close(){}
  };
  const service=createCorrespondence({db,atomic,config:{HOM_MAIL_USER:user,HOM_MAIL_PASSWORD_FILE:'test'},readSecret:()=> 'test',
    imap:()=>client,compose:options=>Buffer.from(JSON.stringify(options)),
    parse:async source=>({text:JSON.parse(source.toString()).text})});
  const task={id:1,document_id:12,status:'open'};
  const draft={recipient:'Firma',email:'kontakt@example.test',subject:'Reparaturanfrage',text:'Erster Entwurf'};
  assert.match((await service.saveDraft(task,draft)).notice,/Gmail/);
  await service.saveDraft(task,draft);
  assert.equal(appended,1);
  await service.saveDraft(task,{...draft,text:'Zweiter Entwurf'});
  assert.equal(appended,2);
  assert.equal(entries.filter(item=>item.box==='Drafts').length,1);
  assert.equal(entries.filter(item=>item.box==='Trash').length,1);
  const sent=entries.find(item=>item.box==='Drafts');
  Object.assign(sent,{box:'Sent',threadId:'thread-test',internalDate:new Date()});
  sent.envelope.messageId='<gmail-generated@example.test>';
  assert.equal(await service.sync(1),true);
  assert.equal(service.hasDraft(1),false);
  assert.equal(service.history(1)[0].state,'sent');
  assert.equal(service.history(1)[0].body,'Zweiter Entwurf');
});
