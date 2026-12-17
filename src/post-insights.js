'use strict';
function timing(db,s){
  const counts=db.prepare("SELECT count(*) FILTER(WHERE review IN ('queued','running')) AS waiting,"+
    "count(*) FILTER(WHERE review='failed' AND retry_at<=? AND issue IN ('Garlic ist zurzeit nicht erreichbar.','Garlic hat das Zeitlimit überschritten.')) AS retry,"+
    "count(*) FILTER(WHERE review='passed' AND json_extract(analysis,'$.local')=1) AS local "+
    "FROM post_documents WHERE scope=? AND visible=1").get(Date.now(),s);
  const stats=db.prepare("SELECT count(*) AS samples,avg(elapsed) AS average FROM ("+
    "SELECT 86400*(julianday(e.at)-julianday((SELECT x.at FROM post_events x WHERE x.scope=e.scope AND x.document_id=e.document_id AND x.id<e.id AND x.event='started' ORDER BY x.id DESC LIMIT 1))) AS elapsed "+
    "FROM post_events e WHERE e.scope=? AND e.actor='HOME' AND e.event IN ('passed','manual') ORDER BY e.id DESC LIMIT 50) WHERE elapsed>=0").get(s);
  return {...counts,...stats,eta:stats.samples?Math.ceil((counts.waiting+counts.retry)*stats.average):null};
}
function overview(db,s,day,paymentFilter,learning,rules){
  const payments=db.prepare("SELECT count(*) AS n,coalesce(sum(CASE WHEN json_extract(payment,'$.currency')='EUR' THEN json_extract(payment,'$.amount_cents') ELSE 0 END),0) AS euros,"+
    "count(*) FILTER(WHERE json_extract(payment,'$.currency')<>'EUR') AS other,min(json_extract(payment,'$.due')) AS due "+
    'FROM post_documents d WHERE d.scope=? AND visible=1 AND '+paymentFilter).get(s);
  const tasks=db.prepare("SELECT t.title,t.due,d.id,count(*) OVER() AS total FROM post_tasks t JOIN post_documents d ON t.document_id=d.id AND t.scope=d.scope "+
    "WHERE d.scope=? AND d.visible=1 AND t.status<>'done' AND t.due<=? ORDER BY t.due,t.id LIMIT 4").all(s,day);
  const pending=db.prepare("SELECT d.id,d.title,count(*) OVER() AS total FROM post_documents d JOIN post_document_routing r ON r.scope=d.scope AND r.document_id=d.id "+
    "WHERE d.visible=1 AND d.scope=? AND review='passed' AND review_pending=0 AND json_extract(analysis,'$.type')='invoice' AND NOT EXISTS "+
    "(SELECT 1 FROM invoices i WHERE i.paperless_document_id=d.id) ORDER BY d.updated DESC,d.id DESC LIMIT 8").all(s);
  const patterns=learning.items;
  return {timing:timing(db,s),day,payments,tasks,pending,rules,learning:{enabled:learning.enabled,
    samples:patterns.filter(p=>p.category==='assignment').reduce((n,p)=>n+p.count,0),
    conflicts:patterns.filter(p=>p.conflict).length,active:patterns.filter(p=>p.category==='assignment'&&p.ready&&!p.advisory).length}};
}
module.exports={timing,overview};
