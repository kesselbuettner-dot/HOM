'use strict';
const fs=require('node:fs');
const {X509Certificate}=require('node:crypto');
const escape=value=>String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function createSetup({root,config=process.env}){
 const paths=new Set(['/setup','/setup/','/setup.css','/setup.js','/setup/hom-root.crt']);
 function certificate(){
  const file=config.HOM_ROOT_CA_FILE;
  if(!file||fs.statSync(file).size>65536)throw new Error('CA unavailable');
  const ca=new X509Certificate(fs.readFileSync(file));
  const expected=String(config.HOM_ROOT_CA_SHA256||'').replace(/:/g,'').toUpperCase();
  if(!ca.ca||!ca.verify(ca.publicKey)||Date.parse(ca.validTo)<=Date.now()||Date.parse(ca.validFrom)>Date.now()||
    expected&&ca.fingerprint256.replace(/:/g,'')!==expected)throw new Error('CA invalid');
  return ca;
 }
 function respond(res,status,body,type,extra={}){
  res.writeHead(status,{'Content-Type':type,'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',
   'Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'self'; script-src 'self'; style-src 'self'; frame-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'",...extra});res.end(body);
 }
 return function serve(req,res,url){
  if(!paths.has(url.pathname))return false;
  if(req.method!=='GET'){respond(res,405,'Methode nicht erlaubt.','text/plain; charset=utf-8',{'Allow':'GET'});return true;}
  try{
   if(['/setup.css','/setup.js'].includes(url.pathname)){
    respond(res,200,fs.readFileSync(root+url.pathname),url.pathname.endsWith('.css')?'text/css; charset=utf-8':'text/javascript; charset=utf-8');return true;
   }
   const ca=certificate();
   if(url.pathname==='/setup/hom-root.crt'){
    if(url.searchParams.get('consent')!=='1'){respond(res,400,'Bitte den Download auf der Einrichtungsseite bestätigen.','text/plain; charset=utf-8');return true;}
    respond(res,200,ca.raw,'application/x-x509-ca-cert',{'Content-Disposition':'attachment; filename="HOM-Stammzertifikat.crt"'});return true;
   }
   const page=fs.readFileSync(root+'/setup.html','utf8').replaceAll('{{FINGERPRINT}}',escape(ca.fingerprint256)).replaceAll('{{SUBJECT}}',escape(ca.subject));
   respond(res,200,page,'text/html; charset=utf-8');
  }catch{respond(res,503,'Die HOM-Zertifikatseinrichtung ist noch nicht verfügbar. Bitte den Administrator informieren.','text/plain; charset=utf-8');}
  return true;
 };
}
module.exports={createSetup};
