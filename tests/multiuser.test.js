'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const bcrypt=require('bcryptjs');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'hom-users-'));
process.env.HAUSKOSTEN_DATA=dir;
process.env.HOM_PASSWORD_HASH=bcrypt.hashSync('UrspruenglichesPasswort!123',4);
process.env.HOST='127.0.0.1';

test('Admin kann Accounts verwalten, Titel ändern; Mitglieder dürfen alle Hausdaten bearbeiten',async t=>{
  const tags=[{id:31,name:'Familie1'},{id:32,name:'Familie12'},{id:33,name:'Familie2'}];
  const documents=[{id:11,tags:[99,81,31]},{id:12,tags:[99,81,32]},{id:13,tags:[99,81,33]},
    {id:14,tags:[99,31]},{id:15,tags:[99,81,31]}];
  const upstream=require('node:http').createServer((req,res)=>{
    const url=new URL(req.url,'http://localhost');
    if(url.pathname==='/api/documents/100/'){res.writeHead(403);return res.end();}
    res.setHeader('Content-Type','application/json');
    if(url.pathname==='/api/tags/')return res.end(JSON.stringify({results:tags,next:null}));
    if(url.pathname==='/api/documents/')return res.end(JSON.stringify(
      url.searchParams.get('page')==='1'?{results:documents.slice(1),next:'?page=2'}:{results:documents.slice(0,1),next:null}
    ));
    res.writeHead(404);res.end();
  });
  await new Promise(resolve=>upstream.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>upstream.close(resolve)));
  Object.assign(process.env,{HOM_PAPERLESS_URL:'http://127.0.0.1:'+upstream.address().port,HOM_PAPERLESS_TOKEN:'test',
    HOM_PAPERLESS_RELEASE_TAG_ID:'99',HOM_POST_TAG_ID:'81',HOM_PAPERLESS_CATEGORY_TAG_IDS:'3',HOM_POST_ENABLED:'1',HOM_POST_SCOPE:'tagged'});
  const {server}=require('../server');
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{
    await new Promise(resolve=>server.close(resolve));
    require('../src/db').db.close();
    fs.rmSync(dir,{recursive:true,force:true});
  });
  const base='http://127.0.0.1:'+server.address().port;
  const origin='http://127.0.0.1:4317';
  const request=async(url,method='GET',data,cookie)=>{
    const resp=await fetch(base+url,{method,redirect:'manual',headers:{
      ...(data?{'Content-Type':'application/json'}:{}),
      ...(method!=='GET'?{origin}:{}),...(cookie?{cookie}:{})
    },body:data?JSON.stringify(data):undefined});
    const value=resp.headers.get('Content-Type')?.includes('application/json')?await resp.json():await resp.text();
    return {resp,value};
  };
  const login=async(username,password)=>{
    const resp=await fetch(base+'/login',{method:'POST',redirect:'manual',
      headers:{'Content-Type':'application/x-www-form-urlencoded',origin},
      body:new URLSearchParams({username,password}).toString()});
    assert.equal(resp.status,303);
    assert.equal(resp.headers.get('location'),'/');
    return resp.headers.get('set-cookie').split(';')[0];
  };
  const admin=await login('hom','UrspruenglichesPasswort!123');
  let r=await request('/api/auth/me','GET',undefined,admin);
  assert.equal(r.value.user.role,'admin');
  assert.equal(r.value.user.username,'hom');
  assert.equal(r.value.house_title,'Villa Kunterbunt');
  assert.equal(r.value.auth_enabled,true);

  r=await request('/api/users','GET',undefined,admin);
  assert.equal(r.value.users.length,1);
  assert.equal(r.value.users[0].password_hash,undefined);
  const adminId=r.value.users[0].id;
  r=await request('/api/users','POST',{username:'familie1',display_name:'Familie Eins',password:'EigenesFamilienPasswort!234',role:'user'},admin);
  assert.equal(r.resp.status,201);
  const memberId=r.value.user.id;
  r=await request('/api/users','POST',{username:'zehnzeichen',display_name:'Zehn',password:'abc1234DEF',role:'user'},admin);
  assert.equal(r.resp.status,201);
  r=await request('/api/users','POST',{username:'neunzeichen',display_name:'Neun',password:'abc1234DE',role:'user'},admin);
  assert.equal(r.resp.status,400);
  r=await request('/api/users','POST',{username:'pausiert',display_name:'Noch gesperrt',password:'NochNichtAktiv!123456',role:'user',active:false},admin);
  assert.equal(r.resp.status,201);
  assert.equal(r.value.user.active,0);
  const family=await login('FAMILIE1','EigenesFamilienPasswort!234');
  r=await request('/api/auth/me','GET',undefined,family);
  assert.equal(r.value.user.role,'user');
  await t.test('Browser-Update ist nur für Administratoren sichtbar und freigeschaltet',async()=>{
    assert.equal((await request('/api/web-update')).resp.status,401);
    assert.deepEqual((await request('/api/web-update','GET',undefined,admin)).value,{configured:false});
    assert.equal((await request('/api/web-update','GET',undefined,family)).resp.status,403);
    const target='sha256:'+'1'.repeat(64);
    assert.equal((await request('/api/web-update','POST',{target},family)).resp.status,403);
    process.env.HOM_WEB_UPDATE='1';
    try {
      assert.equal((await request('/api/web-update','POST',{target,command:'test'},admin)).resp.status,400);
      assert.equal((await fetch(base+'/api/web-update',{method:'POST',headers:{cookie:admin,'Content-Type':'application/json'},
        body:JSON.stringify({target})})).status,403);
    } finally {delete process.env.HOM_WEB_UPDATE;}
  });
  await t.test('Aufgabenfreigabe folgt nur dem aktuellen Namenstag der angemeldeten Person',async()=>{
    assert.equal((await request('/api/my-tasks','GET',undefined,family)).resp.status,403);
    assert.equal((await request('/api/paperless/test-private','POST',{document_id:100},admin)).value.denied,true);
    const scope=require('../src/paperless').createClient().workflowScope();
    const {db}=require('../src/db');
    for(const doc of documents){
      db.prepare("INSERT INTO post_documents(scope,id,title,modified,visible) VALUES(?,?,'Brief','1',?)").run(scope,doc.id,doc.id===15?0:1);
      db.prepare("INSERT INTO post_tasks(scope,document_id,kind,title,description,priority) VALUES(?,?,'pay',?,'Prüfen','normal')").run(scope,doc.id,'Aufgabe '+doc.id);
    }
    const mine=await request('/api/my-tasks?username=Familie2','GET',undefined,family);
    assert.equal(mine.resp.status,200);
    assert.deepEqual(mine.value.tasks,[{title:'Aufgabe 11',description:'Prüfen',priority:'normal',status:'open',due:null}]);
    for(const route of ['/api/post','/api/post/documents/13','/api/post/documents/13/preview']){
      assert.equal((await request(route,'GET',undefined,family)).resp.status,403);
    }
    documents[0].tags=[99,81];
    assert.deepEqual((await request('/api/my-tasks','GET',undefined,family)).value.tasks,[]);
    tags.shift();
    documents[0].tags.push(31);
    assert.deepEqual((await request('/api/my-tasks','GET',undefined,family)).value.tasks,[]);
  });
  r=await request('/api/users','GET',undefined,family);
  assert.equal(r.resp.status,403);
  r=await request('/api/users','POST',{username:'stolper',password:'EinSehrLangesPasswort',display_name:'X',role:'admin'},family);
  assert.equal(r.resp.status,403);
  r=await request('/api/settings','PATCH',{house_title:'Unberechtigt'},family);
  assert.equal(r.resp.status,403);

  r=await request('/api/households','POST',{name:'Familienwohnung',area_m2:62,occupants:2,active:'1'},family);
  assert.equal(r.resp.status,201);
  r=await request('/api/households','GET',undefined,admin);
  assert.equal(r.value.length,1);

  r=await request('/api/settings','PATCH',{house_title:'Villa Kunterbunt & Freunde'},admin);
  assert.equal(r.resp.status,200);
  r=await request('/api/settings','GET',undefined,family);
  assert.equal(r.value.house_title,'Villa Kunterbunt & Freunde');
  r=await request('/login');
  assert.match(r.value,/Villa Kunterbunt &amp; Freunde/);
  r=await request('/api/auth/me','GET',undefined,admin);
  assert.equal(r.value.house_title,'Villa Kunterbunt & Freunde');

  r=await request('/api/users/'+adminId,'PATCH',{display_name:'Admin',role:'user',active:true},admin);
  assert.equal(r.resp.status,400);
  r=await request('/api/users/'+memberId,'PATCH',{display_name:'Familie Eins',role:'user',active:false},admin);
  assert.equal(r.resp.status,200);
  r=await request('/api/state','GET',undefined,family);
  assert.equal(r.resp.status,401);

  r=await request('/api/users/'+memberId,'PATCH',{display_name:'Familie Eins',role:'user',active:true,password:'WiederAktiviertPasswort!345'},admin);
  assert.equal(r.resp.status,200);
  const family2=await login('familie1','WiederAktiviertPasswort!345');
  r=await request('/api/auth/password','POST',{current_password:'WiederAktiviertPasswort!345',new_password:'NeueStarkePassphrase!456'},family2);
  assert.equal(r.resp.status,200);
  assert.equal(r.value.ok,true);
  const newFamily=await login('familie1','NeueStarkePassphrase!456');
  r=await request('/api/state','GET',undefined,newFamily);
  assert.equal(r.resp.status,200);
});
