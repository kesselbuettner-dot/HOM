'use strict';

const http=require('node:http');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs/promises');
const {join,dirname}=require('node:path');
const {socketPath,digest,error}=require('./web-update');
const {publishedImage,image,isPublication}=require('./web-update-registry');
const {createDocker,root}=require('./web-update-docker');

const busyPhases=['downloading','restarting','restoring'];
const iso=()=>new Date().toISOString();
const message=(err,fallback)=>err.status?err.message:fallback;

async function createWorker({docker=createDocker(),registry=publishedImage,statePath=join(root,'state.json')}={}) {
  const parent=dirname(statePath);
  await fs.mkdir(parent,{recursive:true,mode:0o700});
  let state=null,operation=null,checking=null,cached=null;
  try {state=JSON.parse(await fs.readFile(statePath,'utf8'));}
  catch (err) {if (err.code!=='ENOENT') throw err;}

  async function save(change) {
    const next={...state,...change,updated:iso()};
    const name=statePath+'.tmp';
    const file=await fs.open(name,'w',0o600);
    try {await file.writeFile(JSON.stringify(next));await file.sync();}
    finally {await file.close();}
    await fs.rename(name,statePath);
    state=next;
  }

  function visible() {
    return state?{phase:state.phase,error:state.error??null,backup:state.backup??null,updated:state.updated}:null;
  }

  async function check(fresh=false) {
    if (!fresh&&cached&&Date.now()<cached.expires) return cached.value;
    if (checking) return checking;
    checking=(async()=>{
      const active=await docker.app();
      if (!active?.State.Running) throw error('Der laufende HOM-App-Container wurde nicht gefunden.',503);
      const platform=await docker.imageInfo(active.Image);
      const target=await registry(platform);
      const value={active,target,available:!isPublication(active,target)};
      cached={expires:Date.now()+15000,value};
      return value;
    })().finally(()=>{checking=null;});
    return checking;
  }

  async function status() {
    if (operation||busyPhases.includes(state?.phase)) return {configured:true,operation:visible()};
    try {
      const current=await check();
      return {configured:true,operation:visible(),available:current.available,target:current.available?current.target.manifest:null};
    } catch (err) {
      return {configured:true,operation:visible(),check_error:message(err,'Der Container- und Registry-Stand konnte nicht geprüft werden.')};
    }
  }

  async function restore(reason) {
    await save({phase:'restoring',error:reason});
    try {
      const active=await docker.app();
      if (active?.Image===state.previousId) {
        if (!active.State.Running) await docker.start(active.Id);
      } else {
        if (active&&active.Image!==state.targetId&&active.ImageManifestDescriptor?.digest!==state.target) throw new Error('Das Docker-Projekt wurde anderweitig geändert.');
        await docker.deploy(state.previous,state.volume);
      }
      await docker.waitHealthy(state.previousId,state.volume);
      await save({phase:'error',error:reason+' Die vorherige HOM-Version läuft wieder.'});
    } catch {
      await save({phase:'error',error:reason+' Die vorherige Version konnte nicht gestartet werden. Prüft das Docker-Projekt und die Datensicherung.'});
    }
  }

  async function run(current) {
    try {
      const targetId=await docker.pull(state.target,state.targetId);
      const live=await docker.app();
      if (live?.Id!==current.Id||!live.State.Running) throw error('Der laufende HOM-Container hat sich geändert. Prüft erneut auf Updates.',409);
      const previous=await docker.validate(live,state.target);
      await save({phase:'restarting',previous,previousId:live.Image,targetId,volume:docker.dataMount(live)});
      await docker.stop(live.Id);
      const backup=await docker.backup(live.Id,state.id);
      await save({backup});
      const stopped=await docker.app();
      if (stopped?.Id!==live.Id||stopped.State.Running)
        throw error('Der Container wurde während der Datensicherung anderweitig geändert.',409);
      await docker.deploy(image+'@'+state.target,state.volume);
      await docker.waitHealthy(state.targetId,state.volume,state.target);
      await save({phase:'done',error:null});
    } catch (err) {
      if (state.phase==='restarting')
        await restore(message(err,'HOM konnte nicht aktualisiert werden.'));
      else
        await save({phase:'error',error:message(err,'Das Update konnte nicht vorbereitet werden. Der laufende Container wurde nicht ersetzt.')});
    } finally {cached=null;}
  }

  let accepting=false;
  async function install(target) {
    if (!digest.test(target)) throw error('Ungültige Update-Kennung.',400);
    if (accepting||operation||busyPhases.includes(state?.phase)) throw error('Ein Update läuft bereits.',409);
    accepting=true;
    try {
      const current=await check(true);
      if (!current.available||current.target.manifest!==target)
        throw error('Das angebotene Update hat sich geändert. Prüft den aktuellen Stand erneut.',409);
      await save({id:randomUUID(),phase:'downloading',target,targetId:current.target.id,error:null,
        previous:null,previousId:null,backup:null,volume:null});
      operation=run(current.active).catch(err=>{
        console.error('HOM-Update: Status konnte nicht sicher fortgeschrieben werden.',err.code||'');
      }).finally(()=>{operation=null;});
      return {configured:true,operation:visible()};
    } finally {accepting=false;}
  }

  async function recover() {
    if (state.phase==='downloading') {
      await save({phase:'error',error:'Der Download wurde unterbrochen. Das Update kann erneut gestartet werden.'});
      return;
    }
    if (state.phase==='restarting') {
      try {
        const active=await docker.app();
        if (active&&(active.Image===state.targetId||active.ImageManifestDescriptor?.digest===state.target)) {
          await docker.waitHealthy(state.targetId,state.volume,state.target);
          await save({phase:'done',error:null});
          return;
        }
      } catch {}
    }
    await restore(state.error||'Der Update-Dienst wurde während der Installation neu gestartet.');
  }
  if (busyPhases.includes(state?.phase)) operation=recover().catch(err=>{
    console.error('HOM-Update: Wiederherstellungsstatus konnte nicht gespeichert werden.',err.code||'');
  }).finally(()=>{operation=null;});

  return {status,install,wait:()=>operation};
}

function createServer(worker) {
  return http.createServer({requestTimeout:12000},async (req,res)=>{
    const send=(status,body)=>{
      res.writeHead(status,{'Content-Type':'application/json','Cache-Control':'no-store'});
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method==='GET'&&req.url==='/status') return send(200,await worker.status());
      if (req.method==='POST'&&req.url==='/install') {
        let body='';
        for await (const chunk of req) {
          body+=chunk;
          if (body.length>512) throw error('Update-Anfrage ist zu groß.',400);
        }
        let input;
        try {input=JSON.parse(body);} catch {throw error('Ungültige Update-Anfrage.',400);}
        if (!input||Object.keys(input).length!==1||typeof input.target!=='string') throw error('Ungültige Update-Anfrage.',400);
        return send(202,await worker.install(input.target));
      }
      send(404,{error:'Unbekannter Update-Endpunkt.'});
    } catch (err) {send(err.status||503,{error:message(err,'Der Update-Dienst konnte die Anfrage nicht ausführen.')});}
  });
}

async function start() {
  const worker=await createWorker();
  const server=createServer(worker);
  await fs.mkdir(dirname(socketPath),{recursive:true});
  // Compose runs exactly one updater. A retired socket file survives a container restart.
  await fs.unlink(socketPath).catch(err=>{if(err.code!=='ENOENT')throw err;});
  server.listen(socketPath,()=>fs.chown(socketPath,0,1000).then(()=>fs.chmod(socketPath,0o660)).catch(err=>{console.error(err.code);process.exit(1);}));
}

if (require.main===module) start().catch(err=>{console.error('HOM-Update:',err.message);process.exitCode=1;});
module.exports={createWorker,createServer};
