'use strict';

const {createHash}=require('node:crypto');
const {digest,error}=require('./web-update');

const repository='kesselbuettner-dot/hom';
const image='ghcr.io/'+repository;
const accept=[
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.docker.distribution.manifest.v2+json'
].join(', ');
const sha=bytes=>'sha256:'+createHash('sha256').update(bytes).digest('hex');

async function publishedImage(platform,send=fetch) {
  async function get(url,headers,redirect='error') {
    const response=await send(url,{headers,redirect,signal:AbortSignal.timeout(5000)});
    if (!response.ok) {
      await response.body?.cancel();
      throw error('Die Image-Registry antwortet mit HTTP '+response.status+'.',502);
    }
    const reader=response.body.getReader();
    const chunks=[];
    let size=0;
    try {
      for (;;) {
        const {value,done}=await reader.read();
        if (done) return Buffer.concat(chunks);
        size+=value.length;
        if (size>1024*1024) {
          await reader.cancel();
          throw error('Die Registry-Antwort ist zu groß.',502);
        }
        chunks.push(Buffer.from(value));
      }
    } finally {reader.releaseLock();}
  }
  try {
    const scope=new URLSearchParams({service:'ghcr.io',scope:'repository:'+repository+':pull'});
    const {token}=JSON.parse(await get('https://ghcr.io/token?'+scope));
    if (typeof token!=='string'||!token) throw error('Die Registry hat keine Lesefreigabe geliefert.',502);
    const headers={Accept:accept,Authorization:'Bearer '+token};
    const manifest=async reference=>{
      const bytes=await get('https://ghcr.io/v2/'+repository+'/manifests/'+reference,headers);
      const id=sha(bytes);
      if (reference!=='latest'&&reference!==id) throw error('Die Image-Prüfsumme stimmt nicht überein.',502);
      return {id,data:JSON.parse(bytes)};
    };
    let {id,data}=await manifest('latest');
    const indexed=Array.isArray(data.manifests);
    const index=indexed?id:null;
    if (indexed) {
      const matches=data.manifests.filter(item=>item.platform?.os===platform.Os&&
        item.platform?.architecture===platform.Architecture&&
        (!platform.Variant||!item.platform.variant||item.platform.variant===platform.Variant));
      if (matches.length!==1||!digest.test(matches[0].digest))
        throw error('Für diese NAS-Plattform gibt es kein eindeutiges HOM-Image.',502);
      ({id,data}=await manifest(matches[0].digest));
    }
    if (data.schemaVersion!==2||!digest.test(data.config?.digest)) throw error('Das veröffentlichte Image ist ungültig.',502);
    if (!indexed) {
      // GHCR serves blob data through its HTTPS storage endpoint.
      const bytes=await get('https://ghcr.io/v2/'+repository+'/blobs/'+data.config.digest,
        {Authorization:headers.Authorization},'follow');
      const config=JSON.parse(bytes);
      if (sha(bytes)!==data.config.digest||config.os!==platform.Os||config.architecture!==platform.Architecture||
          platform.Variant&&config.variant&&platform.Variant!==config.variant)
        throw error('Das veröffentlichte Image passt nicht zur NAS-Plattform.',502);
    }
    return {manifest:id,id:data.config.digest,index};
  } catch (err) {
    if (err.status) throw err;
    throw error('Die veröffentlichte HOM-Version konnte nicht geprüft werden.',502);
  }
}

function isPublication(active,target) {
  const descriptor=active.ImageManifestDescriptor?.digest;
  return descriptor?descriptor===target.manifest:[target.id,target.manifest,target.index].includes(active.Image);
}

module.exports={image,publishedImage,isPublication};
