'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {analyzeDocument}=require('../src/garlic');

const table=(sections)=>'12,5 77 A3\n'.repeat(Math.ceil((800+5200*sections)/11)).slice(0,800+5200*sections);
const insert=(content,section,text)=>{const at=section*5200+2000;return content.slice(0,at)+text+content.slice(at+text.length);};
const run=async(content,cache=null)=>{
  const read=[];
  const garlic={async analyze(doc,_prompts,section){
    read.push(section.number);assert.ok(doc.content.length<=6000);
    const clause='Kündigung bis 31.12.2099 möglich.',hit=doc.content.includes(clause);
    return {type:'information',confidence:'high',action_required:hit,summary:'Messwerte',sender:null,recipient:null,invoice_number:null,
      invoice_date:null,payment_recipient:null,payment:null,actions:hit?[{kind:'monitor',description:'Frist beachten',priority:'normal',due:'2099-12-31',evidence:clause}]:[],
      relevance:{important:false,category:'table',reason:'Datentabelle'}};
  }};
  return {read,result:await analyzeDocument(garlic,{id:1,content},{},'2026-12-19',()=>true,cache)};
};

test('Riesige Datentabelle: nur Anfang und Ende, gekennzeichnet und nie automatisch unwichtig',async()=>{
  const {read,result}=await run(table(72));
  assert.deepEqual(read,[1,72]);
  assert.deepEqual(result.data.partial_review,{checked:2,total:72});
  assert.match(result.issues[0],/Nur teilweise geprüft: 2 von 72/);
  assert.equal(result.data.relevance.unimportant,false);
});

test('Abschnitte mit wichtigen Stichwörtern werden auch in der Mitte gelesen',async()=>{
  const {read,result}=await run(insert(table(40),19,' Kündigung bis 31.12.2099 möglich. '));
  assert.deepEqual(read,[1,20,40]);
  assert.equal(result.data.section_deadlines[0].due,'2099-12-31');
});

test('Bis acht Abschnitte und lange Texte voller Stichwörter werden vollständig gelesen',async()=>{
  const short=await run(table(8));
  assert.equal(short.read.length,8);
  assert.equal(short.result.data.partial_review,undefined);
  assert.equal(short.result.data.relevance.unimportant,true);
  const contract=await run('Dieser Vertrag regelt die Zahlung. '.repeat(1800));
  assert.ok(contract.read.length>8);
  assert.equal(contract.result.data.partial_review,undefined);
  assert.match(contract.result.issues[0],/abschnittsweise/);
});

test('Bereits gelesene Abschnitte werden nach einer Unterbrechung übernommen',async()=>{
  const parts=new Map(),cache={get:i=>parts.get(i),put:(i,value)=>parts.set(i,value)};
  await run(table(20),cache);
  assert.deepEqual([...parts.keys()],[0,19]);
  assert.deepEqual((await run(table(20),cache)).read,[]);
});
