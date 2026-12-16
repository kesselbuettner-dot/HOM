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
      CREATE TABLE auth_users(id INTEGER PRIMARY KEY,display_name TEXT,active INTEGER,role TEXT);
      CREATE TABLE invoices(id INTEGER PRIMARY KEY,provider TEXT,invoice_number TEXT,household_id INTEGER,paperless_document_id INTEGER);
      INSERT INTO households VALUES(1,'Haushalt Nord',1);
      INSERT INTO auth_users VALUES(2,'Person Süd',1,'user');
      INSERT INTO invoices VALUES(20,'Telekom','R-101',1,NULL);`);
    const routing=createDocumentRouting(db);
    const mail={tags:[10],owner:7,content:'Telekom Vertragsnummer ABC-54321'};
    assert.equal(routing.proposal(mail,{sender:'Telekom'}),null);
    const settings={mail_tag:10,scanner_tag:11,mappings:[{owner:7,target:{kind:'household',id:1}}],
      rules:[{sender:'Telekom',reference:'ABC-54321',target:{kind:'person',id:2}}]};
    routing.save(settings);
    const scan={...mail,tags:[11]};
    assert.equal(routing.proposal(mail,{sender:'Telekom'}).target.name,'Haushalt Nord');
    assert.equal(routing.proposal(scan,{sender:'Telekom'}).target.name,'Person Süd');
    const assigned=routing.assign('archiv-a',101,{kind:'household',id:1},'Eric');
    assert.equal(assigned.target.name,'Haushalt Nord');
    assert.equal(routing.assigned('archiv-b',101),null);
    assert.deepEqual(routing.targets().map(row=>row.kind),['house','household','person']);
    const invoice={type:'invoice',sender:'Telekom',invoice_number:'R-101'};
    assert.equal(routing.expense({id:101},invoice,assigned).id,20);
    assert.equal(routing.linkExpense({id:101},invoice,assigned,20).linked,true);
    assert.throws(()=>routing.linkExpense({id:102},invoice,assigned,20),{status:409});
    assert.equal(db.prepare('SELECT count(*) AS n FROM invoices').get().n,1);
    assert.equal(routing.proposal({...scan,content:'Telekom ABC-543210'},{sender:'Telekom'}).target,null);
    assert.equal(routing.proposal({...scan,tags:[10,11]},{sender:'Telekom'}).target,null);
    routing.save({...settings,rules:[...settings.rules,{...settings.rules[0],target:{kind:'house'}}]});
    assert.equal(routing.proposal(scan,{sender:'Telekom'}).target,null);
    assert.throws(()=>routing.save({...settings,scanner_tag:10}),{status:400});
    db.exec('UPDATE households SET active=0 WHERE id=1');
    assert.equal(routing.proposal(mail,{sender:'Telekom'}).target,null);
    db.exec('UPDATE households SET active=1 WHERE id=1');
    routing.save({...settings,rules:[]});
    const learned={...scan,content:'Telekom\nVertragsnummer:ABC-54321'};
    const analysis={type:'invoice',sender:'Telekom'};
    assert.equal(routing.learningCandidate(learned,analysis).reference_kind,'contract');
    assert.equal(routing.learningCandidate({...learned,tags:[10]},analysis),null);
    routing.learn(learned,analysis,{kind:'house'});
    assert.equal(routing.proposal(learned,analysis).target.kind,'house');
    assert.equal(routing.proposal({...learned,content:'Telekom Rechnungsnummer ABC-54321'},analysis).target,null);
    assert.throws(()=>routing.learn(learned,analysis,{kind:'person',id:2}),{status:409});
  }finally{db.close();}
});

test('Papierkorb schützt alle HOM-Verknüpfungen auch nach einem Wechsel des Archivbereichs',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    db.exec(`CREATE TABLE invoices(paperless_document_id INTEGER);
      CREATE TABLE tariffs(paperless_document_id INTEGER);
      CREATE TABLE post_tasks(document_id INTEGER);
      CREATE TABLE post_document_routing(document_id INTEGER);
      CREATE TABLE post_decisions(document_id INTEGER);
      CREATE TABLE post_documents(id INTEGER,payment TEXT,paid_at TEXT);
      INSERT INTO post_documents VALUES(6,'{}',NULL),(7,NULL,'2026-01-01'),(8,NULL,NULL);`);
    const linked=require('../src/document-routing').createLinkCheck(db);
    assert.equal(linked(1),false);
    db.exec(`INSERT INTO invoices VALUES(1);
      INSERT INTO tariffs VALUES(2);
      INSERT INTO post_tasks VALUES(3);
      INSERT INTO post_document_routing VALUES(4);
      INSERT INTO post_decisions VALUES(5);`);
    for(let id=1;id<=7;id++)assert.equal(linked(id),true);
    assert.equal(linked(8),false);
  }finally{db.close();}
});
