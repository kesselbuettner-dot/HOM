'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {createDeliveryCleanup}=require('../src/mail-delivery');

test('Paketmeldungen erst nach 28 Tagen und nur einmal in den Gmail-Papierkorb verschieben',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const day=86400000;
  let now=100*day;
  const make=(uid,subject,age=28,domain='amazon.de')=>({
    uid,emailId:`id-${uid}`,internalDate:new Date(now-age*day),flags:new Set(),labels:new Set(),
    envelope:{subject,from:[{address:`status@${domain}`}]},bodyStructure:{type:'text/plain'}
  });
  const messages=[make(1,'Ihr Amazon-Paket kommt heute'),make(2,'Ihr Paket wurde übergeben',27),
    make(3,'Rechnung zu Ihrer Lieferung wurde versandt'),make(4,'Rücksendung wurde zugestellt'),
    make(5,'Paket konnte nicht zugestellt werden'),make(6,'Ihre Sendung ist unterwegs',35,'shop.invalid'),
    make(7,'Ihre Lieferung wurde zugestellt'),make(8,'Ihre Lieferung wurde zugestellt'),
    make(9,'Ihre Lieferbestätigung: Bestellbestätigung')];
  messages[6].bodyStructure={childNodes:[{disposition:'attachment'}]};
  messages[7].flags.add('\\Flagged');
  const get=uid=>messages.find(message=>message.uid===uid);
  const moves=[];
  const client={
    capabilities:new Set(['MOVE']),
    async getMailboxLock(path){assert.equal(path,'All Mail');return {release(){}};},
    async search(query){assert.match(query.gmraw,/^older_than:28d /);return messages.map(message=>message.uid);},
    async fetchAll(ids){return ids.map(get);},
    async fetchOne(uid){return get(uid);},
    async messageMove(uid,path){moves.push([uid,path]);return true;}
  };
  const boxes=[{path:'All Mail',specialUse:'\\All'},{path:'Trash',specialUse:'\\Trash'}];
  const options={db,account:'test',clock:()=>now,isProtected:message=>message.flags.has('\\Flagged')};
  let cleanup=createDeliveryCleanup(options);
  await cleanup.sync(client,boxes);
  assert.deepEqual(moves,[[1,'Trash'],[6,'Trash']]);
  now+=day;
  cleanup=createDeliveryCleanup(options);
  await cleanup.sync(client,boxes);
  assert.deepEqual(moves,[[1,'Trash'],[6,'Trash'],[2,'Trash']]);
  assert.deepEqual(cleanup.status(),{trashed:3});
});

test('HOM sortiert nur reine Statusmails bekannter Versender ungelesen aus dem Posteingang',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const sl=String.fromCharCode(92);
  const seen=sl+'Seen';
  const make=(uid,subject,sender='status@amazon.de')=>({
    uid,emailId:'msg-'+uid,flags:new Set([seen]),labels:new Set(),bodyStructure:{type:'text/plain'},
    envelope:{subject,from:[{address:sender}]}
  });
  const messages=[
    make(1,'Ihr Paket wurde zugestellt'),make(2,'Ihre Rechnung zur Lieferung wurde versandt'),
    make(3,'Ihr Paket ist abholbereit'),make(4,'Ihre Sendung ist unterwegs','privat@example.test'),
    make(5,'Re: Ihr Paket wurde zugestellt'),make(6,'Ihr Paket wurde zugestellt')
  ];
  messages[5].flags.add(sl+'Flagged');
  const get=uid=>messages.find(message=>message.uid===uid);
  const moved=[];
  const client={capabilities:new Set(['MOVE']),
    async getMailboxLock(folder){assert.equal(folder,'INBOX');return {release(){}};},
    async search(query){assert.match(query.gmraw,/^in:inbox /);return messages.map(message=>message.uid);},
    async fetchAll(ids){return ids.map(get);},async fetchOne(uid){return get(uid);},
    async mailboxCreate(folder){assert.equal(folder,'HOM-Paketstatus');},
    async messageFlagsRemove(uid,flags){flags.forEach(flag=>get(uid).flags.delete(flag));return true;},
    async messageMove(uid,folder){moved.push([uid,folder]);return true;}
  };
  const workflow=createDeliveryCleanup({db,account:'test',clock:Date.now,isProtected:message=>message.flags.has(sl+'Flagged')});
  await workflow.archiveInbox(client,[]);
  assert.deepEqual(moved,[[1,'HOM-Paketstatus']]);
  assert.equal(get(1).flags.has(seen),false);
  assert.equal(messages.slice(1).every(message=>message.flags.has(seen)),true);
});
