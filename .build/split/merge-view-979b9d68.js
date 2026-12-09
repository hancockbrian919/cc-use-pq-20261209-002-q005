import { n as node, s as select, b as button, h as heading, f as field, r as reportError, t as table } from './entry.js';

function parseLine(line, index) {
  const match = line.trim().match(/^(\d+)\s+(\S+)$/);
  if (!match) throw new Error('第 ' + (index + 1) + ' 行需要毫秒数和一个事件');
  const time = Number(match[1]);
  const token = match[2];
  if (token === 'wait' || token === 'cancel') return { time, type: token };
  if (token.startsWith('@')) return { time, type: 'scope', scope: token.slice(1) };
  if (token.startsWith('~')) return { time, type: 'key', stroke: token.slice(1), repeat: true };
  return { time, type: 'key', stroke: token };
}

function parseEvents(value) {
  const events = [];
  for (const [index, line] of value.split('\n').entries()) {
    if (line.trim()) events.push(parseLine(line, index));
  }
  if (!events.length) throw new Error('请填写至少一行试按事件');
  return events;
}

function seqCells(sequence, muted = '—') {
  if (!Array.isArray(sequence) || !sequence.length) return node('span', { className: 'muted' }, muted);
  return node('span', { className: 'sequence' }, sequence.map(stroke => node('kbd', {}, stroke)));
}

function issueItems(issues) {
  return node('ul', {}, issues.map(issue =>
    node('li', {}, (issue.rows?.length ? issue.rows.join(' / ') + ' · ' : '') + issue.message)));
}

function outcomeTable(report, labels) {
  const reasons = {
    complete: '序列完成', timeout: '等待结束', 'different-key': '输入了其他键',
    scope: '切换场景', cancel: '取消试按',
  };
  const rows = report.outcomes.map(entry => {
    const strokes = entry.sequence ?? [entry.stroke];
    return [
      entry.time + ' ms',
      labels.scope(entry.scope),
      node('span', { className: 'sequence' }, strokes.map(stroke => node('kbd', {}, stroke))),
      entry.type === 'action' ? labels.action(entry.action)
        : entry.type === 'discard' ? '取消待定序列' : '无匹配',
      reasons[entry.reason] ?? '',
    ];
  });
  const pending = report.pending;
  return node('div', {},
    report.outcomes.length
      ? table(['时间', '场景', '组合', '动作', '原因'], rows)
      : node('p', { className: 'muted' }, '尚未产生动作'),
    pending ? node('p', { className: 'notice warning' },
      '待定 ', seqCells(pending.sequence), ' · 等待至 ' + pending.expires + ' ms',
      pending.action ? ' · 超时触发 ' + labels.action(pending.action) : null) : null,
  );
}

function gateCard(gate, plan, handlers) {
  const card = node('article', {
    className: 'gate-card ' + (gate.severity === 'decision' ? 'gate-decision' : 'gate-confirm'),
    'data-gate-key': gate.key,
    'data-resolved': String(Boolean(gate.resolved)),
    'data-stale': String(Boolean(gate.stale)),
  });
  card.append(node('div', { className: 'gate-head' },
    node('h3', {}, gate.title),
    gate.stale ? node('span', { className: 'badge badge-stale' }, '依据已变化') : null,
    gate.resolved ? node('span', { className: 'badge badge-ok' }, '已核对') : null,
  ));
  card.append(node('p', { className: 'gate-detail' }, gate.detail));

  if (gate.kind === 'prefix-new' || gate.kind === 'timing-changed') {
    const before = gate.before;
    const after = gate.after;
    card.append(node('div', { className: 'timing-compare' },
      node('div', { className: 'timing-side' },
        node('span', { className: 'timing-label' }, '基线 v' + plan.base + ' · ' + (before?.scopeLabel ?? after.scopeLabel)),
        seqCells(before?.longSequence ?? after.longSequence),
        node('span', { className: 'muted' },
          before?.probe?.complete ? '完整动作约 ' + before.probe.complete.time + ' ms' : '')),
      node('span', { className: 'timing-arrow', 'aria-hidden': 'true' }, '→'),
      node('div', { className: 'timing-side timing-after' },
        node('span', { className: 'timing-label' }, '合入候选 · ' + after.scopeLabel),
        seqCells(after.longSequence),
        node('span', { className: 'muted' },
          after.probe?.complete ? '完整动作约 ' + after.probe.complete.time + ' ms' : '')),
    ));
    const trialGateBtn = button('用实际序列试按此变化', () => handlers.trialGate(gate), '');
    const ackBtn = button(
      gate.resolved ? '重新核对这项影响' : '我已核对，保留此决定',
      () => handlers.ack(gate),
      gate.resolved ? '' : 'primary',
    );
    ackBtn.setAttribute('data-ack', '1');
    if (gate.resolved) ackBtn.classList.add('ack-done');
    card.append(node('div', { className: 'actions' }, trialGateBtn, ackBtn));
  } else {
    const choiceButtons = ['base', 'ours', 'theirs'].map(choice => {
      const hash = gate.options?.[choice];
      const optionView = gate.kind === 'row-choice'
        ? plan.rows.find(row => row.key === gate.key)
        : plan.scalars[gate.key === 'scalar:device' ? 'device' : 'gap'];
      const value = optionView?.[choice];
      let label;
      if (choice === 'base') label = '基线 v' + plan.base + (value === null || value === undefined ? '（移除）' : '');
      else if (choice === 'ours') label = '过期草稿' + (value === null || value === undefined ? '（删除）' : '');
      else label = '正式版 v' + plan.head + (value === null || value === undefined ? '（删除）' : '');
      if (gate.kind === 'scalar-choice' && choice !== 'base') {
        label += gate.key === 'scalar:device' && value ? ' · ' + (handlers.labels.device(value)) : '';
        if (gate.key === 'scalar:gap' && typeof value === 'number') label += ' · ' + value + ' ms';
      }
      const pressed = gate.resolved && gate.choice === choice;
      const btn = button(label, () => handlers.choose(gate, choice, hash), pressed ? 'choice-picked' : '');
      btn.setAttribute('aria-pressed', String(pressed));
      btn.setAttribute('data-choice', choice);
      btn.disabled = handlers.busy;
      return btn;
    });
    card.append(node('div', { className: 'actions choice-row' }, ...choiceButtons));
  }
  return card;
}

async function render(context) {
  const { api, catalog, labels, active } = context;
  const draft = context.draft;
  const mount = context.mount;

  const basisLine = node('p', { className: 'merge-basis', id: 'merge-basis' });
  const noticeMount = node('div', { 'data-merge-notice': '', 'aria-live': 'polite' });
  const gatesMount = node('div', { 'data-merge-gates': '' });
  const tableMount = node('div', { 'data-merge-table': '' });
  const baselineMount = node('div', { 'data-merge-baseline': '' });
  const publishError = node('div', { id: 'merge-publish-error' });
  const noteInput = node('input', {
    type: 'text', maxLength: 200, 'aria-label': '合入说明',
    placeholder: '说明本次合入保留了哪些改动、如何处理前缀变化',
  });
  const scopeSelect = select('候选试按起始场景', catalog.scopes.filter(item => item.id !== 'all'), 'write');
  const trialInput = node('textarea', {
    'aria-label': '合入候选试按序列', rows: 6, maxLength: 16000,
    placeholder: '每行：相对毫秒数 + 事件，例如 0 Control+KeyK 与 120 KeyY',
  });
  const trialResult = node('div', { id: 'merge-trial-result', role: 'status' });
  const trialRun = button('回放候选序列', () => runTrialNow(), 'primary');
  const publishBtn = button('发布合入版本', () => publishMerge(), 'primary');
  publishBtn.setAttribute('data-merge-publish', '1');
  publishBtn.disabled = true;
  const recheckBtn = button('重新核对最新正式版', () => loadPlan({ manual: true }), '');
  recheckBtn.setAttribute('data-merge-recheck', '');

  let plan = null;
  let resolutions = [];
  let note = '';
  let busy = false;
  let publishing = false;
  let revision = 0;
  let pollTimer = null;
  const localHandlers = {
    labels,
    get busy() { return busy || publishing; },
    ack: gate => upsertResolution({ key: gate.key, evidence: gate.evidence }),
    choose: (gate, choice, evidence) => upsertResolution({ key: gate.key, choice, evidence }),
    trialGate: gate => {
      const sample = gate.after?.sampleText;
      if (sample) {
        trialInput.value = sample;
        if (gate.scope) scopeSelect.value = gate.scope;
        runTrialNow(sample);
      }
    },
  };

  function setBusy(value) {
    busy = value;
    publishBtn.disabled = publishing || value || !note.trim() || !(plan?.canPublish) || Boolean(plan?.upToDate);
    recheckBtn.disabled = value;
    gatesMount.querySelectorAll('button').forEach(btn => { btn.disabled = value || publishing; });
  }

  function upsertResolution(resolution) {
    resolutions = resolutions.filter(item => item.key !== resolution.key);
    resolutions.push(resolution);
    return loadPlan();
  }

  function renderNotice(kind, text) {
    noticeMount.replaceChildren(node('p', { className: 'notice ' + (kind === 'error' ? 'error' : 'warning') }, text));
  }

  function renderPlan() {
    basisLine.replaceChildren(
      node('strong', {}, '草稿基线 v' + plan.base),
      node('span', { className: 'basis-sep' }, '→'),
      node('strong', {}, '当前正式版 v' + plan.head),
      node('span', { className: 'muted' }, ' · 候选指纹 ' + plan.fingerprint.slice(0, 8)),
    );

    gatesMount.replaceChildren();
    if (plan.hardBlockers.length) {
      gatesMount.append(node('div', { className: 'notice error', 'data-merge-hard-blockers': '' },
        node('h3', {}, '合入候选仍有阻塞问题，不能发布'),
        issueItems(plan.hardBlockers),
        node('div', { className: 'actions' },
          button('返回编辑器调整草稿', () => context.openEditor(), ''))));
    }
    if (plan.gates.length) {
      gatesMount.append(node('h3', { className: 'merge-section-title' },
        '需要合入人核对的影响（' + plan.gates.length + '）'));
      for (const gate of plan.gates) gatesMount.append(gateCard(gate, plan, localHandlers));
    } else if (!plan.hardBlockers.length) {
      gatesMount.append(node('p', { className: 'notice', 'data-merge-clean': '' },
        '两份改动落在互不干扰的行上，且没有产生新的冲突或等待变化；双方改动已自动保留到候选。'));
    }

    if (plan.upToDate) {
      gatesMount.append(node('div', { className: 'notice', 'data-merge-uptodate': '' },
        node('h3', {}, '合入候选与正式版 v' + plan.head + ' 完全一致'),
        node('p', {}, '这次核对的合入内容已经成为当前正式版（可能由并发的合入请求先完成）。可从普通入口的「试按回放」选择 v' + plan.head + ' 回放。'),
        node('div', { className: 'actions' },
          button('查看正式配置', () => context.published(), 'primary'),
          button('从试按回放查看 v' + plan.head, () => context.openTrial(plan.head, false), ''))));
    }

    // 三向行表
    const rows = plan.rows.map(row => {
      const stateCell = node('span', { className: 'state-badge state-' + row.state, 'data-state': row.state }, row.stateLabel);
      const choiceText = row.requiresDecision
        ? ({ base: '基线', ours: '过期草稿', theirs: '正式版' }[row.choice] ?? row.choice) + (row.resolved ? '（已选）' : '（待选择）')
        : ({ 'added-ours': '草稿侧', 'added-theirs': '正式版侧', 'ours-changed': '草稿侧', 'theirs-changed': '正式版侧',
             'deleted-ours': '删除', 'deleted-theirs': '删除' }[row.state] ?? '自动合并');
      return [
        node('code', { className: 'row-id' }, row.id),
        stateCell,
        seqCells(row.base?.sequence),
        seqCells(row.ours?.sequence),
        seqCells(row.theirs?.sequence),
        node('span', { className: 'candidate-cell' + (row.requiresDecision && !row.resolved ? ' candidate-pending' : '') },
          seqCells(row.selected?.sequence)),
        node('span', { className: 'muted choice-cell' }, choiceText),
      ];
    });
    tableMount.replaceChildren(table(
      ['绑定', '合并状态', '基线 v' + plan.base, '过期草稿', '正式版 v' + plan.head, '合入候选', '决定'],
      rows,
    ));

    // 基线已有提示
    const baselineWarnings = plan.baseline.warnings;
    const candidateWarnings = plan.audit.warnings;
    baselineMount.replaceChildren(
      node('details', { className: 'baseline-details' },
        node('summary', {}, '基线 v' + plan.base + ' 已有的前缀提示（' + baselineWarnings.length +
          ' 条，按约定不作为本次要解决的分歧）'),
        baselineWarnings.length ? issueItems(baselineWarnings) : node('p', { className: 'muted' }, '基线没有前缀提示。')),
      node('details', { className: 'baseline-details' },
        node('summary', {}, '合入候选中的全部前缀等待（' + candidateWarnings.length + ' 条）'),
        candidateWarnings.length ? issueItems(candidateWarnings) : node('p', { className: 'muted' }, '候选没有前缀等待。')),
    );

    publishBtn.disabled = publishing || busy || !note.trim() || !plan.canPublish || plan.upToDate;
    publishBtn.textContent = publishing ? '正在发布…' : plan.upToDate ? '候选已是正式版 v' + plan.head : '发布合入版本';
  }

  async function loadPlan(options = {}) {
    const current = ++revision;
    setBusy(true);
    try {
      const next = await api.merge({ base: draft.base, draft: draft.snapshot, resolutions });
      if (!active() || current !== revision) return;
      const previousHead = plan?.head;
      plan = next;
      renderPlan();
      if (options.headMoved || (previousHead && next.head !== previousHead)) {
        const kept = next.reconciliation.preserved.length;
        const stale = next.reconciliation.invalidated.length;
        renderNotice('warning',
          '核对期间正式版已从 v' + (previousHead ?? next.base) + ' 更新到 v' + next.head +
          '，候选已依据最新正式版重新计算。已保留 ' + kept + ' 项你作出的独立决定；' +
          (stale ? stale + ' 项确认所依据的动作、场景或等待结果已经变化，已重新给出候选，请再次核对。'
            : '没有需要重新确认的变化。'));
      } else if (options.manual) {
        renderNotice('', '已按当前正式版 v' + next.head + ' 重新计算候选。');
      }
    } catch (error) {
      if (!active() || current !== revision) return;
      reportError(gatesMount, error);
    } finally {
      if (active() && current === revision) setBusy(false);
    }
  }

  async function runTrialNow(forcedText) {
    const text = forcedText ?? trialInput.value;
    let events;
    try {
      events = parseEvents(text);
    } catch (error) {
      reportError(trialResult, error);
      return;
    }
    if (!plan) return;
    trialRun.disabled = true;
    trialResult.replaceChildren(node('p', { className: 'muted' }, '正在试按候选…'));
    try {
      const report = await api.trial({
        version: plan.base,
        draft: plan.candidate,
        scope: scopeSelect.value,
        events,
      });
      if (active()) trialResult.replaceChildren(outcomeTable(report, labels));
    } catch (error) {
      if (active()) reportError(trialResult, error);
    } finally {
      trialRun.disabled = false;
    }
  }

  async function publishMerge() {
    if (!plan || !note.trim() || publishing) return;
    publishing = true;
    publishError.replaceChildren();
    setBusy(true);
    try {
      await api.mergePublish({
        base: draft.base,
        draft: draft.snapshot,
        expectedHead: plan.head,
        note: note.trim(),
        resolutions,
      });
      context.forgetDraft();
      if (!active()) return;
      await context.published();
    } catch (error) {
      if (!active()) return;
      if (error.code === 'merge-head-moved' || error.code === 'head-moved') {
        const movedTo = error.details?.head ?? '?';
        renderNotice('warning', '发布时发现正式版已移动到 v' + movedTo + '，正在按最新版本重新合入核对；你已作的决定会尽量保留。');
        await loadPlan({ headMoved: true });
      } else {
        reportError(publishError, error);
        if (error.code === 'confirmation-required' || error.code === 'blocking') await loadPlan();
      }
    } finally {
      publishing = false;
      if (active()) setBusy(false);
    }
  }

  noteInput.addEventListener('input', () => {
    note = noteInput.value;
    publishBtn.disabled = busy || publishing || !note.trim() || !(plan?.canPublish) || Boolean(plan?.upToDate);
  });

  mount.replaceChildren(
    heading('合入核对', '把过期草稿与当前正式版的改动做三向合并；逐行保留互不干扰的改动，并显式核对跨行走起的新冲突与响应时机。'),
    basisLine,
    node('div', { className: 'actions merge-toolbar' }, recheckBtn),
    noticeMount,
    gatesMount,
    tableMount,
    baselineMount,
    heading('试按合入候选', '用填写的真实相对序列回放候选配置；试按不会发布，确认时机后再作决定。'),
    node('div', { className: 'fields' }, field('起始场景', scopeSelect)),
    field('试按事件', trialInput),
    node('p', { className: 'muted' }, '每行输入相对毫秒数和事件。用 @layout 切换场景，wait 等待，cancel 取消，~ 表示长按重复。'),
    node('div', { className: 'actions' }, trialRun),
    trialResult,
    heading('发布合入版本', '所有需要确认的影响处理完毕、候选无阻塞问题后才能发布。'),
    field('发布说明', noteInput),
    node('div', { className: 'actions' }, publishBtn),
    publishError,
  );

  if (!draft) {
    gatesMount.append(node('div', { className: 'notice error', role: 'alert' },
      node('p', {}, '没有找到可核对的过期草稿。请先在「编辑绑定」中修改并校验，待正式版移动后从校验结果进入合入核对。'),
      node('div', { className: 'actions' }, button('返回编辑绑定', () => context.openEditor(), 'primary'))));
    publishBtn.disabled = true;
    return;
  }

  await loadPlan();
  pollTimer = setInterval(() => {
    if (!active()) {
      clearInterval(pollTimer);
      return;
    }
    api.read().then(current => {
      if (plan && current.version.number !== plan.head) {
        loadPlan({ headMoved: true });
      }
    }).catch(() => { /* 视图切换或网络抖动时忽略下一轮 */ });
  }, 2000);
}

export { render };
