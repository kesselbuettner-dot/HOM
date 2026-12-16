'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {DatabaseSync}=require('node:sqlite');
const {snapshot}=require('../src/snapshot');

test('Vollsicherung enthält WAL-Daten, Regeln, Bearbeitungsstände und PDFs ohne Sitzungen',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hom-snapshot-'));
  const dest=path.join(dir,'copy');
  const db=new DatabaseSync(path.join(dir,'hauskosten.sqlite'));
  t.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true});});
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE invoices(attachment_file TEXT); INSERT INTO invoices VALUES ('test.pdf');"+
    "CREATE TABLE settings(value TEXT); INSERT INTO settings VALUES ('Scannerregel');"+
    "CREATE TABLE post_documents(review TEXT); INSERT INTO post_documents VALUES ('manual');"+
    "CREATE TABLE auth_sessions(token_hash TEXT); INSERT INTO auth_sessions VALUES ('secret');");
  fs.mkdirSync(path.join(dir,'attachments'));
  assert.throws(()=>snapshot(dir,dest));
  assert.equal(fs.existsSync(dest),false);
  fs.writeFileSync(path.join(dir,'attachments/test.pdf'),'%PDF-test');
  snapshot(dir,dest);
  assert.throws(()=>snapshot(dir,dest),{code:'EEXIST'});
  const copy=new DatabaseSync(path.join(dest,'hauskosten.sqlite'),{readOnly:true});
  try{
    assert.equal(copy.prepare('SELECT value FROM settings').get().value,'Scannerregel');
    assert.equal(copy.prepare('SELECT review FROM post_documents').get().review,'manual');
    assert.equal(copy.prepare('SELECT * FROM auth_sessions').get(),undefined);
    assert.equal(db.prepare('SELECT * FROM auth_sessions').get().token_hash,'secret');
    assert.equal(fs.readFileSync(path.join(dest,'attachments/test.pdf'),'utf8'),'%PDF-test');
    assert.ok(fs.existsSync(path.join(dest,'HOM-SNAPSHOT.OK')));
  }finally{copy.close();}
});
