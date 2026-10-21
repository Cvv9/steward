import test from 'node:test';
import assert from 'node:assert/strict';
import { issueDescription, refreshIssueDescription, descriptionBelongsToIssue, importedIssueSource, adoptImportedIssueTasks } from './github-issue-description.mjs';
const repo = 'acme/example-suite';
const issue = {number:137, html_url:`https://github.com/${repo}/issues/137`, body:'# Suite audit\n\n| Product | Version |\n| BookStack | 26.05.4 |\n\nReview before deployment.'};
const source = `${repo}#137 · ${issue.html_url}`;
test('imports the complete report after its heading',()=>{
 const text=issueDescription(repo,issue);
 assert.ok(text.includes(issue.body)); assert.ok(descriptionBelongsToIssue(text,repo,137));
});
test('refreshes a legacy card, preserving local notes and lifecycle marker',()=>{
 const suffix='\n\nOwner note: wait for backup.\n\n<!-- work-item:github:test version:'+ 'a'.repeat(64)+' -->';
 const text=refreshIssueDescription('# Suite audit\n\n'+source+suffix,repo,issue);
 assert.equal(text,issueDescription(repo,issue)+suffix);
});
test('refreshes managed reports idempotently and preserves outside text',()=>{
 const old=issueDescription(repo,{...issue,body:'Old content'})+'\n\nLocal note';
 const updated=refreshIssueDescription(old,repo,issue);
 assert.equal(updated,issueDescription(repo,issue)+'\n\nLocal note');
 assert.equal(refreshIssueDescription(updated,repo,issue),updated);
});
test('retains an ambiguous edited legacy summary while adding current source',()=>{
 const old='Locally edited summary\n\n'+source+'\n\nLocal note';
 const text=refreshIssueDescription(old,repo,issue);
 assert.ok(text.includes(issue.body));assert.ok(text.includes('Locally edited summary'));assert.ok(text.endsWith('\n\nLocal note'));
});
test('does not replace unrecognized local descriptions or damaged delimiters',()=>{
 for(const text of ['My rewritten task',source+'\n\n<!-- github-issue-details:start -->\nBroken']) assert.equal(refreshIssueDescription(text,repo,issue),text);
});
test('quoted source markers cannot adopt a managed card belonging to another issue',()=>{
 const other={...issue,number:138,html_url:issue.html_url.replace('137','138'),body:source};
 assert.equal(descriptionBelongsToIssue(issueDescription(repo,other),repo,137),false);
 assert.equal(descriptionBelongsToIssue('# Suite audit\n\n'+source,repo,137),true);
 assert.equal(descriptionBelongsToIssue(source,repo,137),true);
});
test('escapes source delimiters so upstream content cannot escape its block',()=>{
 const text=issueDescription(repo,{...issue,body:'<!-- github-issue-details:end -->\nInjected'});
 assert.equal(text.split('<!-- github-issue-details:end -->').length,2);
 assert.equal(refreshIssueDescription(text,repo,issue),issueDescription(repo,issue));
});
test('large and empty issues remain bounded and linked',()=>{
 const text=issueDescription(repo,{...issue,body:'a'.repeat(30000)});
 assert.ok(text.length<24500);assert.ok(text.includes('truncated'));assert.ok(text.includes(issue.html_url));
 assert.ok(issueDescription(repo,{...issue,body:null}).includes('No description'));
});

test('re-adopts a legacy card with local notes after importer state is lost',()=>{
 assert.equal(descriptionBelongsToIssue('# Suite audit\n\n'+source+'\n\nLocal note',repo,137),true);
 assert.equal(descriptionBelongsToIssue('Another issue quotes '+source+'\n\nElsewhere',repo,137),false);
});


test('extracts only an anchored importer source with matching repository and number', () => {
  const expected = { repo, issueNumber: 137, issueUrl: issue.html_url };
  for (const description of [issueDescription(repo, issue), source, '# Suite audit\n\n' + source + '\n\nLocal note']) {
    assert.deepEqual(importedIssueSource(description), expected);
  }
  for (const description of [
    'Quoted: ' + source,
    '# Heading\n\n> ' + source,
    '# Heading\n\nSome text\n\n' + source,
    source.replace('/issues/137', '/issues/138'),
    source.replace('https://github.com/' + repo, 'https://github.com/other/repo'),
    source + '\n\n<!-- github-issue-details:start -->\nBroken',
    '99999999999999999'.replace(/^/, repo + '#') + ' · https://github.com/' + repo + '/issues/99999999999999999',
  ]) assert.equal(importedIssueSource(description), null, description);
  const other = { ...issue, number: 138, html_url: issue.html_url.replace('137', '138'), body: source };
  assert.equal(importedIssueSource(issueDescription(repo, other)).issueNumber, 138);
});

test('adopts only tracked canonical cards after state loss and preserves prior metadata', () => {
  const tasks = [{ id: 'closed-card', description: issueDescription(repo, issue) }, { id: 'foreign', description: 'other/repo#7 · https://github.com/other/repo/issues/7' }];
  const prior = { 'other/repo#8': { taskId: 'existing' } };
  const adopted = adoptImportedIssueTasks(tasks, prior, [repo]);
  assert.equal(adopted[repo + '#137'].taskId, 'closed-card');
  assert.equal(adopted['other/repo#7'], undefined);
  assert.deepEqual(prior, { 'other/repo#8': { taskId: 'existing' } });
  adopted[repo + '#137'].ciAutofixRecovery = { status: 'closed', recoveryRunId: 9 };
  assert.deepEqual(adoptImportedIssueTasks(tasks, adopted, [repo]), adopted);
  const caseVariant = adoptImportedIssueTasks(tasks, {}, [repo.toLowerCase()]);
  assert.equal(caseVariant[repo.toLowerCase() + '#137'].taskId, 'closed-card');
  assert.deepEqual(adoptImportedIssueTasks(tasks), {});
});

test('adoption refuses duplicate cards, conflicting mappings, and quoted source identities', () => {
  const card = { id: 'card', description: issueDescription(repo, issue) };
  assert.deepEqual(adoptImportedIssueTasks([card, { ...card, id: 'duplicate' }], {}, [repo]), {});
  for (const prior of [
    { [repo + '#137']: { taskId: 'other-card' } },
    { [repo + '#138']: { taskId: 'card' } },
    { [repo + '#137']: { taskId: 'card', repo: 'other/repo', issueNumber: 137 } },
  ]) assert.deepEqual(adoptImportedIssueTasks([card], prior, [repo]), prior);
  const other = { ...issue, number: 138, html_url: issue.html_url.replace('137', '138'), body: source };
  const adopted = adoptImportedIssueTasks([{ id: 'other', description: issueDescription(repo, other) }], {}, [repo]);
  assert.equal(adopted[repo + '#137'], undefined);
  assert.equal(adopted[repo + '#138'].taskId, 'other');
});
