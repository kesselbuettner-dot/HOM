'use strict';
const {test,after}=require('node:test'),assert=require('node:assert/strict');
const http=require('node:http'),path=require('node:path');
const {X509Certificate}=require('node:crypto');
const {createSetup}=require('../src/setup');
const fs=require('node:fs'),{tmpdir}=require('node:os'),{execFileSync}=require('node:child_process');
const temp=fs.mkdtempSync(path.join(tmpdir(),'hom-ca-test-'));
const file=path.join(temp,'root.crt');
const openssl=process.platform==='win32'&&fs.existsSync('C:/Program Files/Git/usr/bin/openssl.exe')?'C:/Program Files/Git/usr/bin/openssl.exe':'openssl';
execFileSync(openssl,['req','-x509','-newkey','rsa:2048','-nodes','-keyout',path.join(temp,'test.key'),'-out',file,'-subj','/CN=HOM Test Root','-days','1','-addext','basicConstraints=critical,CA:TRUE'],{stdio:'ignore'});
after(()=>{if(!path.resolve(temp).startsWith(path.join(tmpdir(),'hom-ca-test-')))throw new Error('Unexpected test directory');fs.rmSync(temp,{recursive:true,force:true});});
test('Einrichtung liefert nur geprüfte öffentliche CA und verlangt eine Download-Freigabe',async t=>{
 const ca=new X509Certificate(require('node:fs').readFileSync(file));
 const serve=createSetup({root:path.join(__dirname,'../public'),config:{HOM_ROOT_CA_FILE:file,HOM_ROOT_CA_SHA256:ca.fingerprint256}});
 const server=http.createServer((req,res)=>{if(!serve(req,res,new URL(req.url,'http://localhost'))){res.writeHead(404);res.end();}});
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(()=>new Promise(resolve=>server.close(resolve)));
 const base='http://127.0.0.1:'+server.address().port;
 assert.equal((await fetch(base+'/setup/hom-root.crt')).status,400);
 const page=await fetch(base+'/setup');assert.equal(page.status,200);
 const html=await page.text();assert.ok(html.includes(ca.fingerprint256));assert.match(html,/CA-Zertifikat/);assert.match(html,/name="consent" value="1" required/);
 assert.equal((await fetch(base+'/setup/hom-root.crt')).status,400);
 const download=await fetch(base+'/setup/hom-root.crt?consent=1');assert.equal(download.status,200);assert.match(download.headers.get('content-disposition'),/attachment/);
 const exported=new X509Certificate(Buffer.from(await download.arrayBuffer()));assert.equal(exported.fingerprint256,ca.fingerprint256);
 assert.equal((await fetch(base+'/setup/hom-root.crt?consent=1',{method:'POST'})).status,405);
 assert.equal((await fetch(base+'/setup/../server.js')).status,404);
 for(const asset of ['/setup.css','/setup.js'])assert.equal((await fetch(base+asset)).status,200);
});
test('Fehlendes oder falsches Stammzertifikat wird nicht zum Download angeboten',()=>{
 for(const config of [{},{HOM_ROOT_CA_FILE:file,HOM_ROOT_CA_SHA256:'00'}]){
  const serve=createSetup({root:path.join(__dirname,'../public'),config});let status;
  const res={writeHead(code){status=code;},end(){}};
  assert.equal(serve({method:'GET'},res,new URL('http://localhost/setup/hom-root.crt?consent=1')),true);assert.equal(status,503);
 }
});
