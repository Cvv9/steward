import assert from 'node:assert/strict';
import test from 'node:test';
import * as identities from './catalog.mjs';
import {IntelligenceService} from './service.mjs';
import {INDEX_VERSION} from './parser.mjs';
import {handleMcp} from './mcp.mjs';
import {createIntelligenceServer} from './server.mjs';

const catalog=[{repo:'new/site',repoAliases:['old/site'],repositoryId:123,projectId:'P',projectName:'Project',projectIds:['P']}];
const credential={name:'alias-reader',token:'alias-read-token',scopes:['read'],repositories:['old/site'],sources:[]};

test('alias credential scope admits the same canonical identity but no distinct fork or malformed scope',()=>{
  assert.equal(identities.repositoryAccess(credential,'new/site',catalog),true);
  assert.equal(identities.repositoryAccess(credential,'archive/site',catalog),false);
  assert.deepEqual(identities.repositoryIntersection(['new/site'],credential.repositories,catalog),['new/site']);
  assert.deepEqual(identities.repositoryIntersection(['archive/site'],credential.repositories,catalog),[]);
  assert.deepEqual(identities.repositoryIntersection(['https://evil.example/site'],['*'],catalog),[]);
});

test('explicit non-array repository filters cannot fall back to the full credential scope',()=>{
  for (const requested of ['old/site',{},true]) assert.throws(()=>identities.repositoryIntersection(requested,['*'],catalog),error=>error.statusCode===400);
  assert.deepEqual(identities.repositoryIntersection(undefined,credential.repositories,catalog),['new/site']);
});

test('service freshness reads canonical state for an old name without mutating input',()=>{
  const reads=[];const service=new IntelligenceService({catalog,store:{repository:repo=>{reads.push(repo);return {indexedSha:'a'.repeat(40),remoteSha:'a'.repeat(40),indexVersion:INDEX_VERSION,status:'current'};}},indexer:{},git:{}});
  assert.equal(service.freshness('old/site').repo,'new/site');assert.deepEqual(reads,['new/site']);
});

test('MCP canonicalizes authorized requests but refuses a same-basename fork',async()=>{
  const calls=[];const service={catalog,freshness:repo=>{calls.push(repo);return {repo};}};
  const call=repo=>handleMcp(service,{id:1,method:'tools/call',params:{name:'knowledge_get_freshness',arguments:{repository:repo}}},credential);
  const result=await call('new/site');assert.equal(result.result.isError,undefined);assert.deepEqual(calls,['new/site']);
  const refused=await call('archive/site');assert.equal(refused.result.isError,true);assert.deepEqual(calls,['new/site']);
  const malformed=await handleMcp(service,{id:2,method:'tools/call',params:{name:'knowledge_retrieve',arguments:{query:'source',repositories:'old/site'}}},credential);assert.equal(malformed.result.isError,true);assert.deepEqual(calls,['new/site']);
});

test('REST context and drift normalize both requested and credential identities without widening access',async t=>{
  const calls=[];const service={catalog,initialize:async()=>{},portfolioDrift:async options=>{calls.push(options.repositories);return {findings:[]};},freshness:repo=>({repo})};
  const {server}=await createIntelligenceServer({env:{PROJECT_INTELLIGENCE_CONNECTORS_ENABLED:'false'},catalog,service,store:{state:{queue:[],events:{}}},indexer:{context:async input=>{calls.push(input.repo);return {repo:input.repo};}},credentials:[credential]});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>server.close());const base=`http://127.0.0.1:${server.address().port}`;
  const post=(path,body)=>fetch(base+path,{method:'POST',headers:{authorization:'Bearer '+credential.token,'content-type':'application/json'},body:JSON.stringify(body)});
  const allowed=await post('/v1/context',{repository:'new/site',commitSha:'a'.repeat(40),query:'source'});assert.equal(allowed.status,200);assert.equal((await allowed.json()).repo,'new/site');
  const alias=await post('/v1/context',{repository:'old/site',commitSha:'a'.repeat(40),query:'source'});assert.equal(alias.status,200);assert.equal((await alias.json()).repo,'new/site');
  const denied=await post('/v1/context',{repository:'archive/site',query:'source'});assert.equal(denied.status,403);
  await post('/v1/drift',{repositories:['new/site']});assert.deepEqual(calls,['new/site','new/site',['new/site']]);
  const malformed=await post('/v1/drift',{repositories:'old/site'});assert.equal(malformed.status,400);assert.deepEqual(calls,['new/site','new/site',['new/site']]);
});
