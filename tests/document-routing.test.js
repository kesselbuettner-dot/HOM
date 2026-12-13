'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {createDocumentRouting}=require('../src/document-routing');

test('Mail übernimmt den Archiv-Eigentümer; Scans brauchen eine eindeutige belegte Regel',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    db.exec(`CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE households(id INTEGER PRIMARY KEY,name TEXT,active INTEGER);
      CREATE TABLE auth_users(id INTEGER PRIMARY KEY,display_name TEXT,active INTEGER);
      INSERT INTO households VALUES(1,'Haushalt Nord',1);
      INSERT INTO auth_users VALUES(2,'Person Süd',1);`);
    const routing=createDocumentRouting(db);
    const mail={tags:[10],owner:7,content:'Telekom Vertragsnummer ABC-54321'};
    assert.equal(routing.proposal(mail,{sender:'Telekom'}),null);
    const settings={mail_tag:10,scanner_tag:11,mappings:[{owner:7,target:{kind:'household',id:1}}],
      rules:[{sender:'Telekom',reference:'ABC-54321',target:{kind:'person',id:2}}]};
    routing.save(settings);
    const scan={...mail,tags:[11]};
    assert.equal(routing.proposal(mail,{sender:'Telekom'}).target.name,'Haushalt Nord');
    assert.equal(routing.proposal(scan,{sender:'Telekom'}).target.name,'Person Süd');
    assert.equal(routing.proposal({...scan,content:'Telekom ABC-543210'},{sender:'Telekom'}).target,null);
    assert.equal(routing.proposal({...scan,tags:[10,11]},{sender:'Telekom'}).target,null);
    routing.save({...settings,rules:[...settings.rules,{...settings.rules[0],target:{kind:'house'}}]});
    assert.equal(routing.proposal(scan,{sender:'Telekom'}).target,null);
    assert.throws(()=>routing.save({...settings,scanner_tag:10}),{status:400});
    db.exec('UPDATE households SET active=0 WHERE id=1');
    assert.equal(routing.proposal(mail,{sender:'Telekom'}).target,null);
  }finally{db.close();}
});
