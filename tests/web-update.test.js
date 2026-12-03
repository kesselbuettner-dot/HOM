'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const {mkdtemp,rm,writeFile}=require('node:fs/promises');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {createHash}=require('node:crypto');
const {createWorker}=require('../src/web-update-worker');
const {image,publishedImage,isPublication}=require('../src/web-update-registry');

const target='sha256:'+'1'.repeat(64),next='sha256:'+'2'.repeat(64),old='sha256:'+'3'.repeat(64);
const previous=image+'@'+'sha256:'+'4'.repeat(64);
const id='5'.repeat(64);
const sha=raw=>'sha256:'+createHash('sha256').update(raw).digest('hex');
const restoreError=/vorherige HOM-Version läuft wieder/;

async function fixture(t) {
  const dir=await mkdtemp(join(tmpdir(),'hom-web-update-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const statePath=join(dir,'state.json');
  const current={Id:id,Image:old,State:{Running:true}};
  let active=structuredClone(current);
  const calls=[];
  const docker={
    app:async()=>structuredClone(active),
    imageInfo:async()=>({Os:'linux',Architecture:'amd64'}),
    dataMount:()=>({type:'volume',source:'hom_test_data'}),
    validate:async()=>{calls.push('validate');return previous;},
    pull:async (digest,expected)=>{assert.equal(digest,target);assert.equal(expected,next);calls.push('pull');return next;},
    stop:async container=>{assert.equal(container,id);calls.push('stop');active.State.Running=false;},
    backup:async container=>{assert.equal(container,id);assert.equal(active.State.Running,false);calls.push('backup');return 'daten-test.tar';},
    deploy:async ref=>{calls.push(ref);active={Id:'6'.repeat(64),Image:ref===previous?old:next,State:{Running:true}};},
    start:async()=>{calls.push('start');active.State.Running=true;},
    waitHealthy:async expected=>{assert.equal(active.Image,expected);calls.push('healthy:'+expected);},
  };
  return {statePath,calls,docker,options:{statePath,docker,registry:async()=>({manifest:target,id:next})},setActive:value=>{active=value;}};
}

test('Update lädt das unveränderliche Image vor dem Stopp, sichert Daten und bestätigt die erwartete Kennung',async t=>{
  const {options,calls,docker}=await fixture(t);
  let unblock;
  const pull=docker.pull;
  docker.pull=async(...args)=>{const id=await pull(...args);await new Promise(resolve=>{unblock=resolve;});return id;};
  const worker=await createWorker(options);
  assert.deepEqual(await worker.status(),{configured:true,operation:null,available:true,target});
  await assert.rejects(worker.install(old),{status:409});
  const accepted=await worker.install(target);
  assert.equal(accepted.operation.phase,'downloading');
  assert.equal((await worker.status()).operation.phase,'downloading');
  await assert.rejects(worker.install(target),{status:409});
  assert.deepEqual(calls,['pull']);
  unblock();
  await worker.wait();
  assert.deepEqual(calls,['pull','validate','stop','backup',image+'@'+target,'healthy:'+next]);
  const restarted=await createWorker(options);
  const status=await restarted.status();
  assert.equal(status.available,false);
  assert.equal(status.operation.phase,'done');
  assert.equal(status.operation.backup,'daten-test.tar');
});

test('Downloadfehler, geänderte Compose-Datei oder fehlendes Backup verhindern die Bereitstellung',async t=>{
  for (const phase of ['pull','validate','backup']) {
    const {options,calls,docker}=await fixture(t);
    docker[phase]=async()=>{throw new Error('fixture error');};
    const worker=await createWorker(options);
    await worker.install(target);
    await worker.wait();
    assert.equal((await worker.status()).operation.phase,'error');
    assert.equal(calls.some(call=>call.startsWith(image)),false);
    assert.equal(calls.includes('stop'),phase==='backup');
    assert.equal(calls.includes('start'),phase==='backup');
  }
});

test('Fehler beim Start startet die vorherige Version und behält die Datensicherung',async t=>{
  const {options,docker,calls}=await fixture(t);
  const wait=docker.waitHealthy;
  docker.waitHealthy=async expected=>{
    if (expected===next) throw new Error('fixture startup failure');
    return wait(expected);
  };
  const worker=await createWorker(options);
  await worker.install(target);
  await worker.wait();
  assert.ok(calls.includes(previous));
  const result=(await worker.status()).operation;
  assert.equal(result.phase,'error');
  assert.match(result.error,restoreError);
  assert.equal(result.backup,'daten-test.tar');
});

test('Update-Dienst nimmt die Gesundheitsprüfung nach eigenem Neustart auf',async t=>{
  const {statePath,options,setActive,calls}=await fixture(t);
  await writeFile(statePath,JSON.stringify({phase:'restarting',previous,previousId:old,target,targetId:next,backup:'daten-test.tar'}));
  setActive({Id:id,Image:next,State:{Running:true}});
  const worker=await createWorker(options);
  await worker.wait();
  assert.equal((await worker.status()).operation.phase,'done');
  assert.deepEqual(calls,['healthy:'+next]);
});

test('Registry wählt Linux amd64 aus dem Index und prüft das Manifest gegen seinen Digest',async()=>{
  const manifest=JSON.stringify({schemaVersion:2,config:{digest:next}});
  const manifestDigest=sha(manifest);
  const index=JSON.stringify({manifests:[
    {digest:old,platform:{os:'linux',architecture:'arm64'}},
    {digest:manifestDigest,platform:{os:'linux',architecture:'amd64'}},
    {digest:target,platform:{os:'unknown',architecture:'unknown'}}
  ]});
  let response=manifest;
  const fetch=async url=>{
    assert.equal(new URL(url).hostname,'ghcr.io');
    if (url.includes('/token?')) return Response.json({token:'test'});
    if (url.endsWith('/latest')) return new Response(index);
    assert.ok(url.endsWith('/'+manifestDigest));
    return new Response(response);
  };
  const linux={Os:'linux',Architecture:'amd64'};
  assert.deepEqual(await publishedImage(linux,fetch),{manifest:manifestDigest,id:next,index:sha(index)});
  response+=' ';
  await assert.rejects(publishedImage(linux,fetch),/Prüfsumme/);
  await assert.rejects(publishedImage({...linux,Architecture:'s390x'},fetch),/NAS-Plattform/);
});

test('Image-Abgleich unterstützt klassischen Docker-Speicher und den Containerd-Manifest-Digest',()=>{
  const publication={manifest:target,id:next,index:old};
  assert.equal(isPublication({Image:next},publication),true);
  assert.equal(isPublication({Image:target},publication),true);
  assert.equal(isPublication({Image:old},publication),true);
  assert.equal(isPublication({Image:old,ImageManifestDescriptor:{digest:target}},publication),true);
  assert.equal(isPublication({Image:old,ImageManifestDescriptor:{digest:previous}},publication),false);
});
