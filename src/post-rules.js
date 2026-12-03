'use strict';

const {types,kinds}=require('./garlic');

const fields=['title','sender','content'];
const normalize=value=>String(value??'').normalize('NFKC').toLocaleLowerCase('de-DE');
const invalid=(message,status=400)=>Object.assign(new Error(message),{status});

function createRules(db,atomic) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS post_rule_versions (
      scope TEXT NOT NULL, rule_id INTEGER NOT NULL, version INTEGER NOT NULL,
      name TEXT NOT NULL, position INTEGER NOT NULL, active INTEGER NOT NULL,
      document_type TEXT NOT NULL, field TEXT NOT NULL, contains_text TEXT NOT NULL,
      kind TEXT NOT NULL, description TEXT NOT NULL, priority TEXT NOT NULL,
      source_decision TEXT REFERENCES post_decisions(request_id),
      actor TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(scope,rule_id,version)
    );
  `);
  const latest=db.prepare(`SELECT * FROM post_rule_versions r WHERE scope=? AND
    version=(SELECT MAX(version) FROM post_rule_versions WHERE scope=r.scope AND rule_id=r.rule_id)
    ORDER BY position,rule_id`);
  const versions=db.prepare('SELECT * FROM post_rule_versions WHERE scope=? AND rule_id=? ORDER BY version DESC');
  const insert=db.prepare('INSERT INTO post_rule_versions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  function save(scope,input,actor,source=null) {
    if (!input||typeof input!=='object') throw invalid('Ungültige Dokumentregel.');
    const {rule_id,version,active,document_type,field,kind,priority}=input;
    const {position}=input;
    const name=String(input.name??'').trim();
    const contains=String(input.contains_text??'').trim();
    const description=String(input.description??'').trim();
    if (!name||name.length>120||!contains||contains.length>200||!description||description.length>1000||
        !Number.isSafeInteger(position)||position<0||position>10000||typeof active!=='boolean'||
        document_type!==''&&!Object.hasOwn(types,document_type)||!fields.includes(field)||
        kind==='pay'||!Object.hasOwn(kinds,kind)||!['low','normal','high'].includes(priority))
      throw invalid('Bitte prüft Name, Reihenfolge, Bedingung und vorgeschlagene Aufgabe.');
    return atomic(()=>{
      const previous=rule_id===undefined?null:versions.get(scope,rule_id);
      if (rule_id!==undefined&&(!previous||previous.version!==version))
        throw invalid('Die Regel wurde zwischenzeitlich geändert. Öffnet die Regeln erneut.',409);
      const id=previous?.rule_id??db.prepare('SELECT COALESCE(MAX(rule_id),0)+1 AS n FROM post_rule_versions WHERE scope=?').get(scope).n;
      insert.run(scope,id,(previous?.version??0)+1,name,position,Number(active&&!source),document_type,field,
        contains,kind,description,priority,source??previous?.source_decision??null,actor,new Date().toISOString());
      return versions.get(scope,id);
    });
  }
  function apply(rows,doc,result) {
    const matched=new Map();
    const values={title:doc.title,sender:result.data.sender,content:doc.content};
    for (const rule of rows) {
      if (matched.has(rule.kind)||rule.document_type&&rule.document_type!==result.data.type||
          !normalize(values[rule.field]).includes(normalize(rule.contains_text))) continue;
      matched.set(rule.kind,{kind:rule.kind,description:rule.description,priority:rule.priority,due:null,
        rule_id:rule.rule_id,rule_version:rule.version});
    }
    const actions=result.actions.map(task=>matched.has(task.kind)?{...task,...matched.get(task.kind),due:task.due}:task);
    const present=new Set(actions.map(task=>task.kind));
    return {...result,actions:[...actions,...[...matched.values()].filter(task=>!present.has(task.kind))]};
  }
  return {
    active:scope=>latest.all(scope).filter(rule=>rule.active),
    list:scope=>latest.all(scope).map(rule=>({...rule,versions:versions.all(scope,rule.rule_id)})),
    save,apply
  };
}

module.exports={createRules};
