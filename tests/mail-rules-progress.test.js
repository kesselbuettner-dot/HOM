'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {createMailRules,defaults}=require('../src/mail-rules');

const DAY=86400000;
const boxes=[{specialUse:'\\Trash',path:'Trash'}];

function fixture({messages,texts,clock}){
  const moved=[];
  const client={
    capabilities:new Set(['MOVE']),
    async getMailboxLock(){return {release(){}};},
    async search(query){return query.gmraw?[]:messages.filter(m=>query.all||!m.flags.has('\\Seen')).map(m=>m.uid);},
    async fetchAll(ids){return messages.filter(m=>ids.includes(m.uid));},
    async fetchOne(id,query){const m=messages.find(x=>x.uid===id);return m&&{...m,...(query.source?{source:Buffer.from(String(id))}:{})};},
    async messageFlagsAdd(id,flags){flags.forEach(flag=>messages.find(m=>m.uid===id).flags.add(flag));return true;},
    async messageMove(id,folder){moved.push([id,folder]);const index=messages.findIndex(m=>m.uid===id);messages.splice(index,1);return true;}
  };
  const parse=async source=>{const id=Number(source.toString());return {subject:'Angebote',text:texts[id],headers:new Map([['list-id','x']]),attachments:[]};};
  return {client,moved,parse,clock};
}
const message=(uid,ageDays,now)=>({uid,emailId:'m'+uid,size:100,flags:new Set(),labels:new Set(),
  internalDate:new Date(now-ageDays*DAY),envelope:{subject:'Angebote'}});

test('Erkannte Werbung vor Ablauf der Frist bleibt ungelesen und wird zum Fälligkeitstag ohne neue KI-Anfrage gelöscht',async()=>{
  const db=new DatabaseSync(':memory:');
  try{
    let now=Date.parse('2026-12-01T12:00:00Z'),calls=0;
    const offer='Unsere Winteraktion bietet diese Woche viele günstige Sonderangebote.';
    const messages=[message(1,2,now)];
    const {client,moved,parse}=fixture({messages,texts:{1:offer}});
    const service=createMailRules({db,account:'due',clock:()=>now,protectedCorrespondence:()=>false,parse});
    const policy=defaults();policy.enabled=true;
    policy.categories.advertising.action='trash';policy.categories.advertising.days=14;
    service.save(policy);
    const garlic={async classifyMail(){calls++;return {kind:'advertising',evidence:offer};}};
    await service.sync(client,boxes,garlic);
    assert.equal(calls,1);
    assert.deepEqual(moved,[]);
    assert.equal(messages[0].flags.has('\\Seen'),false,'nicht fällige Werbung darf nicht als gelesen markiert werden');
    now+=5*DAY;
    await service.sync(client,boxes,garlic);
    assert.deepEqual(moved,[]);
    now+=8*DAY;
    await service.sync(client,boxes,garlic);
    assert.deepEqual(moved,[[1,'Trash']]);
    assert.equal(calls,1,'die gespeicherte Einordnung ersetzt eine zweite KI-Anfrage');
  }finally{db.close();}
});

test('Ein KI-Zeitlimit stellt nur die betroffene Mail zurück, der Rest des Stapels wird bearbeitet',async()=>{
  const db=new DatabaseSync(':memory:');
  try{
    let now=Date.parse('2026-12-01T12:00:00Z');
    const texts={},messages=[];
    for(let uid=1;uid<=4;uid++){texts[uid]='Sonderangebot Nummer '+uid+': Gartenmöbel jetzt besonders günstig.';messages.push(message(uid,40,now));}
    const {client,moved,parse}=fixture({messages,texts});
    const service=createMailRules({db,account:'partial',clock:()=>now,protectedCorrespondence:()=>false,parse});
    const policy=defaults();policy.enabled=true;policy.categories.advertising.action='trash';service.save(policy);
    const timeout=()=>Object.assign(new Error('Timeout'),{code:'garlic_timeout'});
    const garlic={
      async classifyMails(){throw timeout();},
      async classifyMail(input){
        const quote=input.evidenceOptions.find(q=>q.includes('Sonderangebot'));
        if(quote.includes('Nummer 2'))throw timeout();
        return {kind:'advertising',evidence:quote};
      }
    };
    await service.sync(client,boxes,garlic);
    assert.deepEqual(moved.map(m=>m[0]).sort(),[1,3,4]);
    assert.match(service.status().lastError,/1 Mail wurde/);
    assert.equal(service.status().progress.stage!=='Prüfung unterbrochen',true);
  }finally{db.close();}
});

test('Die KI bekommt den Mailtext nur einmal',async()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const now=Date.parse('2026-12-01T12:00:00Z'),offer='Unsere Winteraktion bietet diese Woche viele günstige Sonderangebote.';
    const {client,parse}=fixture({messages:[message(1,40,now)],texts:{1:offer}});
    const service=createMailRules({db,account:'once',clock:()=>now,protectedCorrespondence:()=>false,parse});
    const policy=defaults();policy.enabled=true;policy.categories.advertising.action='trash';service.save(policy);
    let seen;
    await service.sync(client,boxes,{async classifyMail(input){seen=input;return {kind:'keep'};}});
    assert.equal(Object.hasOwn(seen,'text'),false);
    assert.ok(seen.evidenceOptions.some(q=>q.includes('Winteraktion')));
  }finally{db.close();}
});

test('Zahlungsarten und Fußzeilen schützen Werbung nicht mehr, echte Rechnungen bleiben geschützt',async()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const now=Date.parse('2026-12-01T12:00:00Z');
    const texts={
      1:'Unsere Winteraktion: Jacken jetzt günstiger. Bequem auf Rechnung bestellen oder Kauf auf Rechnung nutzen.\nAlle Zahlungsarten im Shop.\nImpressum\nRechnungsadresse und Zahlungsbedingungen siehe AGB.',
      2:'Ihre Rechnung Nr. 4711 über 89,90 Euro ist bis zum 15.12.2026 fällig.'
    };
    const {client,moved,parse}=fixture({messages:[message(1,40,now),message(2,40,now)],texts});
    const service=createMailRules({db,account:'footer',clock:()=>now,protectedCorrespondence:()=>false,parse});
    const policy=defaults();policy.enabled=true;policy.categories.advertising.action='trash';service.save(policy);
    const classified=[];
    await service.sync(client,boxes,{async classifyMail(input){
      const quote=input.evidenceOptions.find(q=>/Winteraktion|Rechnung Nr/.test(q));classified.push(quote);
      return {kind:'advertising',evidence:quote};
    }});
    assert.equal(classified.length,1,'die Rechnung darf gar nicht erst zur KI');
    assert.deepEqual(moved,[[1,'Trash']]);
  }finally{db.close();}
});

test('Regelmäßige Läufe lesen Metadaten nur für Mails, die noch eine Entscheidung brauchen',async()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const now=Date.parse('2026-12-01T12:00:00Z');
    const texts={},messages=[];
    for(let uid=1;uid<=3;uid++){texts[uid]='Hallo, hier ist eine kurze persönliche Nachricht Nummer '+uid+'.';messages.push(message(uid,40,now));}
    const {client,parse}=fixture({messages,texts});
    const fetched=[],fetchAll=client.fetchAll;
    client.fetchAll=async ids=>{fetched.push([...ids]);return fetchAll(ids);};
    client.mailbox={uidValidity:7n};
    const service=createMailRules({db,account:'settled',clock:()=>now,protectedCorrespondence:()=>false,parse});
    const policy=defaults();policy.enabled=true;policy.categories.advertising.action='trash';service.save(policy);
    const garlic={async classifyMail(){return {kind:'keep'};}};
    await service.sync(client,boxes,garlic);
    assert.deepEqual(fetched,[[1,2,3]]);
    messages.push(message(4,1,now));texts[4]='Noch eine kurze persönliche Nachricht ohne Werbung.';
    await service.sync(client,boxes,garlic);
    assert.deepEqual(fetched[1],[4],'nur die neue Mail wird eingelesen');
    assert.equal(service.status().progress.total,4);
    assert.equal(service.status().progress.processed,4);
    client.mailbox={uidValidity:8n};
    await service.sync(client,boxes,garlic);
    assert.deepEqual(fetched[2],[1,2,3,4],'neue UIDVALIDITY verwirft den Zwischenspeicher');
    service.save(policy);
    await service.sync(client,boxes,garlic);
    assert.deepEqual(fetched[3],[1,2,3,4],'geänderte Regeln prüfen alles neu');
  }finally{db.close();}
});
