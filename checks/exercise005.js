import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildRelease, openRelease } from '../release/bundles.js';
import { Ledger } from '../workbench/ledger.js';
import { Studio } from '../workbench/service.js';
import { close, createWorkbench, listen } from '../workbench/http.js';
import { browserSample, launchBrowser, viewReady } from './browser.js';

const KIB = 1024;
const SCRIPT_BUDGET = 18 * KIB;
const WRITE_SAVE_GATE = 'impact:chain:write:notes>save';
const WRITE_HEADING_GATE = 'impact:chain:write:notes>heading';
const LAYOUT_SAVE_GATE = 'impact:chain:layout:layout>save';

async function getJson(origin, path) {
  const response = await fetch(origin + path);
  return response.json();
}

async function postJson(origin, path, body) {
  const response = await fetch(origin + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let payload = null;
  try { payload = await response.json(); } catch { payload = null; }
  return { status: response.status, payload };
}

async function startWorld() {
  const directory = await mkdtemp(join(tmpdir(), 'exercise005-'));
  const releasePath = join(directory, 'release');
  const ledgerPath = join(directory, 'ledger.json');
  await buildRelease(releasePath);
  const ledger = await Ledger.open(ledgerPath);
  const release = await openRelease(releasePath);
  const server = await createWorkbench(new Studio(ledger), release);
  const origin = await listen(server, 0);
  return {
    directory, ledgerPath, ledger, origin,
    async close() {
      await close(server);
      await rm(directory, { recursive: true, force: true });
    },
  };
}

async function coldSession(browser, origin) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 960 } });
  const page = await context.newPage();
  const faults = [];
  page.on('pageerror', error => faults.push(error.message));
  const cdp = await context.newCDPSession(page);
  await cdp.send('Performance.enable');
  await cdp.send('Network.enable');
  await cdp.send('Network.setCacheDisabled', { cacheDisabled: true });
  await page.goto(origin + '/?delivery=split');
  await viewReady(page, 'overview');
  return { context, page, cdp, faults };
}

async function enterMergeFromStaleEditor(page) {
  await page.getByRole('button', { name: '校验变更' }).click();
  await page.getByText(/当前正式版 v\d+/).first().waitFor();
  await page.getByRole('button', { name: '进入合入核对' }).click();
  await page.waitForSelector('#view[data-view="merge"]');
  await page.locator('#merge-basis').waitFor();
  await page.locator('[data-merge-table] table').waitFor();
}

function scriptPaths(sample) {
  return sample.scripts.map(script => ({ path: script.path.replace('/bundles/split/', ''), transfer: script.transfer }));
}

async function waitGateState(page, key, resolved) {
  await page.waitForSelector(
    `[data-gate-key="${key}"][data-resolved="${resolved ? 'true' : 'false'}"]`,
    { timeout: 15000 },
  );
}

async function openTrialFromNav(page) {
  await page.locator('#navigation').getByRole('button', { name: '试按回放', exact: true }).click();
  await viewReady(page, 'trial');
}

// 情况一：标题两步组合改键（草稿）与新增全局动作（另一编辑已发布）——真正独立
async function independentCase(browser) {
  const world = await startWorld();
  const session = await coldSession(browser, world.origin);
  const { page, cdp, faults } = session;
  const report = { case: 'independent' };
  try {
    await page.getByRole('button', { name: '编辑绑定' }).click();
    await viewReady(page, 'editor');
    const editorReady = await browserSample(page, cdp, 'editor');

    const headingInput = page.getByLabel('序列 heading', { exact: true });
    await headingInput.fill('Control+KeyK KeyY');
    assert.equal(await headingInput.inputValue(), 'Control+KeyK KeyY');
    await page.getByRole('button', { name: '校验变更' }).click();
    await page.getByText('0 项新增 · 1 项修改 · 0 项删除').waitFor();
    const editorSample = await browserSample(page, cdp, 'editor');

    report.coldCache = {
      stage: 'editor-modifiable',
      jsBytes: editorSample.jsBytes,
      budgetBytes: SCRIPT_BUDGET,
      budgetKiB: 18,
      withinBudget: editorSample.jsBytes <= SCRIPT_BUDGET,
      scripts: scriptPaths(editorSample),
      editorReadyBytes: editorReady.jsBytes,
    };
    assert.ok(editorSample.jsBytes <= SCRIPT_BUDGET,
      '进入可修改的常规编辑时累计脚本传输 ' + editorSample.jsBytes + ' B 超过 18 KiB');

    // 第二位编辑基于 v1 增加一个全局动作并发布为 v2
    const v1 = await getJson(world.origin, '/api/profiles/studio');
    const draftOther = structuredClone(v1.version.snapshot);
    draftOther.bindings.push({
      id: 'global-note', action: 'find-note', scope: 'all', sequence: ['Control+KeyF'],
    });
    const published = await postJson(world.origin, '/api/profiles/studio/publish', {
      base: 1, draft: draftOther, note: '第二位编辑增加全局查询动作',
    });
    assert.equal(published.status, 201, JSON.stringify(published.payload));
    assert.equal(published.payload.version.number, 2);

    // 过期草稿从编辑器进入合入核对
    await enterMergeFromStaleEditor(page);
    await page.locator('#merge-basis').getByText('当前正式版 v2').waitFor();
    const mergeSample = await browserSample(page, cdp, 'merge');
    report.mergeChunk = { jsBytes: mergeSample.jsBytes, scripts: scriptPaths(mergeSample) };
    report.newScriptsAfterEditor = scriptPaths(mergeSample)
      .filter(script => !editorSample.scripts.some(earlier => earlier.path === '/bundles/split/' + script.path));

    // 独立改动自动保留，没有需要逐项确认的新影响
    await page.locator('[data-merge-clean]').waitFor();
    assert.equal(await page.locator('[data-gate-key]').count(), 0);
    const mergeText = await page.locator('#view').innerText();
    assert.match(mergeText, /global-note/);
    assert.match(mergeText, /正式版新增/);
    assert.match(mergeText, /KeyY/);
    assert.match(mergeText, /Control\+KeyF/);

    // 合入人用真实序列试按候选：标题新两步 + 新全局动作
    await page.getByLabel('合入候选试按序列').fill('0 Control+KeyK\n120 KeyY\n220 Control+KeyF');
    await page.getByRole('button', { name: '回放候选序列' }).click();
    await page.locator('#merge-trial-result').getByText('插入标题').waitFor();
    const candidateTrial = await page.locator('#merge-trial-result').innerText();
    assert.match(candidateTrial, /插入标题/);
    assert.match(candidateTrial, /查询笔记/);
    assert.match(candidateTrial, /120 ms/);
    assert.match(candidateTrial, /220 ms/);
    report.candidateTrial = candidateTrial.replace(/\s+/g, ' ').slice(0, 400);

    // 填写说明并发布合入版本
    await page.getByLabel('合入说明').fill('合入标题新两步组合，保留另一编辑的全局查询');
    const publishButton = page.locator('[data-merge-publish]');
    await publishButton.waitFor({ state: 'visible' });
    assert.equal(await publishButton.isDisabled(), false);
    await publishButton.click();
    await page.waitForFunction(() => document.querySelector('#view')?.dataset.view === 'overview');
    await page.locator('#view tbody').first().waitFor();

    const head = await getJson(world.origin, '/api/profiles/studio');
    assert.equal(head.version.number, 3);
    assert.deepEqual(
      head.version.snapshot.bindings.find(binding => binding.id === 'heading').sequence,
      ['Control+KeyK', 'KeyY'],
    );
    assert.ok(head.version.snapshot.bindings.some(binding => binding.id === 'global-note'));
    const recordV3 = await getJson(world.origin, '/api/profiles/studio?version=3');
    assert.equal(recordV3.version.mergeBasis.kind, 'merge');
    assert.equal(recordV3.version.mergeBasis.baseVersion, 1);
    assert.equal(recordV3.version.mergeBasis.headVersion, 2);
    assert.deepEqual(
      recordV3.version.mergeBasis.draft.bindings.find(binding => binding.id === 'heading').sequence,
      ['Control+KeyK', 'KeyY'],
    );
    assert.equal(recordV3.version.mergeBasis.draft.bindings.some(binding => binding.id === 'global-note'), false);
    const exported = await getJson(world.origin, '/api/profiles/studio/export?version=3');
    assert.equal(exported.mergeBasis.headVersion, 2);
    assert.ok(exported.mergeBasis.draft.bindings.some(binding => binding.id === 'heading'));
    const reopened = await Ledger.open(world.ledgerPath);
    assert.equal(reopened.get('studio').version.number, 3);
    assert.equal(reopened.get('studio', 3).version.mergeBasis.baseVersion, 1);
    assert.equal(reopened.get('studio', 3).version.mergeBasis.headVersion, 2);
    report.published = { version: 3, baseVersion: 1, headVersion: 2, provenanceRecoveredAfterRestart: true };

    // 同一会话：从普通入口「试按回放」回放已发布的合入版本
    await openTrialFromNav(page);
    assert.equal(await page.getByLabel('试按来源').inputValue(), '3');
    await page.getByLabel('试按序列').fill('0 Control+KeyK\n120 KeyY');
    await page.getByRole('button', { name: '回放试按' }).click();
    await page.locator('#trial-result').getByText('插入标题').waitFor();
    const replayTitle = await page.locator('#trial-result').innerText();
    assert.match(replayTitle, /120 ms/);
    await page.getByLabel('试按序列').fill('0 Control+KeyF');
    await page.getByRole('button', { name: '回放试按' }).click();
    await page.locator('#trial-result').getByText('查询笔记').waitFor();
    report.normalEntryReplay = 'v3 标题 KeyY 与全局 Control+KeyF 均在普通试按入口回放成功';
    assert.deepEqual(faults, []);
    report.pageErrors = faults;
    return report;
  } finally {
    await session.context.close();
    await world.close();
  }
}

// 情况二：两名编辑改不同绑定（heading / save），合并后同一撰写动作 notes 进入更长前缀等待；
// 核对期间第三版发布，保留有效决定并让变化的证据重新确认；随后观察串行并发域并从普通入口回放。
async function samePrefixCase(browser) {
  const world = await startWorld();
  const session = await coldSession(browser, world.origin);
  const { page, context, faults } = session;
  const report = { case: 'same-prefix' };
  try {
    await page.getByRole('button', { name: '编辑绑定' }).click();
    await viewReady(page, 'editor');
    await page.getByLabel('序列 heading', { exact: true }).fill('Control+KeyK KeyT KeyY');

    const v1 = await getJson(world.origin, '/api/profiles/studio');
    const draftA = structuredClone(v1.version.snapshot);
    draftA.bindings.find(binding => binding.id === 'heading').sequence = ['Control+KeyK', 'KeyT', 'KeyY'];
    const draftB = structuredClone(v1.version.snapshot);
    draftB.bindings.find(binding => binding.id === 'save').sequence = ['Control+KeyK', 'KeyS'];
    const pubV2 = await postJson(world.origin, '/api/profiles/studio/publish', {
      base: 1, draft: draftB, note: '另一编辑把保存绑定接到 K 前缀',
    });
    assert.equal(pubV2.status, 201, JSON.stringify(pubV2.payload));
    assert.equal(pubV2.payload.version.number, 2);

    await enterMergeFromStaleEditor(page);
    await page.locator('#merge-basis').getByText('当前正式版 v2').waitFor();

    await page.locator('[data-gate-key="' + WRITE_SAVE_GATE + '"]').waitFor();
    await page.locator('[data-gate-key="' + WRITE_HEADING_GATE + '"]').waitFor();
    await page.locator('[data-gate-key="' + LAYOUT_SAVE_GATE + '"]').waitFor();
    assert.equal(await page.locator('[data-gate-key*="layout>grid"]').count(), 0,
      '基线已有的 layout/grid 前缀警告不应成为本轮核对项');
    const headingGateText = await page.locator('[data-gate-key="' + WRITE_HEADING_GATE + '"]').innerText();
    assert.match(headingGateText, /timing|响应时机|更长|3 个组合/);
    assert.match(headingGateText, /KeyY/);
    const saveGateText = await page.locator('[data-gate-key="' + WRITE_SAVE_GATE + '"]').innerText();
    assert.match(saveGateText, /notes/);
    assert.match(saveGateText, /save/);

    // 候选真实序列：标题三步在 240ms 完成（基线两步为 120ms），保存两步在 480ms 完成
    await page.getByLabel('合入候选试按序列').fill(
      '0 Control+KeyK\n120 KeyT\n240 KeyY\n360 Control+KeyK\n480 KeyS',
    );
    await page.getByRole('button', { name: '回放候选序列' }).click();
    await page.locator('#merge-trial-result').getByText('插入标题').waitFor();
    const candidateTrial = await page.locator('#merge-trial-result').innerText();
    assert.match(candidateTrial, /240 ms/);
    assert.match(candidateTrial, /480 ms/);
    assert.match(candidateTrial, /保存草稿/);

    const baseTrial = await postJson(world.origin, '/api/profiles/studio/trial', {
      version: 1,
      scope: 'write',
      events: [
        { time: 0, type: 'key', stroke: 'Control+KeyK' },
        { time: 120, type: 'key', stroke: 'KeyT' },
      ],
    });
    assert.equal(baseTrial.payload.outcomes[0].binding, 'heading');
    assert.equal(baseTrial.payload.outcomes[0].time, 120);
    report.timingComparison = { baseHeadingCompleteMs: 120, mergedHeadingCompleteMs: 240, mergedSaveCompleteMs: 480 };

    // 合入人逐项核对三个影响
    for (const key of [WRITE_SAVE_GATE, WRITE_HEADING_GATE, LAYOUT_SAVE_GATE]) {
      const card = page.locator('[data-gate-key="' + key + '"]');
      await card.locator('button[data-ack]').click();
      await waitGateState(page, key, true);
    }
    await page.getByLabel('合入说明').fill('合入同一 K 前缀链上的标题延长与保存改键');
    assert.equal(await page.locator('[data-merge-publish]').isDisabled(), false);

    // 核对过程中第三版正式发布：第三编辑把 save 延长为三步，改变两个 save 链的证据
    const headV2 = await getJson(world.origin, '/api/profiles/studio');
    const draftC = structuredClone(headV2.version.snapshot);
    draftC.bindings.find(binding => binding.id === 'save').sequence = ['Control+KeyK', 'KeyS', 'KeyX'];
    const pubV3 = await postJson(world.origin, '/api/profiles/studio/publish', {
      base: 2, draft: draftC, note: '第三版把保存序列延长到三步',
    });
    assert.equal(pubV3.status, 201);
    assert.equal(pubV3.payload.version.number, 3);

    // 页面轮询发现第三版，自动按最新正式版重新给出候选
    await page.locator('[data-merge-notice]').filter({ hasText: /v3/ }).waitFor({ timeout: 15000 });
    await page.locator('#merge-basis').getByText('当前正式版 v3').waitFor();
    await waitGateState(page, WRITE_HEADING_GATE, true);
    report.preservedDecision = WRITE_HEADING_GATE;
    for (const key of [WRITE_SAVE_GATE, LAYOUT_SAVE_GATE]) {
      const card = page.locator('[data-gate-key="' + key + '"]');
      await card.locator('.badge-stale').waitFor();
      await waitGateState(page, key, false);
    }
    report.reevaluatedGates = [WRITE_SAVE_GATE, LAYOUT_SAVE_GATE];

    // 重新给出的候选可用实际序列试按新的三步保存链
    await page.locator('[data-gate-key="' + WRITE_SAVE_GATE + '"]')
      .getByRole('button', { name: '用实际序列试按此变化' }).click();
    await page.locator('#merge-trial-result').getByText('保存草稿').waitFor();
    const refreshedTrial = await page.locator('#merge-trial-result').innerText();
    assert.match(refreshedTrial, /220 ms/); // 探针按 gap/5 的 110ms 步进：0/110/220

    // 用户重新核对证据已变化的两项
    for (const key of [WRITE_SAVE_GATE, LAYOUT_SAVE_GATE]) {
      const card = page.locator('[data-gate-key="' + key + '"]');
      await card.locator('button[data-ack]').click();
      await waitGateState(page, key, true);
    }

    // 观察并发处理域：两个相同依据的合入提交同时进入同一档案的串行队列
    const planNow = await postJson(world.origin, '/api/profiles/studio/merge', { base: 1, draft: draftA });
    assert.equal(planNow.payload.head, 3);
    const raceResolutions = planNow.payload.gates.map(gate => ({ key: gate.key, evidence: gate.evidence }));
    const started = Date.now();
    const race = await Promise.all([
      postJson(world.origin, '/api/profiles/studio/merge-publish', {
        base: 1, draft: draftA, expectedHead: 3, note: '并发合入甲', resolutions: raceResolutions,
      }),
      postJson(world.origin, '/api/profiles/studio/merge-publish', {
        base: 1, draft: draftA, expectedHead: 3, note: '并发合入乙', resolutions: raceResolutions,
      }),
    ]);
    const elapsedMs = Date.now() - started;
    assert.deepEqual(race.map(item => item.status).sort(), [201, 409]);
    const loser = race.find(item => item.status === 409);
    assert.equal(loser.payload.code, 'head-moved');
    assert.deepEqual(loser.payload.details, { expected: 3, head: 4 });
    report.concurrency = {
      domain: 'single-ledger-serial-queue',
      statuses: race.map(item => item.status),
      codes: race.map(item => item.payload?.code ?? null),
      loserDetails: loser.payload.details,
      elapsedMs,
    };

    // 浏览器里的合入人再点发布时撞上并发结果：界面按 v4 重新核对并展示已合入状态。
    // 轮询也可能先一步发现 v4 并把按钮变为「候选已是正式版」，两种时序都应落到已合入面板。
    const uiPublish = page.locator('[data-merge-publish]');
    if (await uiPublish.isEnabled()) {
      await uiPublish.click();
    }
    await page.locator('[data-merge-uptodate]').waitFor({ timeout: 15000 });
    const uptodate = await page.locator('[data-merge-uptodate]').innerText();
    assert.match(uptodate, /v4/);
    await page.locator('#merge-basis').getByText('当前正式版 v4').waitFor();
    report.uiRaceHandling = '浏览器提交收到 head-moved（或轮询先发现并发结果）后自动按 v4 重算，候选与并发合入结果一致';

    // 同一会话从普通入口回放最终 v4 的完整长序列
    await openTrialFromNav(page);
    assert.equal(await page.getByLabel('试按来源').inputValue(), '4');
    await page.getByLabel('试按序列').fill(
      '0 Control+KeyK\n120 KeyT\n240 KeyY\n360 Control+KeyK\n480 KeyS\n600 KeyX',
    );
    await page.getByRole('button', { name: '回放试按' }).click();
    await page.locator('#trial-result').getByText('插入标题').waitFor();
    const finalReplay = await page.locator('#trial-result').innerText();
    assert.match(finalReplay, /240 ms/);
    assert.match(finalReplay, /600 ms/);
    assert.match(finalReplay, /保存草稿/);
    report.normalEntryReplay = 'v4 完整三步标题（240ms）与三步保存（600ms）从普通试按入口回放成功';
    assert.deepEqual(faults, []);
    report.pageErrors = faults;
    return report;
  } finally {
    await context.close();
    await world.close();
  }
}

// 补充情形：同一绑定行被两侧改成不同序列，合入人必须在核对页显式选择一侧后才能发布
async function rowConflictCase(browser) {
  const world = await startWorld();
  const session = await coldSession(browser, world.origin);
  const { page, context, faults } = session;
  const report = { case: 'row-conflict-choice' };
  try {
    await page.getByRole('button', { name: '编辑绑定' }).click();
    await viewReady(page, 'editor');
    await page.getByLabel('序列 open', { exact: true }).fill('Control+KeyO KeyA');

    const v1 = await getJson(world.origin, '/api/profiles/studio');
    const theirs = structuredClone(v1.version.snapshot);
    theirs.bindings.find(binding => binding.id === 'open').sequence = ['Control+KeyO', 'KeyB'];
    const pubV2 = await postJson(world.origin, '/api/profiles/studio/publish', {
      base: 1, draft: theirs, note: '另一编辑把打开草稿改成两步',
    });
    assert.equal(pubV2.status, 201);

    await enterMergeFromStaleEditor(page);
    await page.locator('#merge-basis').getByText('当前正式版 v2').waitFor();
    const gateKey = 'row:open';
    await page.waitForSelector(`[data-gate-key="${gateKey}"]`);
    const card = page.locator(`[data-gate-key="${gateKey}"]`);
    assert.equal(await card.locator('button[data-choice]').count(), 3);
    await page.getByLabel('合入说明').fill('同一行冲突，核对两侧序列后保留草稿侧');
    // 未选择前发布按钮禁用
    assert.equal(await page.locator('[data-merge-publish]').isDisabled(), true);

    // 先选正式版侧：候选与 v2 一致，界面给出已合入状态且不允许重复发布
    await card.locator('button[data-choice="theirs"]').click();
    await page.locator('[data-merge-table]').getByText('正式版（已选）').waitFor();
    let tableText = await page.locator('[data-merge-table]').innerText();
    assert.match(tableText, /KeyB/);
    await page.locator('[data-merge-uptodate]').waitFor();
    assert.equal(await page.locator('[data-merge-publish]').isDisabled(), true);

    // 改选草稿侧：候选重新与 head 不同，发布按钮恢复
    await page.locator(`[data-gate-key="${gateKey}"]`).locator('button[data-choice="ours"]').click();
    await page.locator('[data-merge-table]').getByText('过期草稿（已选）').waitFor();
    tableText = await page.locator('[data-merge-table]').innerText();
    assert.match(tableText, /KeyA/);
    assert.equal(await page.locator('[data-merge-uptodate]').count(), 0);
    await waitGateState(page, gateKey, true);
    assert.equal(await page.locator('[data-merge-publish]').isDisabled(), false);

    await page.locator('[data-merge-publish]').click();
    await page.waitForFunction(() => document.querySelector('#view')?.dataset.view === 'overview');
    await page.locator('#view tbody').first().waitFor();

    const head = await getJson(world.origin, '/api/profiles/studio');
    assert.equal(head.version.number, 3);
    assert.deepEqual(
      head.version.snapshot.bindings.find(binding => binding.id === 'open').sequence,
      ['Control+KeyO', 'KeyA'],
    );
    const record = await getJson(world.origin, '/api/profiles/studio?version=3');
    const rowDecision = record.version.mergeBasis.resolutions.find(item => item.key === gateKey);
    assert.equal(rowDecision.choice, 'ours');
    report.published = { version: 3, chosen: 'ours', sequence: ['Control+KeyO', 'KeyA'] };
    assert.deepEqual(faults, []);
    report.pageErrors = faults;
    return report;
  } finally {
    await context.close();
    await world.close();
  }
}

export async function verifyExercise(browser, options = {}) {
  const ownBrowser = !browser;
  const chromium = browser ?? await launchBrowser();
  const startedAt = new Date().toISOString();
  try {
    const independent = await independentCase(chromium);
    const samePrefix = await samePrefixCase(chromium);
    const rowConflict = await rowConflictCase(chromium);
    const result = {
      exercise: '005-merge-review',
      startedAt,
      chromium: chromium.version(),
      budget: { kind: 'split-on-demand-cumulative-js-transfer', limitBytes: SCRIPT_BUDGET, limitKiB: 18 },
      independent,
      samePrefix,
      rowConflict,
    };
    if (!options.quiet) console.log(JSON.stringify(result, null, 2));
    return result;
  } finally {
    if (ownBrowser) await chromium.close();
  }
}

// 允许 `node checks/exercise005.js` 或 `node studio.js exercise` 运行
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  verifyExercise().catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
