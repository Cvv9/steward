import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

// Stub only the child gateway's upstream fetch. Parent HTTP requests still
// exercise real routing, authentication, JSON and SSE handling without providers.
const stub = `globalThis.fetch = async (url, opts) => {
  const seen = JSON.parse(opts.body);
  if (seen.messages?.[0]?.content === 'fail') return new Response('secret-upstream-body', {status:401});
  const tool_calls = [{id:'call1',type:'function',function:{name:'example',arguments:'{}'}}];
  if (seen.stream) return new Response('data: '+JSON.stringify({seen,choices:[{delta:{tool_calls}}]})+'\\n\\ndata: [DONE]\\n\\n');
  return Response.json({choices:[{message:{role:'assistant',content:null,tool_calls},finish_reason:'tool_calls'}],usage:{total_tokens:12},seen});
};`;

test('all API routes preserve tool calls, options, usage and SSE; errors redact bodies', async t => {
  const probe=net.createServer(); probe.listen(0,'127.0.0.1'); await once(probe,'listening');
  const port=probe.address().port; await new Promise(r=>probe.close(r));
  const child=spawn(process.execPath,['--import','data:text/javascript,'+encodeURIComponent(stub),fileURLToPath(new URL('./server.mjs',import.meta.url))],{
    env:{...process.env,PORT:String(port),PROVIDER_GATEWAY_API_KEY:'gateway-test',
      OPENAI_COMPATIBLE_BASE_URL:'http://fake/v1',OPENAI_COMPATIBLE_API_KEY:'fake',OPENAI_COMPATIBLE_MODELS:'example',
      OPENROUTER_API_KEY:'fake',AZURE_OPENAI_API_KEY:'fake',AZURE_OPENAI_ENDPOINT:'http://fake'},
    stdio:['ignore','pipe','pipe'],
  });
  t.after(async()=>{child.kill(); if(child.exitCode===null) await once(child,'exit');});
  await Promise.race([new Promise(resolve=>child.stdout.on('data',chunk=>{if(String(chunk).includes('listening'))resolve();})),
    new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('gateway did not start')),10000);timer.unref();}),
    once(child,'exit').then(()=>{throw Error('gateway exited before listening');})]);
  async function request(body) {
    return fetch(`http://127.0.0.1:${port}/v1/chat/completions`,{method:'POST',headers:{authorization:'Bearer gateway-test','content-type':'application/json'},body:JSON.stringify(body)});
  }
  for(const provider of ['openai-compatible','openrouter','azure-openai']) {
    const body={model:provider+'/example',messages:[{role:'user',content:'hello'}],tools:[{type:'function',function:{name:'example'}}],tool_choice:'auto',max_completion_tokens:99};
    const response=await request(body); assert.equal(response.status,200);
    const result=await response.json();
    assert.equal(result.model,body.model); assert.equal(result.usage.total_tokens,12);
    assert.equal(result.choices[0].message.tool_calls[0].id,'call1');
    assert.equal(result.seen.model,'example'); assert.deepEqual(result.seen.tools,body.tools);
    assert.equal(result.seen.max_completion_tokens,99);
    const streaming=await request({...body,stream:true}); const text=await streaming.text();
    assert.equal(streaming.status,200); assert.match(text,/tool_calls/);
    assert.match(text,/"tools"/); assert.equal(text.split('[DONE]').length-1,1);
    const failure=await request({...body,messages:[{role:'user',content:'fail'}]});
    assert.equal(failure.status,500); assert.doesNotMatch(await failure.text(),/secret-upstream-body/);
  }
});
