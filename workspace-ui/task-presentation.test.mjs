import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const source = await readFile(new URL('./public/app/page-tasks.jsx', import.meta.url), 'utf8');
function helper(name) {
  const start = source.indexOf(`function ${name}(`);
  const end = source.indexOf('\n}', start) + 2;
  return vm.runInNewContext(`(${source.slice(start,end)})`, {taskTime: name === "taskTime" ? undefined : helper("taskTime"), KANBAN_COLS: [{id:'triage'},{id:'blocked'}]});
}
test('task dates accept epoch seconds, numeric strings, milliseconds and ISO equally', () => {
  const when = helper('fmtWhen');
  const instant = 1788756000000;
  const expected = when(new Date(instant).toISOString());
  for (const input of [instant, instant/1000, String(instant/1000)]) assert.equal(when(input), expected);
  assert.equal(when('bad-date'), 'Date unavailable');
  assert.equal(when(null), '');
});
test('imported tasks keep original title and extract readable title, repository and source', () => {
  const normalize = helper('normalizeTask');
  const task = normalize({id:'42',title:'[team/checkout] #42 Repair payment form',body:'Check https://github.com/team/checkout/issues/42',status:'blocked',tags:['github'],priority:10});
  assert.equal(task.shortTitle,'Repair payment form');
  assert.equal(task.title,'[team/checkout] #42 Repair payment form');
  assert.equal(task.repo,'team/checkout');
  assert.equal(task.url,'https://github.com/team/checkout/issues/42');
  assert.equal(task.priority,'high');
  assert.equal(normalize({id:'1',title:'Ordinary task'}).shortTitle,'Ordinary task');
});
for (const [file, name] of [['page-chat.jsx','chatRelativeTime'], ['page-dashboard.jsx','dashboardRelativeTime']]) {
  test(`${file} uses its own numeric-safe time formatter`, async () => {
    const text = await readFile(new URL(`./public/app/${file}`,import.meta.url),'utf8');
    const start = text.indexOf(`function ${name}(`);
    assert.ok(start >= 0);
    const end = text.indexOf('\n}',start)+2;
    const format = vm.runInNewContext(`(${text.slice(start,end)})`);
    const time = Math.floor(Date.now()/1000)-600;
    assert.equal(format(String(time)),format(time));
    assert.match(format(String(time)),/m ago$/);
  });
}
