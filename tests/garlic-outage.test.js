'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {createGarlic}=require('../src/garlic');

const config={HOM_GARLIC_URL:'http://192.168.1.50:8080',HOM_GARLIC_API_KEY:'test'};
const mail={subject:'Test',evidenceOptions:['Ein Testtext'],rules:{}};
const refused=code=>Object.assign(new TypeError('fetch failed'),{cause:{code}});
const reply=()=>Response.json({choices:[{message:{content:'{"kind":"none"}'},finish_reason:'stop'}]});
function setup(){
  let answer=reply;
  const garlic=createGarlic(config,async()=>{const value=answer();if(value instanceof Error)throw value;return value;});
  const ask=async(next,times=1)=>{answer=next;for(let i=0;i<times;i++)await garlic.classifyMail(mail).catch(()=>{});return garlic.outage();};
  return {garlic,ask};
}

test('Ein Ausfall nennt die Ursache und endet mit der nächsten Antwort',async()=>{
  const {garlic,ask}=setup();
  assert.equal(garlic.outage(),null);
  assert.equal(await ask(reply),null);
  assert.equal(await ask(()=>refused('ECONNREFUSED')),null,'ein einzelner Aussetzer ist kein Ausfall');
  const first=await ask(()=>refused('ECONNREFUSED'));
  assert.equal(first.cause,'refused');
  assert.match(first.message,/Programm läuft dort nicht/);
  assert.equal(first.address,'192.168.1.50:8080');
  assert.ok(first.last_success&&first.since>=first.last_success);
  assert.equal((await ask(()=>refused('ECONNREFUSED'))).since,first.since,'der Beginn bleibt gleich');
  assert.equal(await ask(reply),null);
});

test('Verbindungsfehler und Serverantworten werden richtig eingeordnet',async()=>{
  for(const [next,cause] of [
    [()=>refused('EHOSTUNREACH'),'offline'],[()=>refused('UND_ERR_CONNECT_TIMEOUT'),'offline'],[()=>refused('ENOTFOUND'),'dns'],
    [()=>refused('UND_ERR_SOCKET'),'aborted'],[()=>new TypeError('fetch failed'),'unknown'],
    [()=>Object.assign(new TypeError('fetch failed'),{cause:Object.assign(new Error('x'),{errors:[{code:'ECONNREFUSED'}]})}),'refused'],
    [()=>new Response('',{status:401}),'key'],[()=>new Response('',{status:503}),'server']
  ]) assert.equal((await setup().ask(next,2))?.cause,cause,cause);
});

test('Zeitlimits gelten erst ab drei in Folge als Ausfall, unlesbare Antworten nie',async()=>{
  const timeout=()=>Object.assign(new Error('Zeit'),{name:'TimeoutError'});
  const {ask}=setup();
  assert.equal(await ask(timeout,2),null);
  assert.equal((await ask(timeout))?.cause,'timeout');
  assert.equal(await ask(()=>new Response('kein JSON'),3),null);
});
