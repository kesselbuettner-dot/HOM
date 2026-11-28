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
