// Read-only connectivity checks. Fixed targets; no credentials/provider bodies leave this module.
export async function integrationStatus({stewardUrl, stewardToken, incidentHubUrl, incidentHubToken, fetchImpl=fetch}) {
  async function read(url,token) {
    try { const r=await fetchImpl(url,{headers:token?{authorization:`Bearer ${token}`}:{},signal:AbortSignal.timeout(8000),redirect:'error'});return r.ok?await r.json():null; } catch {return null;}
  }
  const [control,telegram,incidentHub,knowledge,bots]=await Promise.all([
    read(`${stewardUrl}/integrations/steward/v1/connectivity`,stewardToken),
    read('http://telegram-bridge:8795/healthz'),
    incidentHubUrl&&incidentHubToken?read(`${incidentHubUrl.replace(/\/$/,'')}/v1/projects`,incidentHubToken):null,
    read('http://project-intelligence:8793/health'),
    read('http://project-bots:8796/health'),
  ]);
  const fresh=telegram?.lastPollAt && Date.now()-Date.parse(telegram.lastPollAt)<180000;
  return {observedAt:new Date().toISOString(),buzz:{configured:control?.buzz?.configured!==false,connected:control?.buzz?.connected===true},
    steward:{connected:control!==null},incidentHub:{configured:!!(incidentHubUrl&&incidentHubToken),connected:incidentHub!==null},
    telegram:{configured:telegram?.configured===true,connected:telegram?.mode==='dispatch'&&telegram?.ok===true&&!!fresh&&!telegram?.lastErrorCode,mode:telegram?.mode||'unavailable',code:telegram?.lastErrorCode?'bridge_delivery_unhealthy':null},
    github:{role:'Issues, CI results, pull requests and recovery evidence'},discord:{configured:bots?.discord?.configured===true,connected:bots?.discord?.connected===true,retired:true},
    registryCleanup:{configured:control?.registryCleanup?.configured===true},
    bookstack:{configured:knowledge?.integrations?.bookstack===true},
    awsCloud:{configured:knowledge?.integrations?.['aws-cloud']===true},
    azureCloud:{configured:knowledge?.integrations?.['azure-cloud']===true},
    gcpCloud:{configured:knowledge?.integrations?.['gcp-cloud']===true}};
}
