import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadCatalog, loadCatalogs } from "./catalog.mjs";

test('first boot reads setup schema without a runtime project list', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-first-boot-'));
  const file = path.join(root, 'project-registry.json');
  await writeFile(file, JSON.stringify({schemaVersion:1, projects:{example:{repos:['octocat/Hello-World'], owner:'operator'}}}));
  const catalog = await loadCatalog(file);
  assert.equal(catalog.length, 1);
  assert.equal(catalog[0].repo, 'octocat/Hello-World');
  assert.deepEqual(catalog[0].projectIds, ['example']);
});

test("one repository preserves all associated projects", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-catalog-"));
  const file = path.join(root, "catalog.json");
  await writeFile(file, JSON.stringify({ projects: [
    { key: "ONE", name: "One", repositories: ["https://github.com/acme/shared"] },
    { key: "TWO", name: "Two", repositories: ["https://github.com/acme/shared"] },
  ] }));
  const catalog = await loadCatalog(file);
  assert.equal(catalog.length, 1);
  assert.deepEqual(catalog[0].projectIds, ["ONE", "TWO"]);
});

test("a configured deployment repository is registered for exact-SHA release verification", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pi-deployment-catalog-"));
  const file = path.join(root, "catalog.json");
  await writeFile(file, JSON.stringify({ projects: [
    { key: "ACME-SUITE", name: "Acme Suite", repositories: ["acme/steward"] },
  ] }));
  const catalog = await loadCatalogs([file]);
  const deployed = catalog.find((entry) => entry.repo.toLowerCase() === "acme/steward".toLowerCase());
  assert.ok(deployed);
  assert.ok(deployed.projectIds.includes("ACME-SUITE"));
});

test("shipped catalogs register no runtime repositories", async () => {
  assert.deepEqual(await loadCatalogs([new URL("./catalog.seed.json", import.meta.url)]), []);
  assert.deepEqual(await loadCatalogs([new URL("./deployment-catalog.seed.json", import.meta.url)]), []);
});

test('combining catalog files preserves every existing project association', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-associations-'));
  const file = path.join(root, 'seed.json');
  await writeFile(file, JSON.stringify({projects: [
    {key: 'ONE', repositories: ['org/shared']}, {key: 'TWO', repositories: ['org/shared']},
  ]}));
  const catalog = await loadCatalogs([file]);
  assert.deepEqual(catalog[0].projectIds, ['ONE', 'TWO']);
});

test('verified rename aliases merge mounted and seeded identities without merging distinct forks', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-identities-'));
  const mounted = path.join(root, 'mounted.json'); const seed = path.join(root, 'seed.json');
  await writeFile(mounted, JSON.stringify({projects: [{key: 'P', repositories: ['old/site']}]}));
  await writeFile(seed, JSON.stringify({projects: [{key: 'P', repositories: ['new/site', 'archive/site']}],
    repository_aliases: [{alias: 'old/site', canonical: 'new/site', repository_id: 123, project_keys: ['P']}]}));
  const catalog = await loadCatalogs([mounted, seed]);
  assert.equal(catalog.length, 2);
  const row = catalog.find(r => r.repo === 'new/site');
  assert.deepEqual(row.repoAliases, ['old/site']);
  assert.ok(catalog.some(r => r.repo === 'archive/site'));
});

test('conflicting, chained, self and unowned alias definitions fail before indexing', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'pi-bad-alias-')); const file = path.join(root, 'seed.json');
  for (const aliases of [
    [{alias:'old/site',canonical:'old/site',repository_id:123,project_keys:['P']}],
    [{alias:'old/site',canonical:'new/site',repository_id:123,project_keys:['OTHER']}],
    [{alias:'old/site',canonical:'new/site',repository_id:123,project_keys:['P']},{alias:'new/site',canonical:'third/site',repository_id:123,project_keys:['P']}],
    [{alias:'old/site',canonical:'new/site',repository_id:123,project_keys:['P']},{alias:'old/site',canonical:'third/site',repository_id:456,project_keys:['P']}],
    [{alias:'old/site',canonical:'new/site',repository_id:123,project_keys:['P']},{alias:'other/site',canonical:'new/site',repository_id:456,project_keys:['P']}],
  ]) {
    await writeFile(file, JSON.stringify({projects:[{key:'P',repositories:['new/site','third/site']}],repository_aliases:aliases}));
    await assert.rejects(loadCatalogs([file]), /alias/i);
  }
});

test('a mutable mounted registry cannot define credential-equivalent rename aliases', async () => {
  const root=await mkdtemp(path.join(os.tmpdir(),'pi-alias-authority-'));
  const mounted=path.join(root,'mounted.json'), seed=path.join(root,'seed.json');
  await writeFile(mounted,JSON.stringify({projects:[{key:'P',repositories:['old/site']}],repository_aliases:[{alias:'old/site',canonical:'new/site',repository_id:123,project_keys:['P']}]}));
  await writeFile(seed,JSON.stringify({projects:[{key:'P',repositories:['new/site']}]}));
  await assert.rejects(loadCatalogs([mounted,seed]),/authority/i);
});
