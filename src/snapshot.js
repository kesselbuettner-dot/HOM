'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {DatabaseSync}=require('node:sqlite');

// The database copy defines which immutable PDF names belong in this snapshot.
// If a concurrent edit removes a referenced file, abort the entire snapshot.
function snapshot(source,target){
  const filename='hauskosten.sqlite';
  const input=new DatabaseSync(path.join(source,filename),{readOnly:true});
  let created=false;
  try{
    fs.mkdirSync(target,{mode:0o700});
    created=true;
    const dest=path.join(target,filename);
    input.prepare('VACUUM INTO ?').run(dest);
    const copy=new DatabaseSync(dest);
    try{
      if(copy.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='auth_sessions'").get())
        copy.exec('PRAGMA secure_delete=ON; DELETE FROM auth_sessions;');
      if(copy.prepare('PRAGMA integrity_check').get().integrity_check!=='ok'||copy.prepare('PRAGMA foreign_key_check').get())
        throw new Error('Datenbankprüfung fehlgeschlagen.');
      fs.mkdirSync(path.join(target,'attachments'),{mode:0o700});
      for(const row of copy.prepare('SELECT DISTINCT attachment_file FROM invoices WHERE attachment_file IS NOT NULL').iterate()){
        const name=row.attachment_file;
        const file=path.join(source,'attachments',name);
        if(!/^[a-zA-Z0-9-]+\.pdf$/.test(name)||!fs.lstatSync(file).isFile())
          throw new Error('Ungültiger Beleg in der Datenbank.');
        fs.copyFileSync(file,path.join(target,'attachments',name),fs.constants.COPYFILE_EXCL);
      }
    }finally{copy.close();}
    fs.writeFileSync(path.join(target,'HOM-SNAPSHOT.OK'),new Date().toISOString(),{flag:'wx'});
  }catch(err){
    if(created)fs.rmSync(target,{recursive:true,force:true});
    throw err;
  }finally{input.close();}
}
if(require.main===module){
  const target=process.argv[2];
  if(!target||!path.isAbsolute(target))throw new Error('Neuen absoluten Zielpfad angeben.');
  snapshot(process.env.HAUSKOSTEN_DATA||path.join(__dirname,'..','data'),target);
  console.log('HOM-Vollsicherung abgeschlossen.');
}
module.exports={snapshot};
