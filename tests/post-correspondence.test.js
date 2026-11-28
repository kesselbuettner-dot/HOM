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
    async getMailboxLock(path,opts){assert.ok(['All','Sent'].includes(path));assert.equal(opts.readOnly,true);return {release(){}};},
    async search(query){
      if (query.header) return seen.filter(row=>row.envelope.messageId===query.header['message-id']).map(row=>row.uid);
      return seen.filter(row=>query.threadId?row.threadId===query.threadId:row.envelope.subject.includes(query.subject)).map(row=>row.uid);
    },
    async fetchOne(uid){return seen.find(row=>row.uid===uid);},
    async fetchAll(ids){return seen.filter(row=>ids.includes(row.uid));},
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
