'use strict';

const http=require('node:http');

const digest=/^sha256:[a-f0-9]{64}$/;
const socketPath='/run/hom-update/control.sock';
const error=(message,status)=>Object.assign(new Error(message),{status});

function updateClient(method,target) {
  return new Promise((resolve,reject)=>{
    const req=http.request({socketPath,path:method==='GET'?'/status':'/install',method,signal:AbortSignal.timeout(20000),
      headers:{'Content-Type':'application/json'}},res=>{
      res.setEncoding('utf8');
      let body='';
      res.on('data',chunk=>{
        body+=chunk;
        if (body.length>8192) res.destroy(error('Ungültige Antwort vom Update-Dienst.',502));
      });
      res.on('error',reject);
      res.on('end',()=>{
        try {
          const value=JSON.parse(body);
          if (res.statusCode>=400) reject(error(value.error,res.statusCode));
          else resolve(value);
        } catch {reject(error('Ungültige Antwort vom Update-Dienst.',502));}
      });
    });
    req.on('error',reject);
    req.end(method==='POST'?JSON.stringify({target}):undefined);
  }).catch(err=>{
    if (err.status) throw err;
    throw error('Der Update-Dienst auf dem NAS ist nicht erreichbar.',503);
  });
}

module.exports={updateClient,socketPath,digest,error};
