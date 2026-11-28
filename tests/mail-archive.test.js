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
    message.flags.has('\\Flagged')||message.labels.has('COUPON!')};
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

test('Die aktive Gmail-Prüfung räumt selbst als gelesen markierte Paperless-Importe auf',async t=>{
  const {createMailTriage}=require('../src/mail-triage');
  const {mkdtempSync,writeFileSync,rmSync}=require('node:fs');
  const {tmpdir}=require('node:os');
  const {join}=require('node:path');
  const db=new DatabaseSync(':memory:');
  const dir=mkdtempSync(join(tmpdir(),'hom-paperless-mail-'));
  const password=join(dir,'password');
  writeFileSync(password,'synthetic');
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const day=86_400_000;
  let now=100*day;
  let folder;
  const sl=String.fromCharCode(92);
  const seen=sl+'Seen';
  const messages=[1,2,3,4,5].map(uid=>({uid,emailId:'mail-'+uid,flags:new Set(),labels:new Set([ARCHIVED_MAIL_LABEL])}));
  const moves=[];
  const client={
    capabilities:new Set(['X-GM-EXT-1','MOVE']),mailbox:{uidValidity:1n},close(){},async mailboxCreate(){},
    async list(){return [{path:'All',specialUse:sl+'All'},{path:'Trash',specialUse:sl+'Trash'}];},
    async getMailboxLock(path){folder=path;return {release(){}};},
    async search(){return folder==='All'?messages.map(message=>message.uid):[];},
    async fetchAll(ids){return folder==='All'?messages.filter(message=>ids.includes(message.uid)):[];},
    async fetchOne(uid){return messages.find(message=>message.uid===uid);},
    async messageFlagsAdd(ids){for(const message of messages) if(ids.includes(message.uid))message.flags.add(seen);return true;},
    async messageMove(uid,destination){moves.push([uid,destination]);return true;}
  };
  const triage=createMailTriage({db,clock:()=>now,connect:async()=>client,protectedCorrespondence:message=>message.uid===4,
    config:{HOM_MAIL_MODE:'quarantine',HOM_MAIL_ARCHIVE_CLEANUP:'1',HOM_MAIL_USER:'hom@example.test',HOM_MAIL_PASSWORD_FILE:password},
    garlic:{ready:true}});
  await triage.sync();
  assert.equal(triage.status().lastError,null);
  assert.equal(messages.every(message=>message.flags.has(seen)),true);
  messages[1].flags.delete(seen);
  messages[2].flags.add(sl+'Flagged');
  messages[4].labels.add('COUPON!');
  now+=14*day-1;
  await triage.sync();
  assert.deepEqual(moves,[]);
  now++;
  await triage.sync();
  assert.equal(triage.status().lastError,null);
  assert.deepEqual(moves,[[1,'Trash']]);
  assert.deepEqual(triage.status().archiveCleanup,{retained:4,trashed:1});
});
