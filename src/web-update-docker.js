'use strict';

const {execFile,spawn}=require('node:child_process');
const {get}=require('node:http');
const {promisify}=require('node:util');
const {open,rename,unlink}=require('node:fs/promises');
const {resolve,join}=require('node:path');
const {setTimeout:pause}=require('node:timers/promises');
const {image}=require('./web-update-registry');
const {digest,error}=require('./web-update');

const execute=promisify(execFile);
const containerId=/^[a-f0-9]{64}$/;
const hash=/^[a-f0-9]{64}$/;
const root='/var/lib/hom-update';
const dataPath='/app/data';
const belongs=reference=>typeof reference==='string'&&(reference===image+':latest'||
  reference.startsWith(image+'@')&&digest.test(reference.slice(image.length+1))||
  reference.startsWith(image+':sha-')&&/^[a-f0-9]{40}$/.test(reference.slice(image.length+5)));

async function docker(args,timeout=20000,overrides={}) {
  return (await execute('docker',args,{timeout,killSignal:'SIGKILL',maxBuffer:2*1024*1024,
    env:{...process.env,...overrides}})).stdout.trim();
}

function probeApp() {
  return new Promise((resolve,reject)=>{
    get('http://app:4317/healthz',{headers:{Host:'localhost:4317'},signal:AbortSignal.timeout(3000)},res=>{
      res.setEncoding('utf8');
      let body='';
      res.on('data',chunk=>{
        body+=chunk;
        if (body.length>128) res.destroy(new Error('Unexpected health response'));
      });
      res.on('error',reject);
      res.on('end',()=>resolve(res.statusCode===200&&body==='ok'));
    }).on('error',reject);
  });
}

function createDocker(env=process.env,run=docker,probe=probeApp) {
  const project=env.HOM_UPDATE_PROJECT||'hom';
  const directory=env.HOM_UPDATE_PROJECT_DIR;
  const files=(env.HOM_UPDATE_COMPOSE_FILES||'compose.yaml').split(',').map(path=>path.trim());
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(project)||!directory?.startsWith('/')||
      files.some(file=>!file||file.startsWith('/')||!resolve(directory,file).startsWith(directory.replace(/\/$/,'')+'/')))
    throw new Error('Das Compose-Projekt für den Update-Dienst ist ungültig.');
  const compose=['compose','--project-name',project,'--project-directory',directory,'--env-file',join(directory,'.env'),
    ...files.flatMap(file=>['-f',resolve(directory,file)])];
  const pin=reference=>{
    if (!belongs(reference)) throw new Error('Invalid HOM image');
    return {HOM_APP_IMAGE:reference,HOM_APP_PULL_POLICY:'never'};
  };
  const rendered=async over=>JSON.parse(await run([...compose,'config','--format','json'],20000,over));
  async function pinnedConfig(reference) {
    const over=pin(reference);
    const config=await rendered(over);
    if (config.services?.app?.image!==reference||config.services.app.pull_policy!=='never')
      throw error('Die Compose-YAML enthält nicht die Image-Einstellungen für den Update-Dienst.',409);
    return {config,over};
  }
  async function app() {
    const ids=(await run(['ps','-aq','--no-trunc','--filter','label=com.docker.compose.project='+project,
      '--filter','label=com.docker.compose.service=app','--filter','label=com.docker.compose.oneoff=False'])).split(/\s+/).filter(Boolean);
    if (!ids.length) return null;
    if (ids.length!==1||!containerId.test(ids[0])) throw error('Im Compose-Projekt ist der HOM-App-Container nicht eindeutig.',409);
    const [current]=JSON.parse(await run(['container','inspect',ids[0]]));
    const mounts=current.Mounts.filter(mount=>mount.Destination===dataPath&&mount.RW);
    if (!belongs(current.Config.Image)||!digest.test(current.Image)||mounts.length!==1||
        !['bind','volume'].includes(mounts[0].Type)||!current.Config.Healthcheck?.Test?.length)
      throw error('Der laufende HOM-Container hat keine unterstützte Image-, Daten- oder Healthcheck-Konfiguration.',409);
    return current;
  }
  const imageInfo=async reference=>JSON.parse(await run(['image','inspect',reference]))[0];
  function dataMount(container) {
    const {Type,Name,Source}=container.Mounts.find(mount=>mount.Destination===dataPath);
    return {type:Type,source:Type==='volume'?Name:Source};
  }
  function verifyVolume(config,volume) {
    const planned=config.services?.app?.volumes?.find(mount=>mount.target===dataPath);
    if (!planned||planned.read_only||planned.type!==volume.type||
        (planned.type==='volume'?config.volumes?.[planned.source]?.name:planned.source)!==volume.source)
      throw error('Die YAML verweist auf ein anderes HOM-Datenvolume.',409);
  }
  async function validate(current,target) {
    async function configHash(over={}) {
      const result=await run([...compose,'config','--hash','app'],20000,over);
      const match=/^app\s+([a-f0-9]{64})$/.exec(result);
      if (!match) throw error('Die Compose-Konfiguration für „app“ konnte nicht eindeutig geprüft werden.',409);
      return match[1];
    }
    const liveHash=current.Config.Labels['com.docker.compose.config-hash'];
    if (!hash.test(liveHash)||liveHash!==await configHash()&&
        liveHash!==await configHash(pin(current.Config.Image)))
      throw error('Die bereitgestellte YAML und .env stimmen nicht mit der laufenden HOM-App überein.',409);
    const {config}=await pinnedConfig(image+'@'+target);
    verifyVolume(config,dataMount(current));
    const oldImage=await imageInfo(current.Image);
    const previous=oldImage.RepoDigests?.find(ref=>belongs(ref)&&ref.includes('@'));
    if (!previous|| (await imageInfo(previous)).Id!==current.Image)
      throw error('Für das laufende Image ist keine lokal verfügbare Wiederherstellungskennung vorhanden.',409);
    return previous;
  }
  async function pull(target,expected) {
    await run(['pull',image+'@'+target],600000);
    const pulled=await imageInfo(image+'@'+target);
    if (pulled.Id!==expected&&pulled.Id!==target) throw error('Das geladene Image hat eine unerwartete Kennung.',502);
    return pulled.Id;
  }
  async function deploy(reference,volume) {
    const {config,over}=await pinnedConfig(reference);
    verifyVolume(config,volume);
    await run([...compose,'up','-d','--no-deps','--force-recreate','--no-build','--pull','never','app'],120000,over);
  }
  async function waitHealthy(expected,volume,manifest) {
    const deadline=Date.now()+150000;
    do {
      try {
        const active=await app();
        if (active&&(active.Image===expected||manifest&&active.ImageManifestDescriptor?.digest===manifest)&&active.State.Running&&active.State.Health?.Status==='healthy') {
          const attached=dataMount(active);
          if (attached.type!==volume.type||attached.source!==volume.source) throw new Error('Datenvolume wurde geändert.');
          // The updater is on the app's Compose network. Check its service name as well as Docker's health.
          if (await probe()) return;
        }
      } catch {}
      await pause(2000);
    } while (Date.now()<deadline);
    throw error('HOM wurde mit dem erwarteten Image nicht betriebsbereit.',502);
  }
  async function backup(id,operation) {
    if (!containerId.test(id)) throw new Error('Invalid container');
    const filename='daten-'+operation+'.tar';
    const target=join(root,filename);
    const partial=target+'.part';
    const file=await open(partial,'wx',0o600);
    try {
      await new Promise((resolve,reject)=>{
        const child=spawn('docker',['cp',id+':'+dataPath+'/.','-'],{stdio:['ignore',file.fd,'ignore'],
          signal:AbortSignal.timeout(600000),killSignal:'SIGKILL'});
        child.on('error',reject);
        child.on('close',code=>code===0?resolve():reject(new Error('Docker backup failed')));
      });
      if ((await file.stat()).size<1024) throw new Error('Empty backup');
      await file.sync();
      await rename(partial,target);
      return filename;
    } catch {
      await unlink(partial).catch(()=>{});
      throw error('Das HOM-Datenvolume konnte nicht vollständig gesichert werden.',502);
    } finally {await file.close();}
  }
  return {app,imageInfo,validate,pull,deploy,waitHealthy,backup,dataMount,stop:id=>run(['stop','--time','30',id],45000),
    start:id=>run(['start',id])};
}

module.exports={createDocker,root,image,belongs};
