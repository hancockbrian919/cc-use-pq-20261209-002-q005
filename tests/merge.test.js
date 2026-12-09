import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Ledger, persistLedger } from '../workbench/ledger.js';
import { Studio } from '../workbench/service.js';
import { buildMergePlan } from '../workbench/merge.js';
import { createWorkbench, listen, close } from '../workbench/http.js';

const date = () => new Date('2026-12-09T04:00:00.000Z');

async function session(t) {
  const directory = await mkdtemp(join(tmpdir(), 'test-merge-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, 'profiles.json');
  const ledger = await Ledger.open(path, persistLedger);
  return { directory, path, ledger, studio: new Studio(ledger, date) };
}

const profileV1 = async studio => studio.read('studio', 1).version.snapshot;
const clone = value => structuredClone(value);

// 场景一：标题两步组合改键（我方过期草稿）+ 另一编辑新增全局动作（已发布 v2）
async function independentWorld(t) {
  const world = await session(t);
  const base = await profileV1(world.studio);
  const ours = clone(base);
  ours.bindings.find(binding => binding.id === 'heading').sequence[1] = 'KeyY';
  const theirs = clone(base);
  theirs.bindings.push({ id: 'global-note', action: 'find-note', scope: 'all', sequence: ['Control+KeyF'] });
  await world.studio.publish('studio', { base: 1, draft: theirs, note: '另一编辑增加全局查询' });
  return { ...world, base, ours, theirs };
}

// 场景二：我方把标题延长为三步；另一编辑把保存绑定改成与 notes 同前缀的两步
async function prefixWorld(t, thirdSaveExtends = false) {
  const world = await session(t);
  const base = await profileV1(world.studio);
  const ours = clone(base);
  ours.bindings.find(binding => binding.id === 'heading').sequence = ['Control+KeyK', 'KeyT', 'KeyY'];
  const v2draft = clone(base);
  v2draft.bindings.find(binding => binding.id === 'save').sequence = ['Control+KeyK', 'KeyS'];
  await world.studio.publish('studio', { base: 1, draft: v2draft, note: '另一编辑改写保存前缀' });
  if (thirdSaveExtends) {
    const v3draft = clone(world.studio.read('studio', 2).version.snapshot);
    v3draft.bindings.find(binding => binding.id === 'save').sequence = ['Control+KeyK', 'KeyS', 'KeyX'];
    await world.studio.publish('studio', { base: 2, draft: v3draft, note: '第三版再延长保存序列' });
  }
  return { ...world, base, ours, v2draft };
}

test('真正独立的两行改动三向合入后互不干扰，且不把基线前缀警告升级为分歧', async t => {
  const { studio, ours } = await independentWorld(t);
  const plan = studio.mergePreview('studio', { base: 1, draft: ours });
  assert.equal(plan.head, 2);
  assert.deepEqual(plan.gates, []);
  assert.equal(plan.canPublish, true);
  const heading = plan.rows.find(row => row.id === 'heading');
  const globalRow = plan.rows.find(row => row.id === 'global-note');
  assert.equal(heading.state, 'ours-changed');
  assert.deepEqual(heading.selected.sequence, ['Control+KeyK', 'KeyY']);
  assert.equal(globalRow.state, 'added-theirs');
  assert.deepEqual(globalRow.selected.sequence, ['Control+KeyF']);
  assert.deepEqual(plan.candidate.bindings.find(b => b.id === 'heading').sequence, ['Control+KeyK', 'KeyY']);
  assert.ok(plan.candidate.bindings.some(b => b.id === 'global-note'));
  // 基线已有的 notes/heading、layout/grid 前缀提示仍只作为背景信息
  assert.deepEqual(plan.baseline.warnings.map(w => w.rows.join('>')), ['notes>heading', 'layout>grid']);
  assert.ok(plan.audit.warnings.some(w => w.rows.join('>') === 'notes>heading'));
});

test('独立合入发布后，历史记录与导出能恢复引用的正式版和草稿依据', async t => {
  const { studio, path, ours } = await independentWorld(t);
  const record = await studio.mergePublish('studio', {
    base: 1, draft: ours, expectedHead: 2, note: '合入标题新组合与全局查询', resolutions: [],
  });
  assert.equal(record.version.number, 3);
  assert.equal(record.version.parent, 2);
  assert.equal(record.version.mergeBasis.kind, 'merge');
  assert.equal(record.version.mergeBasis.baseVersion, 1);
  assert.equal(record.version.mergeBasis.headVersion, 2);
  assert.deepEqual(
    record.version.mergeBasis.draft.bindings.find(b => b.id === 'heading').sequence,
    ['Control+KeyK', 'KeyY'],
  );
  assert.equal(record.version.mergeBasis.draft.bindings.some(b => b.id === 'global-note'), false);

  const exported = studio.export('studio', 3);
  assert.equal(exported.mergeBasis.headVersion, 2);
  assert.deepEqual(exported.bindings.find(b => b.id === 'heading').sequence, ['Control+KeyK', 'KeyY']);
  assert.ok(exported.bindings.some(b => b.id === 'global-note'));
  const history = studio.history('studio');
  assert.equal(history[0].mergeBasis.headVersion, 2);

  const reopened = new Studio(await Ledger.open(path));
  const persisted = reopened.read('studio', 3);
  assert.equal(persisted.version.mergeBasis.baseVersion, 1);
  assert.equal(persisted.version.mergeBasis.headVersion, 2);
  assert.deepEqual(persisted.version.mergeBasis.draft, ours);
  assert.deepEqual(reopened.export('studio', 3), exported);
});

test('不同行改动同一前缀时，合入计划标出新增前缀与响应时机变化，并要求逐项核对', async t => {
  const { studio, ours } = await prefixWorld(t);
  const plan = studio.mergePreview('studio', { base: 1, draft: ours });
  const keys = plan.gates.map(gate => gate.key);
  assert.ok(keys.includes('impact:chain:write:notes>save'));
  assert.ok(keys.includes('impact:chain:write:notes>heading'));
  assert.ok(keys.includes('impact:chain:layout:layout>save'));
  const timing = plan.gates.find(gate => gate.key === 'impact:chain:write:notes>heading');
  assert.equal(timing.kind, 'timing-changed');
  assert.equal(timing.before.longLength, 2);
  assert.equal(timing.after.longLength, 3);
  assert.match(timing.detail, /2 个组合/);
  assert.match(timing.detail, /3 个组合/);
  const newPrefix = plan.gates.find(gate => gate.key === 'impact:chain:write:notes>save');
  assert.equal(newPrefix.kind, 'prefix-new');
  assert.equal(newPrefix.after.scope, 'write');
  assert.equal(plan.canPublish, false);

  await assert.rejects(
    studio.mergePublish('studio', { base: 1, draft: ours, expectedHead: 2, note: 'x', resolutions: [] }),
    error => error.status === 422 && error.code === 'confirmation-required' &&
      error.details.some(item => item.key === 'impact:chain:write:notes>save'),
  );
  // 过期的证据回执不能通过
  const stale = [{ key: 'impact:chain:write:notes>save', evidence: '0'.repeat(12) }];
  await assert.rejects(
    studio.mergePublish('studio', { base: 1, draft: ours, expectedHead: 2, note: 'x', resolutions: stale }),
    error => error.code === 'confirmation-required',
  );

  const resolutions = plan.gates.map(gate => ({ key: gate.key, evidence: gate.evidence }));
  const record = await studio.mergePublish('studio', {
    base: 1, draft: ours, expectedHead: 2, note: '合入同前缀链', resolutions,
  });
  assert.equal(record.version.number, 3);
  const trial = studio.trial('studio', {
    version: 1,
    draft: record.version.snapshot,
    scope: 'write',
    events: [
      { time: 0, type: 'key', stroke: 'Control+KeyK' },
      { time: 120, type: 'key', stroke: 'KeyT' },
      { time: 240, type: 'key', stroke: 'KeyY' },
      { time: 360, type: 'key', stroke: 'Control+KeyK' },
      { time: 480, type: 'key', stroke: 'KeyS' },
    ],
  });
  assert.deepEqual(trial.outcomes.map(o => [o.time, o.binding, o.action]), [
    [240, 'heading', 'insert-title'],
    [480, 'save', 'save-draft'],
  ]);
});

test('核对中出现第三版时保留仍有效的决定，证据变化的核对项重新要求确认', async t => {
  const world = await session(t);
  const { studio } = world;
  const base = await profileV1(studio);
  const ours = clone(base);
  ours.bindings.find(binding => binding.id === 'heading').sequence = ['Control+KeyK', 'KeyT', 'KeyY'];
  const v2draft = clone(base);
  v2draft.bindings.find(binding => binding.id === 'save').sequence = ['Control+KeyK', 'KeyS'];
  await studio.publish('studio', { base: 1, draft: v2draft, note: '另一编辑改写保存前缀' });

  const planV2 = studio.mergePreview('studio', { base: 1, draft: ours });
  assert.equal(planV2.head, 2);
  const oldResolutions = planV2.gates.map(gate => ({ key: gate.key, evidence: gate.evidence }));

  // 核对进行中，第三版正式发布：把 save 从两步延长为三步，改变该链的等待结构与证据
  const v3draft = clone(studio.read('studio', 2).version.snapshot);
  v3draft.bindings.find(binding => binding.id === 'save').sequence = ['Control+KeyK', 'KeyS', 'KeyX'];
  await studio.publish('studio', { base: 2, draft: v3draft, note: '第三版再延长保存序列' });

  const planV3 = studio.mergePreview('studio', { base: 1, draft: ours, resolutions: oldResolutions });
  assert.equal(planV3.head, 3);
  assert.deepEqual(planV3.reconciliation.preserved, ['impact:chain:write:notes>heading']);
  assert.deepEqual(planV3.reconciliation.invalidated.sort(), [
    'impact:chain:layout:layout>save',
    'impact:chain:write:notes>save',
  ]);
  const headingGate = planV3.gates.find(g => g.key === 'impact:chain:write:notes>heading');
  assert.equal(headingGate.resolved, true);
  for (const key of ['impact:chain:write:notes>save', 'impact:chain:layout:layout>save']) {
    const gate = planV3.gates.find(g => g.key === key);
    assert.equal(gate.resolved, false);
    assert.equal(gate.stale, true);
    assert.equal(gate.after.longLength, 3);
  }
  await assert.rejects(
    studio.mergePublish('studio', { base: 1, draft: ours, expectedHead: 3, note: 'x', resolutions: oldResolutions }),
    error => error.code === 'confirmation-required',
  );
  const fresh = planV3.gates.map(gate => ({ key: gate.key, evidence: gate.evidence }));
  const record = await studio.mergePublish('studio', {
    base: 1, draft: ours, expectedHead: 3, note: '按第三版重新核对后合入', resolutions: fresh,
  });
  assert.equal(record.version.number, 4);
  assert.equal(record.version.mergeBasis.headVersion, 3);
});

test('同一行被两侧改成不同内容时必须显式选择，选择后候选按决定重建', async t => {
  const { studio } = await session(t);
  const base = studio.read('studio', 1).version.snapshot;
  const ours = clone(base);
  ours.bindings.find(b => b.id === 'open').sequence = ['Control+KeyO', 'KeyA'];
  const theirs = clone(base);
  theirs.bindings.find(b => b.id === 'open').sequence = ['Control+KeyO', 'KeyB'];
  await studio.publish('studio', { base: 1, draft: theirs, note: '正式版改 open' });
  const plan = studio.mergePreview('studio', { base: 1, draft: ours });
  const rowGate = plan.gates.find(g => g.key === 'row:open');
  assert.equal(rowGate.kind, 'row-choice');
  assert.equal(rowGate.resolved, false);
  assert.equal(plan.rows.find(r => r.id === 'open').state, 'both-conflict');
  await assert.rejects(
    studio.mergePublish('studio', { base: 1, draft: ours, expectedHead: 2, note: '选择', resolutions: [] }),
    error => error.code === 'confirmation-required',
  );
  const chooseTheirs = [{ key: 'row:open', choice: 'theirs', evidence: rowGate.options.theirs }];
  const rePlan = studio.mergePreview('studio', { base: 1, draft: ours, resolutions: chooseTheirs });
  assert.equal(rePlan.rows.find(r => r.id === 'open').selected.sequence[1], 'KeyB');
  assert.equal(rePlan.gates.find(g => g.key === 'row:open').resolved, true);
  assert.equal(rePlan.upToDate, true);
  await assert.rejects(
    studio.mergePublish('studio', {
      base: 1, draft: ours, expectedHead: 2, note: 'open 采用正式版组合', resolutions: chooseTheirs,
    }),
    error => error.code === 'no-change',
  );

  const chooseOurs = [{ key: 'row:open', choice: 'ours', evidence: rowGate.options.ours }];
  const ourPlan = studio.mergePreview('studio', { base: 1, draft: ours, resolutions: chooseOurs });
  assert.equal(ourPlan.upToDate, false);
  const record = await studio.mergePublish('studio', {
    base: 1, draft: ours, expectedHead: 2, note: 'open 保留草稿组合', resolutions: chooseOurs,
  });
  assert.equal(record.version.number, 3);
  assert.deepEqual(record.version.snapshot.bindings.find(b => b.id === 'open').sequence, ['Control+KeyO', 'KeyA']);
});

test('并发合入提交在档案串行域中只接受一次，其他档案仍可独立前进', async t => {
  const { studio } = await prefixWorld(t);
  const base = studio.read('studio', 1).version.snapshot;
  const ours = clone(base);
  ours.bindings.find(b => b.id === 'heading').sequence = ['Control+KeyK', 'KeyT', 'KeyY'];
  const ready = buildMergePlan({
    base: 1, baseProfile: base, oursProfile: ours,
    head: 2, headProfile: studio.read('studio', 2).version.snapshot,
  });
  const resolutions = ready.gates.map(gate => ({ key: gate.key, evidence: gate.evidence }));
  const portable = studio.read('portable').version.snapshot;
  const portableDraft = clone(portable);
  portableDraft.gap = 900;
  const results = await Promise.allSettled([
    studio.mergePublish('studio', { base: 1, draft: ours, expectedHead: 2, note: '并发合入甲', resolutions }),
    studio.mergePublish('studio', { base: 1, draft: ours, expectedHead: 2, note: '并发合入乙', resolutions }),
    studio.publish('portable', { base: 1, draft: portableDraft, note: '便携档案独立调整' }),
  ]);
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected', 'fulfilled']);
  assert.equal(results[1].reason.code, 'head-moved');
  assert.deepEqual(results[1].reason.details, { expected: 2, head: 3 });
  assert.deepEqual(studio.home().map(p => [p.id, p.head]), [['studio', 3], ['portable', 2]]);
});

async function startHttp(t) {
  const directory = await mkdtemp(join(tmpdir(), 'test-merge-http-'));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const ledger = await Ledger.open(join(directory, 'ledger.json'));
  const server = await createWorkbench(new Studio(ledger), { find: () => undefined });
  const origin = await listen(server, 0);
  t.after(() => close(server));
  return { origin, ledger };
}

function post(origin, path, body) {
  return fetch(origin + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

test('合入核对 HTTP 契约：计划、确认门、提交与方法限制', async t => {
  const { origin, ledger } = await startHttp(t);
  const base = ledger.get('studio', 1).version.snapshot;
  const ours = clone(base);
  ours.bindings.find(b => b.id === 'heading').sequence[1] = 'KeyY';
  const theirs = clone(base);
  theirs.bindings.push({ id: 'global-note', action: 'open-draft', scope: 'all', sequence: ['Control+KeyP'] });
  const published = await post(origin, '/api/profiles/studio/publish', { base: 1, draft: theirs, note: 'B 全局' });
  assert.equal(published.status, 201);

  const planReply = await post(origin, '/api/profiles/studio/merge', { base: 1, draft: ours });
  assert.equal(planReply.status, 200);
  const plan = await planReply.json();
  assert.equal(plan.head, 2);
  assert.equal(plan.gates.length, 0);

  const badMethod = await fetch(origin + '/api/profiles/studio/merge');
  assert.equal(badMethod.status, 405);
  const unknownOp = await fetch(origin + '/api/profiles/studio/nope-route');
  assert.equal(unknownOp.status, 404);

  const blocked = await post(origin, '/api/profiles/studio/merge-publish', {
    base: 1, draft: ours, expectedHead: 2, note: '   ', resolutions: [],
  });
  assert.equal(blocked.status, 400);
  assert.equal((await blocked.json()).code, 'note');

  const commit = await post(origin, '/api/profiles/studio/merge-publish', {
    base: 1, draft: ours, expectedHead: 2, note: 'HTTP 合入', resolutions: [],
  });
  assert.equal(commit.status, 201);
  const body = await commit.json();
  assert.equal(body.version.number, 3);
  assert.equal(body.version.mergeBasis.headVersion, 2);
  const readBack = await fetch(origin + '/api/profiles/studio?version=3').then(r => r.json());
  assert.equal(readBack.version.mergeBasis.baseVersion, 1);
  assert.ok(readBack.version.snapshot.bindings.some(b => b.id === 'global-note'));
});

test('HTTP 合入在证据未确认时返回 422 且不创建版本', async t => {
  const { origin } = await startHttp(t);
  const base = (await fetch(origin + '/api/profiles/studio?version=1').then(r => r.json())).version.snapshot;
  const ours = clone(base);
  ours.bindings.find(b => b.id === 'heading').sequence = ['Control+KeyK', 'KeyT', 'KeyY'];
  const v2 = clone(base);
  v2.bindings.find(b => b.id === 'save').sequence = ['Control+KeyK', 'KeyS'];
  await post(origin, '/api/profiles/studio/publish', { base: 1, draft: v2, note: 'B' });
  const denied = await post(origin, '/api/profiles/studio/merge-publish', {
    base: 1, draft: ours, expectedHead: 2, note: '未核对', resolutions: [],
  });
  assert.equal(denied.status, 422);
  const payload = await denied.json();
  assert.equal(payload.code, 'confirmation-required');
  assert.ok(payload.details.some(item => item.key === 'impact:chain:write:notes>save'));
  const head = await fetch(origin + '/api/profiles/studio').then(r => r.json());
  assert.equal(head.version.number, 2);
});
