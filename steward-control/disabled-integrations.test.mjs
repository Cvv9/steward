import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { TaskStore } from './store.mjs';
import { createControlServer } from './server.mjs';

test('real task manager starts healthy without Buzz or complete cleanup identities', async t => {
  const keys=['BUZZ_RELAY_URL','BUZZ_STEWARD_BOT_PRIVATE_KEY','BUZZ_STEWARD_CHANNEL_ID','BUZZ_STEWARD_ALLOWED_PUBKEYS','BUZZ_STEWARD_WORKFLOW_TOKEN','AZURE_SUBSCRIPTION_ID','AZURE_TENANT_ID','GCP_WIF_PROVIDER','GCP_CLEANUP_SERVICE_ACCOUNT_EMAIL','GCP_WIF_AZURE_TOKEN_RESOURCE','STEWARD_REGISTRY_CLEANUP_ALLOWED_IDS'];
  const saved=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
  for(const key of keys) delete process.env[key];
  // Deliberately partial cleanup config and empty allowlist must stay disabled.
  process.env.AZURE_SUBSCRIPTION_ID='partial-subscription';
  process.env.GCP_WIF_PROVIDER='partial-provider';
  process.env.STEWARD_REGISTRY_CLEANUP_ALLOWED_IDS='[]';
  const root=await mkdtemp(path.join(os.tmpdir(),'steward-disabled-'));
  t.after(async()=>{
    for(const key of keys) {if(saved[key]===undefined)delete process.env[key];else process.env[key]=saved[key];}
    await rm(root,{recursive:true,force:true});
  });
  const app=await createControlServer({store:new TaskStore(path.join(root,'tasks.json')),hermes:{},projectIntelligence:{},
    repositoryPreflight:{pruneWorktrees:async()=>({removed:[],skipped:[]})},workActionService:{}});
  t.after(async()=>{
    clearInterval(app.manager.buzzRetryTimer);clearInterval(app.manager.worktreeSweepTimer);
    await new Promise(resolve=>app.server.close(resolve));
  });
  assert.equal(app.manager.buzz.configured,false);
  assert.equal(app.registryCleanupManager.configured,false);
  await assert.rejects(app.registryCleanupManager.createPlan({}),error=>error.statusCode===503);
  await new Promise(resolve=>app.server.listen(0,'127.0.0.1',resolve));
  const response=await fetch(`http://127.0.0.1:${app.server.address().port}/health`);
  assert.equal(response.status,200);assert.equal((await response.json()).status,'ok');
});
