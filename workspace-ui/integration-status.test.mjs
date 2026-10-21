import test from 'node:test';
import assert from 'node:assert/strict';
import {integrationStatus} from './integration-status.mjs';
test('missing optional services expose not configured without leaking errors', async () => {
  const result=await integrationStatus({stewardUrl:'http://control',stewardToken:'reader',fetchImpl:async url=>{
    if(url.includes('connectivity')) return {ok:true,json:async()=>({buzz:{configured:false,connected:false},registryCleanup:{configured:false}})};
    if(url.includes('project-intelligence')) return {ok:true,json:async()=>({integrations:{bookstack:false,'aws-cloud':false,'azure-cloud':false,'gcp-cloud':false}})};
    throw Error('private downstream error');
  }});
  for (const key of ['buzz','telegram','discord','bookstack','registryCleanup','awsCloud','azureCloud','gcpCloud','incidentHub']) assert.equal(result[key].configured,false,key);
  assert.doesNotMatch(JSON.stringify(result),/private downstream/);
});
test('integration status fails visibly for downstream errors and never exposes payloads',async()=>{
 const base={stewardUrl:'http://control',stewardToken:'secret',incidentHubUrl:'http://incident-hub',incidentHubToken:'other'};
 const result=await integrationStatus({...base,fetchImpl:async url=>({ok:true,json:async()=>url.includes('connectivity')?{buzz:{connected:false},secret:'hidden'}:url.includes('healthz')?{mode:'dispatch',ok:true,lastPollAt:new Date().toISOString(),lastErrorCode:'buzz_delivery_failed'}:{data:[]}})});
 assert.equal(result.buzz.connected,false);assert.equal(result.telegram.connected,false);assert.equal(result.discord.retired,true);assert.doesNotMatch(JSON.stringify(result),/hidden|secret/);
 const offline=await integrationStatus({...base,fetchImpl:async()=>{throw Error('secret provider error')}});assert.equal(offline.steward.connected,false);assert.equal(offline.incidentHub.connected,false);
});
