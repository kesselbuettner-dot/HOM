'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {mkdtempSync,rmSync,writeFileSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {createMailTriage}=require('../src/mail-triage');
const {findCoupon}=require('../src/mail-coupon');

const folder='HOM-Werbung-Pruefen';
const offer='Nur heute gibt es 30 % Rabatt auf das Sommerangebot.';

test('Gmail-Vorschau, Schutz für Rechnungen und Papierkorb nach 14 unbeachteten Tagen',async t=>{
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE mail_triage (account TEXT NOT NULL, message_id TEXT NOT NULL, state TEXT NOT NULL, changed_at INTEGER NOT NULL, PRIMARY KEY(account,message_id))');
  const directory=mkdtempSync(join(tmpdir(),'hom-mail-'));
  const secret=join(directory,'test-password');
  writeFileSync(secret,'synthetic');
  t.after(()=>{db.close();rmSync(directory,{recursive:true,force:true});});
  const message=(id,subject,text,flags=[])=>({
    uid:id,emailId:String(id),folder:'INBOX',subject,text,size:120,flags:new Set(flags),labels:new Set()
  });
  const messages=[
    message(1,'Ein Angebot',offer),
    message(2,'Rechnung zu Ihrem Angebot',offer+' Im Anhang steht Ihre Rechnung.'),
    message(3,'Ein zweites Angebot',offer),
    message(4,'Angebot mit Datei',offer),
    message(5,'Bereits gelesenes Angebot',offer,['\\Seen']),
    message(6,'Unklare Werbung',offer)
  ];
  const digest='Diese Woche berichten wir über Neuigkeiten aus unserem Magazin.';
  let date=Date.parse('2026-11-27T10:00:00Z'),selected,classified=0;
  const folders=new Set();
  const moves=[];
  const inSelected=item=>item.folder===selected||selected==='COUPON!'&&item.labels.has(selected)&&item.folder!=='Gmail-Papierkorb';
  const get=id=>messages.find(item=>item.uid===id&&inSelected(item));
  const client={
    capabilities:new Set(['X-GM-EXT-1','MOVE']),mailbox:{uidValidity:1n},close(){},
    async getMailboxLock(path){selected=path;return {release(){}};},
    async search(){return messages.filter(item=>item.folder===selected).map(item=>item.uid);},
    async list(){return [{path:'Gmail-Papierkorb',specialUse:'\\Trash'},...[...folders].map(path=>({path}))];},
    async mailboxCreate(path){folders.add(path);},
    async fetchOne(id,options){const item=get(id);return item&&{...item,source:options.source?Buffer.from(String(id)):undefined};},
    async fetchAll(ids){return Array.isArray(ids)?ids.map(get).filter(Boolean):messages.filter(inSelected);},
    async messageFlagsAdd(id,labels,options){assert.deepEqual(options,{uid:true,useLabels:true});for(const label of labels)get(id).labels.add(label);return true;},
    async messageMove(id,destination){const item=get(id);assert.ok(item);moves.push([id,destination]);item.folder=destination;return true;}
  };
  const options={
    db,clock:()=>date,connect:async()=>client,
    garlic:{ready:true,async classifyMail(input){classified++;return {kind:'advertising',evidence:input.subject==='Unklare Werbung'?'Erfundener Beleg.':input.mailingList?digest:offer};}},
    parse:async source=>{
      const id=Number(source.toString());
      const item=messages.find(row=>row.uid===id);
      return {...item,attachments:id===4?[{}]:[],headers:new Map(id>=10?[['list-id','digest.example.invalid']]:[])};
    }
  };
  const config={HOM_MAIL_MODE:'preview',HOM_MAIL_USER:'test@example.invalid',HOM_MAIL_PASSWORD_FILE:secret};
  const preview=createMailTriage({...options,config});
  await preview.sync();
  assert.equal(preview.status().counts.candidate,2);
  assert.equal(preview.status().counts.kept,3);
  assert.equal(classified,3);
  assert.deepEqual(moves,[]);
  assert.ok(preview.status().candidates.includes('Ein Angebot'));
  const active=createMailTriage({...options,config:{...config,HOM_MAIL_MODE:'quarantine'}});
  await active.sync();
  assert.deepEqual(moves,[[3,folder],[1,folder]]);
  assert.equal(active.status().counts.protected,undefined);
  messages[2].flags.add('\\Flagged');
  date+=13*86400000;
  await active.sync();
  assert.equal(moves.length,2);
  messages[2].flags.delete('\\Flagged');
  date+=86400000;
  await active.sync();
  assert.deepEqual(moves,[[3,folder],[1,folder],[1,'Gmail-Papierkorb']]);
  assert.equal(active.status().counts.trashed,1);
  assert.equal(messages[1].folder,'INBOX');

  messages.push(
    message(7,'Ein gelesenes Angebot zum Markieren',offer,['\\Seen']),
    message(8,'Gelesene Rechnung zu Ihrem Angebot',offer,['\\Seen']),
    message(9,'Ein ungelesenes Angebot zum Öffnen',offer)
  );
  const includeRead=createMailTriage({...options,config:{...config,HOM_MAIL_MODE:'quarantine',HOM_MAIL_INCLUDE_READ:'1'}});
  await includeRead.sync();
  assert.deepEqual(moves.slice(3),[[9,folder]]);
  messages.find(item=>item.uid===7).flags.add('\\Flagged');
  messages.find(item=>item.uid===9).flags.add('\\Seen');
  date+=14*86400000-1;
  await includeRead.sync();
  assert.equal(moves.length,4);
  date++;
  await includeRead.sync();
  assert.equal(moves.length,4);
  assert.equal(messages.find(item=>item.uid===8).folder,'INBOX');

  messages.push(message(10,'Magazin-Newsletter',digest,['\\Seen']),message(11,'Hinweis zu Ihrer Rechnung',digest,['\\Seen']));
  await includeRead.sync();
  assert.equal(moves.length,4);
  const includeNewsletters=createMailTriage({...options,config:{...config,HOM_MAIL_MODE:'quarantine',HOM_MAIL_INCLUDE_READ:'1',HOM_MAIL_INCLUDE_NEWSLETTERS:'1'}});
  await includeNewsletters.sync();
  assert.equal(moves.length,4);
  assert.equal(messages.find(item=>item.uid===11).folder,'INBOX');

  const datedOffer='25 % Rabatt mit dem Rabattcode: WINTER25. Gültig bis 30.12.2026.';
  messages.push(message(12,'Deal mit Rabattcode',datedOffer),message(13,'Rabattcode ohne Datum','Rabattcode: SOMMER20 für Eure nächste Bestellung im Shop.'),
    message(14,'Rabattcode mit Stern',datedOffer,['\\Flagged']),message(15,'Rechnung mit Rabattcode',datedOffer),
    message(16,'Newsletter mit Coupon',datedOffer));
  const find=id=>messages.find(item=>item.uid===id);
  find(16).folder=folder;
  const hashedAccount=db.prepare('SELECT account FROM mail_triage LIMIT 1').get().account;
  db.prepare('INSERT INTO mail_triage (account,message_id,state,changed_at) VALUES(?,?,?,?)').run(hashedAccount,'16','held',date-20*86400000);
  const coupons=createMailTriage({...options,config:{...config,HOM_MAIL_MODE:'quarantine',HOM_MAIL_INCLUDE_READ:'1',HOM_MAIL_INCLUDE_NEWSLETTERS:'1',HOM_MAIL_COUPONS:'1'}});
  await coupons.sync();
  assert.equal(coupons.status().lastError,null);
  assert.equal(coupons.status().counts.coupon,4);
  assert.equal(find(12).folder,'INBOX');
  assert.equal(find(16).folder,folder);
  assert.equal(find(15).labels.has('COUPON!'),false);
  find(12).flags.add('\\Seen');
  find(16).labels.delete('COUPON!');
  date=Date.parse('2026-12-30T22:59:59Z');
  await coupons.sync();
  assert.equal(find(12).folder,'INBOX');
  date+=1000;
  await coupons.sync();
  assert.equal(find(12).folder,'Gmail-Papierkorb');
  assert.equal(find(13).folder,'INBOX');
  assert.equal(find(14).folder,'INBOX');
  assert.equal(find(16).folder,folder);
});

test('Rabattcodes brauchen belegte und eindeutige Ablaufdaten',()=>{
  assert.deepEqual(findCoupon('Rabattcode SAVE20','Gültig bis 29. Februar 2028.'),{expires:'2028-02-29'});
  assert.deepEqual(findCoupon('Rabattcode SAVE20','Gültig bis 29. Februar 2027.'),{expires:null});
  assert.deepEqual(findCoupon('Rabattcode SAVE20','Gültig bis 29.12.2026. Gültig bis 31.12.2026.'),{expires:null});
  assert.deepEqual(findCoupon('Rabattcode SAVE20 und Aktionscode SAVE30','Gültig bis 31.12.2026.'),{expires:null});
  assert.equal(findCoupon('Heute im Angebot','20 Prozent Rabatt, kein Code nötig.'),null);
});

test('Eindeutige Kampagnen erfordern Werbesignale und schützen Vertragsmails sowie Antworten',()=>{
  const {campaignAdvertising}=require('../src/mail-triage');
  const ad={subject:'Black Friday: 30 % Rabatt',text:'Nur heute gilt 30 % Rabatt auf ausgewählte Produkte.',
    headers:new Map([['list-unsubscribe','<mailto:list@example.test>']])};
  assert.equal(campaignAdvertising(ad,false),true);
  assert.equal(campaignAdvertising({...ad,subject:'Black Friday: Rechnung für Ihre Bestellung'},true),false);
  assert.equal(campaignAdvertising({...ad,attachments:[{filename:'Angebot.pdf'}]},true),false);
  assert.equal(campaignAdvertising({...ad,inReplyTo:'<laufender-vorgang@example.test>'},true),false);
  assert.equal(campaignAdvertising({...ad,subject:'Angebot zur Reparatur'},true),false);
});

test('Ein Lauf verschiebt mehr als acht klare, ungelesene Kampagnen in die Werbeablage',async t=>{
  const db=new DatabaseSync(':memory:');
  const dir=mkdtempSync(join(tmpdir(),'hom-campaign-'));
  const password=join(dir,'password');
  writeFileSync(password,'synthetic');
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const ads=Array.from({length:12},(_,index)=>{
    const uid=index+1;
    return {uid,emailId:String(uid),folder:'INBOX',size:128,flags:new Set(),labels:new Set(),
      envelope:{subject:'Black Friday: 30 % Rabatt'}};
  });
  const everything=[...ads,{...ads[0],uid:20,emailId:'20',labels:new Set([String.fromCharCode(92)+'Important'])}];
  let folder='INBOX';
  const moved=[];
  const client={capabilities:new Set(['X-GM-EXT-1','MOVE']),mailbox:{uidValidity:1n},close(){},
    async list(){return [{path:'Trash',specialUse:String.fromCharCode(92)+'Trash'}];},
    async mailboxCreate(){},
    async getMailboxLock(path){folder=path;return {release(){}};},
    async search(){return everything.filter(item=>item.folder===folder).map(item=>item.uid);},
    async fetchAll(ids){return everything.filter(item=>item.folder===folder&&(!Array.isArray(ids)||ids.includes(item.uid)));},
    async fetchOne(uid){return {...everything.find(item=>item.uid===uid),source:Buffer.from('campaign')};},
    async messageMove(uid,destination){everything.find(item=>item.uid===uid).folder=destination;moved.push([uid,destination]);return true;}
  };
  let modelCalls=0;
  const triage=createMailTriage({db,garlic:{ready:true,classifyMail(){modelCalls++;}},connect:async()=>client,
    parse:async()=>({subject:'Black Friday: 30 % Rabatt',text:'Nur heute gibt es 30 % Rabatt auf die neue Kollektion.'}),
    config:{HOM_MAIL_MODE:'quarantine',HOM_MAIL_USER:'test@example.test',HOM_MAIL_PASSWORD_FILE:password}});
  await triage.sync();
  assert.equal(modelCalls,0);
  assert.equal(moved.length,12);
  assert.equal(moved.every(([,target])=>target==='HOM-Werbung-Pruefen'),true);
  assert.equal(everything.at(-1).folder,'INBOX');
  assert.equal(triage.status().fastMoved,12);
});

test('Gmail-Automatik startet in Vorschau und der gespeicherte Schalter kann sie pausieren',async t=>{
  const db=new DatabaseSync(':memory:');
  const dir=mkdtempSync(join(tmpdir(),'hom-automatic-mail-'));
  const secret=join(dir,'password');
  writeFileSync(secret,'synthetic');
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const changes=[];
  let logins=0;
  const config={HOM_MAIL_MODE:'off',HOM_MAIL_USER:'hom@example.test',HOM_MAIL_PASSWORD_FILE:secret};
  const options={db,config,garlic:{ready:true},connect:async()=>{
    logins++;
    return {capabilities:new Set(['X-GM-EXT-1']),mailbox:{uidValidity:1n},close(){},
      async getMailboxLock(){return {release(){}};},async search(){return [];}};
  }};
  const service=createMailTriage(options);
  t.after(()=>service.stop());
  assert.equal(service.status().automatic,false);
  assert.equal(service.status().mode,'off');
  service.start();
  assert.equal(logins,0);
  service.setAutomatic(true,value=>changes.push(value));
  await service.sync();
  assert.equal(logins,1);
  assert.equal(service.status().mode,'preview');
  service.setAutomatic(false,value=>changes.push(value));
  assert.deepEqual(changes,[true,false]);
  const restored=createMailTriage({...options,automaticOverride:changes.at(-1)});
  t.after(()=>restored.stop());
  restored.start();
  assert.equal(restored.status().automatic,false);
  assert.equal(logins,1);
});

test('Posteingang aufräumen überspringt gelesene Newsletter',async t=>{
  const db=new DatabaseSync(':memory:');
  const dir=mkdtempSync(join(tmpdir(),'hom-mail-inbox-'));
  const password=join(dir,'password');
  writeFileSync(password,'synthetic');
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  const sl=String.fromCharCode(92);
  const seen=sl+'Seen';
  const article='Diese Woche gibt es Neuigkeiten zu unserer Frühlingskollektion.';
  const message={uid:1,emailId:'newsletter',flags:new Set([seen]),labels:new Set(),size:100,folder:'INBOX',
    envelope:{subject:'Frühlings-Newsletter'}};
  let folder='INBOX';
  const moves=[];
  const client={capabilities:new Set(['X-GM-EXT-1','MOVE']),mailbox:{uidValidity:1n},close(){},async mailboxCreate(){},
    async list(){return [{path:'Trash',specialUse:sl+'Trash'}];},
    async getMailboxLock(path){folder=path;return {release(){}};},
    async search(query){return message.folder===folder&&!query.gmraw?.includes('subject:paket')?[1]:[];},
    async fetchAll(){return message.folder===folder?[message]:[];},
    async fetchOne(){return {...message,source:Buffer.from('synthetic')};},
    async messageFlagsRemove(uid,flags){assert.equal(uid,1);flags.forEach(flag=>message.flags.delete(flag));return true;},
    async messageMove(uid,destination){assert.equal(message.flags.has(seen),false);message.folder=destination;moves.push(destination);return true;}
  };
  const options={
    db,connect:async()=>client,garlic:{ready:true,classifyMail(input){assert.equal(input.mailingList,true);return {kind:'advertising',evidence:article};}},
    parse:async()=>({subject:message.envelope.subject,text:article,headers:new Map([['list-id','news.example.test']])}),
    config:{HOM_MAIL_MODE:'quarantine',HOM_MAIL_USER:'hom@example.test',HOM_MAIL_PASSWORD_FILE:password}
  };
  const triage=createMailTriage(options);
  await triage.sync();
  assert.deepEqual(moves,[]);
  let saved=false;
  triage.setInboxCleanup(true,value=>{saved=value;});
  await triage.sync();
  assert.equal(triage.status().lastError,null);
  assert.deepEqual(moves,[]);
  assert.equal(triage.status().counts.held,undefined);
  assert.equal(createMailTriage({...options,inboxCleanupOverride:saved}).status().inboxCleanup,true);
});

test('Gmail gibt die Prüfung nach fehlender oder leerer Passwortdatei wieder frei',async t=>{
  const db=new DatabaseSync(':memory:');
  const dir=mkdtempSync(join(tmpdir(),'hom-retry-')),secret=join(dir,'password');
  t.after(()=>{db.close();rmSync(dir,{recursive:true,force:true});});
  let connections=0;
  const mail=createMailTriage({db,garlic:{ready:true},config:{HOM_MAIL_MODE:'preview',
    HOM_MAIL_USER:'test@example.invalid',HOM_MAIL_PASSWORD_FILE:secret},
    connect:async()=>{connections++;return {capabilities:new Set(['X-GM-EXT-1']),close(){},
      mailbox:{uidValidity:1n},getMailboxLock:async()=>({release(){}}),search:async()=>[]};}});
  for(const value of [null,'','synthetic']){
    if(value!==null)writeFileSync(secret,value);
    const run=mail.sync();
    assert.equal(mail.sync(),run);
    await run;
    assert.equal(mail.status().running,false);
    if(!value)assert.match(mail.status().lastError,/Passwortdatei/);
  }
  assert.equal(connections,1);
  assert.equal(mail.status().lastError,null);
});

test('Aktive Mailregeln lassen die Hintergrundwartung höchstens alle zehn Minuten laufen und blockieren nicht bei deren Fehlern',async t=>{
  const db=new DatabaseSync(':memory:');
  const directory=mkdtempSync(join(tmpdir(),'hom-mail-'));
  const secret=join(directory,'test-password');
  writeFileSync(secret,'synthetic');
  t.after(()=>{db.close();rmSync(directory,{recursive:true,force:true});});
  let now=Date.parse('2026-12-01T12:00:00Z'),failArchive=true;
  const locks=[];
  const client={
    capabilities:new Set(['X-GM-EXT-1','MOVE']),mailbox:{uidValidity:1n},close(){},
    async getMailboxLock(path){locks.push(path);if(path==='Alle'&&failArchive)throw new Error('Archiv kaputt');return {release(){}};},
    async search(){return [];},
    async list(){return [{path:'Papierkorb',specialUse:'\\Trash'},{path:'Alle',specialUse:'\\All'}];},
    async fetchAll(){return [];}
  };
  const triage=createMailTriage({db,clock:()=>now,connect:async()=>client,garlic:{ready:true},
    config:{HOM_MAIL_MODE:'quarantine',HOM_MAIL_ARCHIVE_CLEANUP:'1',HOM_MAIL_USER:'test@example.invalid',HOM_MAIL_PASSWORD_FILE:secret}});
  const policy=require('../src/mail-rules').defaults();policy.enabled=true;
  triage.saveRules(policy);
  await triage.sync();
  assert.deepEqual(locks,['Alle','INBOX']);
  assert.match(triage.status().lastError,/Paperless-Mails/);
  assert.equal(triage.status().mailRules.lastError,null);
  locks.length=0;now+=60000;
  await triage.sync();
  assert.deepEqual(locks,['INBOX'],'Wartung läuft nicht bei jedem Stapel');
  locks.length=0;now+=10*60000;failArchive=false;
  await triage.sync();
  assert.deepEqual(locks,['Alle','INBOX']);
  assert.equal(triage.status().lastError,null);
  assert.equal(locks.includes('HOM-Werbung-Pruefen'),false,'keine neue Werbeablage anlegen');
});

test('Aktive Mailregeln legen Paketmeldungen bei jedem Lauf gelesen im Label ab',async t=>{
  const db=new DatabaseSync(':memory:');
  const directory=mkdtempSync(join(tmpdir(),'hom-mail-'));
  const secret=join(directory,'test-password');
  writeFileSync(secret,'synthetic');
  t.after(()=>{db.close();rmSync(directory,{recursive:true,force:true});});
  const seen='\\Seen';
  let now=Date.parse('2026-12-01T12:00:00Z'),refuse=false;
  const make=(uid,subject,read=false)=>({uid,emailId:'m'+uid,flags:new Set(read?[seen]:[]),labels:new Set(),size:100,
    internalDate:new Date(now),bodyStructure:{type:'text/plain'},envelope:{subject,from:[{address:'info@dhl.de'}]}});
  let inbox=[make(1,'Ihr Paket ist unterwegs'),make(2,'Ihr Paket wurde zugestellt',true),make(3,'Ihr Paket ist abholbereit')];
  const label=[];
  const client={
    capabilities:new Set(['X-GM-EXT-1','MOVE']),mailbox:{uidValidity:1n},close(){},
    async getMailboxLock(){return {release(){}};},
    async list(){return [{path:'Papierkorb',specialUse:'\\Trash'}];},
    async search(query){return /^in:inbox /.test(query.gmraw||'')?inbox.map(m=>m.uid):query.seen===false?inbox.filter(m=>!m.flags.has(seen)).map(m=>m.uid):[];},
    async fetchAll(ids){return inbox.filter(m=>ids.includes(m.uid));},
    async fetchOne(uid,query){return query.source?null:inbox.find(m=>m.uid===uid);},
    async mailboxCreate(){},
    async messageFlagsAdd(uid,flags){flags.forEach(flag=>inbox.find(m=>m.uid===uid).flags.add(flag));return true;},
    async messageMove(uid,path){if(refuse)return false;label.push([uid,path,inbox.find(m=>m.uid===uid).flags.has(seen)]);inbox=inbox.filter(m=>m.uid!==uid);return true;}
  };
  const triage=createMailTriage({db,clock:()=>now,connect:async()=>client,garlic:{ready:true},inboxCleanupOverride:true,
    config:{HOM_MAIL_MODE:'quarantine',HOM_MAIL_USER:'test@example.invalid',HOM_MAIL_PASSWORD_FILE:secret}});
  const policy=require('../src/mail-rules').defaults();policy.enabled=true;
  triage.saveRules(policy);
  await triage.sync();
  assert.equal(triage.status().lastError,null);
  assert.deepEqual(label,[[1,'HOM-Paketstatus',true],[2,'HOM-Paketstatus',true]]);
  assert.deepEqual(inbox.map(m=>[m.uid,m.flags.has(seen)]),[[3,false]]);
  now+=120000;refuse=true;inbox.push(make(4,'Ihre Sendung kommt heute'));
  await triage.sync();
  assert.match(triage.status().lastError,/Paketmeldungen/);
  assert.equal(triage.status().mailRules.progress.stage,'Posteingang vollständig geprüft','die Regeln laufen trotzdem');
  refuse=false;now+=120000;
  await triage.sync();
  assert.equal(triage.status().lastError,null);
  assert.equal(label.length,3);
  triage.setInboxCleanup(false,()=>{});inbox.push(make(5,'Ihr Paket ist unterwegs'));now+=120000;
  await triage.sync();
  assert.equal(label.length,3,'pausiert bleibt alles im Posteingang');
});
