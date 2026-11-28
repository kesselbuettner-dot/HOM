'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {ARCHIVED_MAIL_LABEL,createArchivedMailCleanup}=require('../src/mail-archive');

test('Nur eindeutig importierte Gmail-Mails lesen und nach 14 Tagen in den Papierkorb legen',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const day=86400000;
  let now=100*day;
  const make=(uid,imported)=>({uid,emailId:`mail-${uid}`,flags:new Set(),labels:new Set(imported?[ARCHIVED_MAIL_LABEL]:[])});
  const messages=[make(1,true),make(2,false),make(3,true),make(4,true),make(5,true)];
  const get=uid=>messages.find(message=>message.uid===uid);
  const moves=[];
  const client={
    capabilities:new Set(['MOVE']),
    async getMailboxLock(path){assert.equal(path,'Alle Nachrichten');return {release(){}};},
    async search(query){assert.deepEqual(query,{gmraw:`label:${ARCHIVED_MAIL_LABEL}`});return messages.map(message=>message.uid);},
    async fetchAll(){return messages;},
    async fetchOne(uid){return get(uid);},
    async messageFlagsAdd(uids,flags,options){assert.deepEqual(options,{uid:true});for(const uid of uids)for(const flag of flags)get(uid).flags.add(flag);return true;},
    async messageMove(uid,path){moves.push([uid,path]);return true;}
  };
  const boxes=[{path:'Alle Nachrichten',specialUse:'\\All'},{path:'Gmail-Papierkorb',specialUse:'\\Trash'}];
  const options={db,account:'test',clock:()=>now,isProtected:message=>
    !message.flags.has('\\Seen')||message.flags.has('\\Flagged')||message.labels.has('COUPON!')};
  let cleanup=createArchivedMailCleanup(options);
  await cleanup.sync(client,boxes);
  assert.deepEqual(cleanup.status(),{retained:4});
  assert.deepEqual(messages.map(message=>message.flags.has('\\Seen')),[true,false,true,true,true]);
  get(3).flags.add('\\Flagged');
  get(4).flags.delete('\\Seen');
  get(5).labels.add('COUPON!');
  now+=14*day-1;
  cleanup=createArchivedMailCleanup(options);
  await cleanup.sync(client,boxes);
  assert.deepEqual(moves,[]);
  now++;
  await cleanup.sync(client,boxes);
  await cleanup.sync(client,boxes);
  assert.deepEqual(moves,[[1,'Gmail-Papierkorb']]);
  assert.deepEqual(cleanup.status(),{retained:3,trashed:1});
});
