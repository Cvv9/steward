import assert from "node:assert/strict";
import test from "node:test";

import { IntelligenceService } from "./service.mjs";
import { INDEX_VERSION } from "./parser.mjs";

test("successful reconciliation clears a previously stored fetch error", async () => {
  const sha = "a".repeat(40);
  const state = {
    indexedSha: sha,
    indexVersion: INDEX_VERSION,
    status: "current",
    error: "a previous credential-bearing fetch failure",
  };
  const store = {
    repository: () => ({ ...state }),
    setRepository: async (_repo, update) => Object.assign(state, update),
  };
  const service = new IntelligenceService({
    store,
    indexer: {},
    git: { defaultHead: async () => ({ sha, branch: "main" }) },
    catalog: [{ repo: "Acme/example", projectId: "example", projectName: "Example", label: "app" }],
  });
  service.publishCommitEvaluation = async () => ({ skipped: true });

  await service.performReconciliation();

  assert.equal(state.status, "current");
  assert.equal(state.error, "");
});

test("reconciliation rebuilds an exact SHA indexed under the previous parser version", async () => {
  const sha="b".repeat(40);
  const state={indexedSha:sha,indexVersion:INDEX_VERSION-1,status:"current"};
  const calls=[];
  const service=new IntelligenceService({
    store:{repository:()=>({...state}),setRepository:async (_repo,update)=>Object.assign(state,update)},
    indexer:{indexRepository:async event=>{calls.push(event);return {repo:event.repo,sha:event.sha};}},
    git:{defaultHead:async ()=>({sha,branch:"main"})},
    catalog:[{repo:"Acme/example",projectId:"example"}],
  });
  service.publishCommitEvaluation=async ()=>({skipped:true});
  await service.performReconciliation();
  assert.equal(calls.length,1);
  assert.equal(calls[0].sha,sha);
  assert.equal(calls[0].reason,"index-version-upgrade");
});
