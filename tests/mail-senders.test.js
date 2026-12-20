'use strict';

const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {createMailRules,defaults}=require('../src/mail-rules');
const {createHash}=require('node:crypto');

const DAY=86400000,SEEN='\\Seen';
const boxes=[{specialUse:'\\Trash',path:'Trash'}];
const offer='Diese Woche gibt es viele günstige Angebote im ganzen Sortiment.';
// Jede zehnte Mail geht zur Kontrolle an die KI. Hier zählen nur die übrigen, außer der Test will die Kontrolle.
const control=id=>parseInt(createHash('sha256').update(id).digest('hex').slice(0,8),16)%10===0;

function setup(t){
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  const now=Date.parse('2026-12-20T12:00:00Z');
  const inbox=[],trash=[],asked=[];let box='INBOX',uid=0,kind='advertising';
  const list=()=>box==='Trash'?trash:inbox;
  const client={
    capabilities:new Set(['MOVE']),
    async getMailboxLock(name){box=name;return {release(){box='';}};},
    async search(query){return query.gmraw?[]:list().filter(m=>query.all||!m.flags.has(SEEN)).map(m=>m.uid);},
    async fetchAll(ids){return list().filter(m=>ids.includes(m.uid));},
    async fetchOne(id,query){const m=list().find(x=>x.uid===id);return m&&{...m,...(query.source?{source:Buffer.from(String(id))}:{})};},
    async messageFlagsAdd(id,flags){flags.forEach(flag=>list().find(m=>m.uid===id).flags.add(flag));return true;},
    async messageMove(id){trash.push(...inbox.splice(inbox.findIndex(m=>m.uid===id),1));return true;}
  };
  const add=({from='news@shop.example',subject='Neue Angebote',text=offer,bulk=true,checkup=false}={})=>{
    let id;do{uid++;id='m'+uid;}while(control(id)!==checkup);
    const mail={uid,emailId:id,size:100,flags:new Set(),labels:new Set(),internalDate:new Date(now-30*DAY),
      envelope:{subject,from:[{address:from}]},text,bulk};
    inbox.push(mail);return mail;
  };
  const service=createMailRules({db,account:'a',clock:()=>now,protectedCorrespondence:()=>false,parse:async source=>{
    const mail=inbox.find(m=>m.uid===Number(source.toString()));
    return {subject:mail.envelope.subject,text:mail.text,headers:new Map(mail.bulk?[['list-unsubscribe','x']]:[]),attachments:[]};
  }});
  const policy=defaults();policy.enabled=true;
  for(const key of ['advertising','newsletter','social'])Object.assign(policy.categories[key],{action:'trash',days:14});
  service.save(policy);
  const garlic={async classifyMail(input){asked.push(input.subject);const result=typeof kind==='function'?kind(input):kind;
    return {kind:result,evidence:result==='keep'?null:offer};}};
  const run=async()=>{asked.length=0;await service.sync(client,boxes,garlic);return asked.length;};
  return {db,service,policy,inbox,trash,asked,add,run,answer:value=>{kind=value;},client,garlic};
}
const teach=async(s,options={},count=3)=>{for(let i=0;i<count;i++)s.add({...options,subject:options.subject||'Aktion '+'abcdefgh'[i]});await s.run();};

test('Nach drei gleichen KI-Urteilen räumt HOM Rundmails eines Absenders ohne KI auf',async t=>{
  const s=setup(t);
  await teach(s);
  assert.equal(s.trash.length,3);
  s.add({subject:'Ganz neues Thema'});s.add({from:'fremd@other.example'});
  assert.equal(await s.run(),1,'nur der unbekannte Absender geht an die KI');
  assert.equal(s.service.status().progress.learned,1);
  assert.equal(s.trash.length,5);
  assert.doesNotMatch(JSON.stringify(s.db.prepare('SELECT * FROM mail_sender_verdicts').all()),/shop\.example|Aktion/);
});

test('Zweifelsfälle eines bekannten Absenders gehen an die KI oder bleiben geschützt',async t=>{
  const s=setup(t);
  await teach(s);
  s.answer('keep');
  for(const subject of ['Ihre Bestellung 4711','Ihr Vertrag ändert sich','Your booking'])s.add({subject});
  s.add({subject:'Hallo',bulk:false});
  s.add({subject:'Kontrolle',checkup:true});
  s.add({subject:'Aktuelles',text:'Anbei erhalten Sie die Rechnung zu Ihrem Einkauf vom Montag.'});
  assert.equal(await s.run(),5);
  assert.equal(s.trash.length,3,'nichts davon wandert in den Papierkorb');
  s.add({subject:'Neue Angebote'});
  assert.equal(await s.run(),1,'ein „Behalten“ beendet die Abkürzung für den Absender');
});

test('Bei gemischten Absendern zählt der gleiche Betreff ohne Nummern',async t=>{
  const s=setup(t);
  s.answer(input=>/Wochenangebote/.test(input.subject)?'advertising':'keep');
  for(const subject of ['Neues von uns','Wochenangebote KW 49','Wochenangebote KW 50'])s.add({subject});
  await s.run();
  s.add({subject:'Wochenangebote KW 51'});s.add({subject:'Noch etwas Neues'});
  await s.run();
  assert.deepEqual(s.asked,['Noch etwas Neues']);
});

test('Uneinheitliche Werbeurteile folgen der vorsichtigeren Regel',async t=>{
  const s=setup(t);
  s.policy.categories.newsletter.action='keep';s.service.save(s.policy);
  s.answer(input=>/Aktion a/.test(input.subject)?'newsletter':'advertising');
  await teach(s);
  const mail=s.add({subject:'Weiteres'});
  assert.equal(await s.run(),0);
  assert.ok(s.inbox.includes(mail),'Newsletter sollen bleiben, also bleibt auch diese Mail');
});

test('Starthilfe lernt aus dem Papierkorb, geänderte Erkennungshilfen löschen das Gelernte',async t=>{
  const s=setup(t);
  await teach(s,{},5);
  s.db.exec('DELETE FROM mail_sender_verdicts');
  s.db.exec("DELETE FROM settings WHERE key LIKE 'mail_senders_imported_%'");
  s.add();
  assert.equal(await s.run(),0);
  s.policy.categories.advertising.days=7;s.service.save(s.policy);
  s.add();
  assert.equal(await s.run(),0,'eine andere Wartezeit ändert die Einordnung nicht');
  s.policy.categories.social.keywords=['Jobs'];s.service.save(s.policy);
  s.add();
  assert.equal(await s.run(),1);
});

test('Scheitert die Starthilfe, läuft die Prüfung weiter',async t=>{
  const s=setup(t);
  await teach(s);
  s.db.exec("DELETE FROM settings WHERE key LIKE 'mail_senders_imported_%'");
  const lock=s.client.getMailboxLock;
  s.client.getMailboxLock=async name=>{if(name==='Trash')throw new Error('kaputt');return lock(name);};
  s.add();await s.run();
  assert.equal(s.trash.length,4);
  assert.equal(s.service.status().lastError,null);
});

test('Eine zurückgeholte Mail bleibt und beendet die Abkürzung',async t=>{
  const s=setup(t);
  await teach(s);
  const back=s.trash.pop();back.flags.delete(SEEN);back.uid+=1000;s.inbox.push(back); // Gmail vergibt eine neue UID
  assert.equal(await s.run(),0);
  assert.ok(s.inbox.includes(back));
  s.add();
  assert.equal(await s.run(),1);
});
