'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {createMailRules,defaults,validateRules}=require('../src/mail-rules');
test('Mailregeln sind begrenzt und bleiben nach erneutem Laden erhalten',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const options={db,account:'fixture',clock:Date.now,protectedCorrespondence:()=>false,parse:async()=>({})};
    const rules=createMailRules(options),policy=defaults();
    policy.enabled=true;policy.categories.advertising={...policy.categories.advertising,action:'trash',days:7,keywords:['Sommeraktion']};
    rules.save(policy);
    assert.deepEqual(createMailRules(options).status().rules,policy);
    assert.throws(()=>validateRules({...policy,categories:{...policy.categories,advertising:{...policy.categories.advertising,days:-1}}}),{status:400});
    assert.throws(()=>validateRules({...policy,categories:{...policy.categories,advertising:{...policy.categories.advertising,keywords:Array(6).fill('Wort')}}}),{status:400});
  }finally{db.close();}
});
test('Inhaltsprüfung, Aufbewahrung, Schutzangaben und bestätigte KI-Schlagwörter',async()=>{
  const db=new DatabaseSync(':memory:');
  let now=Date.parse('2026-11-28T12:00:00Z');
  const offer='Unsere Sommeraktion bietet heute viele günstige Sonderangebote.';
  const messages=Array.from({length:6},(_,index)=>({uid:index+1,emailId:String(index+1),size:100,
    internalDate:new Date(now-(index===1?1:30)*86400000),flags:new Set(index===2?['\\Seen']:[]),labels:new Set(),
    envelope:{subject:index===3?'Rabattcode SAVE20':'Sommeraktion'}}));
  let selected='',fail=false,classified=0;
  const moved=[];
  const client={
    capabilities:new Set(['MOVE']),
    async getMailboxLock(folder){selected=folder;return {release(){selected='';}};},
    async search(){return messages.map(m=>m.uid);},
    async fetchAll(ids){return messages.filter(m=>ids.includes(m.uid));},
    async fetchOne(id,query){
      const message=messages.find(m=>m.uid===id);
      return {...message,...(query.source?{source:Buffer.from(String(id))}:{})};
    },
    async messageFlagsAdd(id,flags){for(const flag of flags)messages.find(m=>m.uid===id).flags.add(flag);return true;},
    async messageMove(id,folder){assert.equal(selected,'INBOX');moved.push([id,folder]);return true;}
  };
  const boxes=[{specialUse:'\\Trash',path:'Trash'}];
  const options={db,account:'fixture',clock:()=>now,protectedCorrespondence:m=>m.uid===6,
    parse:async source=>{
      const id=Number(source.toString());
      return {subject:messages[id-1].envelope.subject,text:id===4?'Ihr Rabattcode SAVE20 ist gültig bis 31.12.2026.':offer,
        headers:new Map([['list-unsubscribe','example']]),attachments:[]};
    }};
  const garlic={async classifyMail(){
    classified++;
    if(fail)throw Object.assign(new Error('Timeout'),{code:'garlic_timeout'});
    return {kind:'advertising',evidence:offer,keywords:['Sommeraktion','Erfundener Begriff']};
  }};
  const service=createMailRules(options),policy=defaults();
  policy.enabled=true;policy.categories.advertising.action='trash';policy.categories.advertising.days=7;
  policy.categories.coupon.action='trash';policy.categories.coupon.days=0;
  service.save(policy);
  await service.sync(client,boxes,garlic,{fullSince:now});
  assert.deepEqual(moved.sort((a,b)=>a[0]-b[0]),[[1,'Trash'],[3,'Trash'],[5,'Trash']]);
  assert.equal(messages[2].flags.has('\\Seen'),true);
  assert.equal(service.status().suggestions.length,1);
  assert.equal(service.status().suggestions[0].keyword,'sommeraktion');
  assert.equal(service.status().suggestions[0].occurrences,4);
  assert.equal(policy.categories.advertising.keywords.length,0);
  fail=true;service.save(policy);moved.length=0;
  db.exec('DELETE FROM mail_rule_moves');
  await assert.rejects(service.sync(client,boxes,garlic),{code:'garlic_timeout'});
  assert.match(service.status().lastError,/Zeitlimit/);
  assert.deepEqual(moved,[]);
  const before=classified;
  await service.sync(client,boxes,garlic);
  assert.equal(classified,before);
  now+=600001;
  await assert.rejects(service.sync(client,boxes,garlic));
  assert.ok(classified>before);
  db.close();
});

test('Großer Rückstau erreicht ungeprüfte Mails vor wiederholten Prüfungen',async()=>{
 const db=new DatabaseSync(':memory:');
 const now=Date.now();
 const messages=Array.from({length:510},(_,i)=>({uid:i+1,emailId:String(i+1),size:100,flags:new Set(),labels:new Set()}));
 const read=[];
 const service=createMailRules({db,account:'backlog',clock:()=>now,protectedCorrespondence:()=>false,
   parse:async()=>({subject:'Information',text:'Allgemeine Nachricht ohne individuellen Werbeinhalt.',headers:new Map(),attachments:[]})});
 const policy=defaults();policy.enabled=true;service.save(policy);
 const client={capabilities:new Set(['MOVE']),async getMailboxLock(){return {release(){}};},
   async search(query){return query.gmraw?[]:messages.map(m=>m.uid);},
   async fetchAll(ids){return messages.filter(m=>ids.includes(m.uid));},
   async fetchOne(id){read.push(id);return {...messages[id-1],source:Buffer.from('fixture')};}};
 const boxes=[{specialUse:'\\Trash',path:'Trash'}];
 const garlic={classifyMail(){throw new Error('Keine KI für gewöhnliche Nachricht nötig.');}};
 await service.sync(client,boxes,garlic);
 assert.equal(service.status().progress.checked,500);
 assert.equal(service.status().progress.remaining,10);
 await service.sync(client,boxes,garlic);
 assert.equal(service.status().progress.checked,10);
 assert.equal(service.status().progress.remaining,0);
 assert.equal(new Set(read).size,510);
 db.close();
});



test('KI-Stapel ordnen Belege einzeln zu und speichern Verschiebungen und Fortschritt dauerhaft',async()=>{
 const db=new DatabaseSync(':memory:');
 const now=Date.now(),offer='Unsere Sonderangebote sind diese Woche besonders günstig.';
 const messages=Array.from({length:8},(_,i)=>({uid:i+1,emailId:String(i+1),size:100,flags:new Set(),labels:new Set(),internalDate:new Date(now-40*86400000),envelope:{subject:'Angebote'}}));
 const options={db,account:'batch',clock:()=>now,protectedCorrespondence:()=>false,parse:async()=>({subject:'Angebote',text:offer,headers:new Map([['list-id','fixture']]),attachments:[]})};
 const service=createMailRules(options),policy=defaults();policy.enabled=true;policy.categories.advertising.action='trash';service.save(policy);
 const moved=[],batches=[];
 const client={capabilities:new Set(['MOVE']),async getMailboxLock(){return {release(){}};},async search(q){return q.gmraw?[]:messages.map(m=>m.uid);},async fetchAll(ids){return messages.filter(m=>ids.includes(m.uid));},async fetchOne(id,q){return {...messages[id-1],...(q.source?{source:Buffer.from('fixture')}:{})};},async messageMove(id){moved.push(id);return true;}};
 await service.sync(client,[{specialUse:'\\Trash',path:'Trash'}],{async classifyMails(inputs){batches.push(inputs.length);return inputs.map((_,i)=>({kind:'advertising',evidence:i===0?'Erfundener Beleg, der nicht im Text vorkommt.':offer}));}});
 assert.deepEqual(batches,[4,4]);assert.equal(moved.length,6);
 const restored=createMailRules(options).status();
 assert.equal(restored.totals.moved,6);assert.equal(restored.progress.remaining,0);assert.equal(restored.progress.total,8);assert.equal(restored.progress.processed,8);assert.equal(restored.progress.checked,8);
 service.save(policy);assert.equal(service.status().totals.moved,6);
 db.close();
});

test('Ungültige Stapelantwort fällt auf beleggebundene Einzelprüfungen zurück',async()=>{
 const db=new DatabaseSync(':memory:'),now=Date.now(),offer='Unser Wochenangebot bietet günstige Gartenmöbel für den Sommer.';
 const messages=[1,2].map(uid=>({uid,emailId:String(uid),size:100,flags:new Set(),labels:new Set(),internalDate:new Date(now-40*86400000),envelope:{}}));
 const service=createMailRules({db,account:'fallback',clock:()=>now,protectedCorrespondence:()=>false,parse:async()=>({text:offer,headers:new Map([['list-id','fixture']]),attachments:[]})});
 const policy=defaults();policy.enabled=true;policy.categories.advertising.action='trash';service.save(policy);
 let singles=0,moved=0;
 const client={capabilities:new Set(['MOVE']),async getMailboxLock(){return {release(){}};},async search(q){return q.gmraw?[]:[1,2];},async fetchAll(){return messages;},async fetchOne(id,q){return {...messages[id-1],...(q.source?{source:Buffer.from('fixture')}:{})};},async messageMove(){moved++;return true;}};
 await service.sync(client,[{specialUse:'\\Trash',path:'Trash'}],{async classifyMails(){throw Object.assign(new Error('Format'),{code:'invalid_response'});},async classifyMail(){singles++;return {kind:'advertising',evidence:offer};}});
 assert.equal(singles,2);assert.equal(moved,2);assert.equal(service.status().lastError,null);assert.equal(service.status().progress.remaining,0);db.close();
});

test('Lange Mails behalten die vollständige Schutzprüfung vor dem kompakten KI-Auszug',async()=>{
 const db=new DatabaseSync(':memory:');const now=Date.now();let calls=0;
 const service=createMailRules({db,account:'long',clock:()=>now,protectedCorrespondence:()=>false,parse:async()=>({subject:'Newsletter',text:'Angebote '.repeat(1500)+' Bitte beachten Sie die Rechnung.',headers:new Map([['list-id','fixture']]),attachments:[]})});
 const policy=defaults();policy.enabled=true;policy.categories.advertising.action='trash';service.save(policy);
 const message={uid:1,emailId:'1',size:20000,flags:new Set(),labels:new Set(),internalDate:new Date(now-40*86400000)};
 await service.sync({capabilities:new Set(['MOVE']),async getMailboxLock(){return {release(){}};},async search(){return [1];},async fetchAll(){return [message];},async fetchOne(){return {...message,source:Buffer.from('fixture')};},async messageMove(){throw new Error('Geschützte Mail darf nicht verschoben werden.');}},[{specialUse:'\\Trash',path:'Trash'}],{async classifyMails(){calls++;return [];}});
 assert.equal(calls,0);assert.equal(service.status().progress.checked,1);db.close();
});

test('Soziale Netzwerkhinweise sind separat wählbar und werden auch ohne Newsletter-Header geprüft',async()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const now=Date.parse('2026-11-28T12:00:00Z');
    const text='Marie hat einen Beitrag geteilt: Ich habe einen neuen Job und arbeite jetzt als Junior Projektmanagerin.';
    const message={uid:7,emailId:'social-7',size:200,internalDate:new Date(now-30*86400000),flags:new Set(),labels:new Set(),envelope:{subject:'Neuer Beitrag'}};
    let moves=0, classified=0;
    const client={capabilities:new Set(['MOVE']),async getMailboxLock(){return {release(){}};},
      async search(query){return query.all||query.seen===false||query.gmraw==='category:social'?[7]:[];},
      async fetchAll(){return [message];},async fetchOne(id,query){return {...message,uid:id,...(query.source?{source:Buffer.from(text)}:{})};},
      async messageFlagsAdd(id,flags){assert.equal(id,7);flags.forEach(flag=>message.flags.add(flag));return true;},
      async messageMove(id,folder){assert.equal(id,7);assert.equal(folder,'Trash');moves++;return true;}};
    const service=createMailRules({db,account:'social-fixture',clock:()=>now,protectedCorrespondence:()=>false,
      parse:async()=>({subject:'Neuer Beitrag',text,headers:new Map(),attachments:[]})});
    const policy=defaults();policy.enabled=true;
    const old=JSON.parse(JSON.stringify(policy));delete old.categories.social;
    assert.equal(validateRules(old).categories.social.action,'keep');
    service.save(policy);
    const garlic={async classifyMail(){classified++;return {kind:'social',evidence:'Ich habe einen neuen Job und arbeite jetzt als Junior Projektmanagerin.'};}};
    const boxes=[{specialUse:'\\Trash',path:'Trash'}];
    await service.sync(client,boxes,garlic);assert.equal(moves,0);
    assert.equal(message.flags.has('\\Seen'),true);
    const before=classified;
    await service.sync(client,boxes,garlic);assert.equal(classified,before);
    policy.categories.social.action='trash';policy.categories.social.days=14;service.save(policy);
    await service.sync(client,boxes,garlic,{fullSince:now});assert.equal(moves,1);assert.equal(service.status().totals.moved,1);
    message.flags.add('\\Flagged');service.save(policy);
    await service.sync(client,boxes,garlic);assert.equal(moves,1);
  }finally{db.close();}
});

test('Ein Gmail-MOVE ohne nachgewiesene Ankunft zählt nicht als Verschiebung',async()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const now=Date.parse('2026-11-28T12:00:00Z'),text='Ein automatischer Netzwerkhinweis über einen geteilten Beitrag.';
    const message={uid:7,emailId:'stable-id',size:100,internalDate:new Date(now-30*86400000),flags:new Set(),labels:new Set(),envelope:{subject:'Netzwerkhinweis'}};
    let folder='',confirmed=false;
    const client={capabilities:new Set(['MOVE']),async getMailboxLock(){folder='INBOX';return {release(){}};},
      async mailboxOpen(path){folder=path;},async search(query){if(query.emailId){assert.equal(folder,'Trash');return confirmed?[91]:[];}return query.all||query.seen===false?[7]:[];},
      async fetchAll(){return [message];},async fetchOne(id,query){return {...message,uid:id,...(query.source?{source:Buffer.from(text)}:{})};},
      async messageFlagsAdd(id,flags){assert.equal(folder,'Trash');assert.equal(id,91);flags.forEach(flag=>message.flags.add(flag));return true;},
      async messageMove(){return {path:'INBOX',destination:'Trash'};}};
    const service=createMailRules({db,account:'verified',clock:()=>now,protectedCorrespondence:()=>false,
      parse:async()=>({subject:'Netzwerkhinweis',text,headers:new Map(),attachments:[]})});
    const policy=defaults();policy.enabled=true;policy.categories.social.action='trash';service.save(policy);
    const garlic={async classifyMail(){return {kind:'social',evidence:text};}},boxes=[{specialUse:'\\Trash',path:'Trash'}];
    await assert.rejects(service.sync(client,boxes,garlic),/nicht im Papierkorb bestätigt/);
    assert.equal(service.status().totals.moved,0);assert.equal(folder,'INBOX');
    confirmed=true;
    const fetchOne=client.fetchOne;
    client.fetchOne=async(id,query)=>id===91?{...message,emailId:'other'}:fetchOne(id,query);
    service.save(policy);
    await assert.rejects(service.sync(client,boxes,garlic),/nicht im Papierkorb bestätigt/);
    assert.equal(service.status().totals.moved,0);
    client.fetchOne=fetchOne;
    service.save(policy);await service.sync(client,boxes,garlic);
    assert.equal(service.status().totals.moved,1);assert.equal(folder,'INBOX');assert.equal(message.flags.has('\\Seen'),true);
  }finally{db.close();}
});

test('Tracking-Parameter und Abmeldelinks sind keine Paketnummern',()=>{
  const {hasTrackingNumber}=require('../src/mail-rules');
  assert.equal(hasTrackingNumber('LinkedIn Beitrag https://www.linkedin.com/email?trackingId=ABC123456'),false);
  assert.equal(hasTrackingNumber('tracking unsubscribe'),false);
  assert.equal(hasTrackingNumber('Paketnummer: 00340434123456789012'),true);
  assert.equal(hasTrackingNumber('Tracking number: 1Z1234567890123456'),true);
});

test('KI kann einen Originalauszug per Index auswählen, aber keine fremden Belege verwenden',async()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const now=Date.now(),subject='Ein Kontakt hat einen neuen Beitrag geteilt',text='Eine automatische Netzwerkbenachrichtigung mit weiteren allgemeinen Informationen.';
    const m={uid:1,emailId:'index-evidence',size:100,internalDate:new Date(now-30*86400000),flags:new Set(),labels:new Set(),envelope:{subject}};
    let moved=0;
    const c={capabilities:new Set(['MOVE']),async getMailboxLock(){return {release(){}};},async search(q){return q.all||q.seen===false?[1]:[];},async fetchAll(){return [m];},async fetchOne(id,q){return {...m,...(q.source?{source:Buffer.from(text)}:{})};},async messageMove(){moved++;return true;}};
    const s=createMailRules({db,account:'indexed',clock:()=>now,protectedCorrespondence:()=>false,parse:async()=>({subject,text,headers:new Map(),attachments:[]})}),p=defaults();p.enabled=true;p.categories.social.action='trash';s.save(p);
    await s.sync(c,[{specialUse:'\\Trash',path:'Trash'}],{async classifyMail(input){assert.equal(input.mailingList,false);assert.equal(input.evidenceOptions[0],subject);return {kind:'social',evidence_index:0};}});
    assert.equal(moved,1);
    s.save(p);
    await s.sync(c,[{specialUse:'\\Trash',path:'Trash'}],{async classifyMail(){
      m.flags.add('\\Seen');
      return {kind:'social',evidence_index:0};
    }});
    assert.equal(moved,1);
    m.flags.clear();
    s.save(p);await s.sync(c,[{specialUse:'\\Trash',path:'Trash'}],{async classifyMail(){return {kind:'social',evidence_index:999};}});assert.equal(moved,1);
  }finally{db.close();}
});

test('Frühere unbestätigte Zählungen werden getrennt erhalten',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    db.exec('CREATE TABLE mail_rule_moves(account TEXT NOT NULL,message_id TEXT NOT NULL,moved_at INTEGER NOT NULL,category TEXT NOT NULL,PRIMARY KEY(account,message_id))');
    db.prepare('INSERT INTO mail_rule_moves VALUES(?,?,?,?)').run('fixture','old',1,'advertising');
    const s=createMailRules({db,account:'fixture',clock:Date.now,protectedCorrespondence:()=>false,parse:async()=>({})}).status();
    assert.equal(s.totals.moved,0);assert.equal(s.totals.legacy,1);
  }finally{db.close();}
});
