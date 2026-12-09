import { createHash } from 'node:crypto';
import { inspectDraft } from '../mapping/bindings.js';
import { runTrial } from '../mapping/trial.js';
import { describeAction, describeScope, sharedScope } from '../mapping/devices.js';

const hashValue = value => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex').slice(0, 12);
const sameValue = (left, right) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);
export const sequenceText = sequence => (Array.isArray(sequence) ? sequence : []).join(' ');

export const ROW_GATE = id => 'row:' + id;
export const SCALAR_GATE = name => 'scalar:' + name;
export const IMPACT_GATE = chainKey => 'impact:' + chainKey;

const ROW_STATES = {
  unchanged: '基线一致',
  'added-ours': '草稿新增',
  'added-theirs': '正式版新增',
  'added-both': '双方新增且相同',
  'added-conflict': '双方新增不同',
  'deleted-ours': '我方删除',
  'deleted-theirs': '正式版删除',
  'deleted-both': '双方删除',
  'delete-vs-theirs': '我方删除 · 正式版已改',
  'delete-vs-ours': '正式版删除 · 我方已改',
  'ours-changed': '保留草稿修改',
  'theirs-changed': '采用正式版修改',
  'both-same': '双方改成相同',
  'both-conflict': '双方都改且不同',
};

export function rowStateLabel(state) {
  return ROW_STATES[state] ?? state;
}

function indexById(profile) {
  return new Map(profile.bindings.map(binding => [binding.id, binding]));
}

function effectiveChoice(row, resolutions) {
  const resolution = resolutions.get(row.key);
  if (resolution && ['base', 'ours', 'theirs'].includes(resolution.choice)) {
    const expected = row.hashes[resolution.choice];
    if (resolution.evidence === expected) {
      return { choice: resolution.choice, resolved: true, stale: false };
    }
    return { choice: row.provisionalChoice, resolved: false, stale: true };
  }
  return { choice: row.provisionalChoice, resolved: false, stale: false };
}

function classifyRow(id, base, ours, theirs) {
  const b = base ?? null;
  const o = ours ?? null;
  const h = theirs ?? null;
  const options = { base: b, ours: o, theirs: h };
  const hashes = { base: hashValue(b), ours: hashValue(o), theirs: hashValue(h) };
  let state;
  let requiresDecision = false;
  let provisionalChoice = 'ours';

  if (!b) {
    if (o && h) {
      if (sameValue(o, h)) state = 'added-both';
      else { state = 'added-conflict'; requiresDecision = true; }
    } else if (o) state = 'added-ours';
    else if (h) state = 'added-theirs';
    else state = 'deleted-both';
    provisionalChoice = o ? 'ours' : h ? 'theirs' : 'base';
  } else if (!o && !h) {
    state = 'deleted-both';
    provisionalChoice = 'base';
  } else if (!o) {
    if (sameValue(h, b)) {
      state = 'deleted-ours';
      provisionalChoice = 'ours'; // 我方删除，候选中移除
    } else {
      state = 'delete-vs-theirs';
      requiresDecision = true;
      provisionalChoice = 'theirs'; // 暂定保留正式版的新内容
    }
  } else if (!h) {
    if (sameValue(o, b)) {
      state = 'deleted-theirs';
      provisionalChoice = 'theirs'; // 正式版删除，候选中移除
    } else {
      state = 'delete-vs-ours';
      requiresDecision = true;
      provisionalChoice = 'ours'; // 暂定保留草稿的修改
    }
  } else if (sameValue(o, b) && sameValue(h, b)) {
    state = 'unchanged';
    provisionalChoice = 'base';
  } else if (sameValue(o, b)) {
    state = 'theirs-changed';
    provisionalChoice = 'theirs';
  } else if (sameValue(h, b)) {
    state = 'ours-changed';
    provisionalChoice = 'ours';
  } else if (sameValue(o, h)) {
    state = 'both-same';
    provisionalChoice = 'ours';
  } else {
    state = 'both-conflict';
    requiresDecision = true;
    provisionalChoice = 'ours';
  }

  return {
    key: ROW_GATE(id), id, state, requiresDecision,
    base: b, ours: o, theirs: h,
    options, hashes, provisionalChoice,
  };
}

function classifyScalar(name, baseValue, oursValue, theirsValue) {
  const b = baseValue;
  const o = oursValue;
  const h = theirsValue;
  const hashes = { base: hashValue(b), ours: hashValue(o), theirs: hashValue(h) };
  let state;
  let requiresDecision = false;
  let provisionalChoice = 'ours';
  if (sameValue(o, b) && sameValue(h, b)) {
    state = 'unchanged'; provisionalChoice = 'base';
  } else if (sameValue(o, b)) {
    state = 'theirs-changed'; provisionalChoice = 'theirs';
  } else if (sameValue(h, b)) {
    state = 'ours-changed'; provisionalChoice = 'ours';
  } else if (sameValue(o, h)) {
    state = 'both-same'; provisionalChoice = 'ours';
  } else {
    state = 'both-conflict';
    requiresDecision = true;
  }
  return { key: SCALAR_GATE(name), name, state, requiresDecision, base: b, ours: o, theirs: h, hashes, provisionalChoice };
}

function chainScope(shortBinding, longBinding) {
  if (shortBinding.scope === longBinding.scope) return [shortBinding.scope];
  return [shortBinding.scope === 'all' ? longBinding.scope : shortBinding.scope];
}

function probeChain(profile, chain) {
  const spacing = Math.max(40, Math.min(120, Math.round(chain.gap / 5)));
  const key = (time, stroke) => ({ time, type: 'key', stroke });
  const completeEvents = chain.longSequence.map((stroke, index) => key(index * spacing, stroke));
  let complete = null;
  try {
    const report = runTrial(profile, { scope: chain.scope, events: completeEvents });
    const outcome = report.outcomes.find(item => item.type === 'action' && item.binding === chain.longId)
      ?? report.outcomes.at(-1);
    if (outcome) complete = { time: outcome.time, binding: outcome.binding, action: outcome.action, reason: outcome.reason };
  } catch {
    complete = null;
  }
  const shortEvents = chain.shortSequence.map((stroke, index) => key(index * spacing, stroke));
  const lastShortAt = (chain.shortSequence.length - 1) * spacing;
  shortEvents.push({ time: lastShortAt + chain.gap + 50, type: 'wait' });
  let fallback = null;
  try {
    const report = runTrial(profile, { scope: chain.scope, events: shortEvents });
    const outcome = report.outcomes.find(item => item.type === 'action' && item.binding === chain.shortId && item.reason === 'timeout');
    if (outcome) fallback = { time: outcome.time, binding: outcome.binding, action: outcome.action };
  } catch {
    fallback = null;
  }
  const sampleLines = completeEvents.map(event => event.time + ' ' + event.stroke);
  return { spacing, sampleText: sampleLines.join('\n'), complete, fallback };
}

export function prefixChains(profile) {
  const chains = [];
  const bindings = profile.bindings;
  for (const short of bindings) {
    for (const long of bindings) {
      if (short.id === long.id || long.sequence.length <= short.sequence.length) continue;
      if (!short.sequence.every((stroke, index) => long.sequence[index] === stroke)) continue;
      if (!sharedScope(short.scope, long.scope)) continue;
      const scopes = chainScope(short, long);
      const scope = scopes[0];
      const chain = {
        key: 'chain:' + scope + ':' + short.id + '>' + long.id,
        scope,
        scopes,
        shortId: short.id,
        longId: long.id,
        shortAction: short.action,
        longAction: long.action,
        shortScope: short.scope,
        longScope: long.scope,
        shortSequence: [...short.sequence],
        longSequence: [...long.sequence],
        shortLength: short.sequence.length,
        longLength: long.sequence.length,
        gap: profile.gap,
      };
      chain.signature = hashValue({
        s: chain.shortSequence,
        l: chain.longSequence,
        g: chain.gap,
        scopes,
      });
      // 响应时机只取决于共享前缀后的组合深度、等待窗口与场景；
      // 同深度改键属于行内容修改，不把基线已有的前缀关系升级为本轮分歧。
      chain.timingSignature = hashValue({
        scope,
        shortLength: chain.shortLength,
        longLength: chain.longLength,
        gap: chain.gap,
      });
      chain.labels = {
        scope: describeScope(scope),
        shortAction: describeAction(short.action),
        longAction: describeAction(long.action),
      };
      chain.probe = probeChain(profile, chain);
      chains.push(chain);
    }
  }
  return chains;
}

function chainSummary(chain) {
  if (!chain) return null;
  return {
    key: chain.key,
    scope: chain.scope,
    scopeLabel: chain.labels.scope,
    rows: [chain.shortId, chain.longId],
    shortId: chain.shortId,
    longId: chain.longId,
    shortActionLabel: chain.labels.shortAction,
    longActionLabel: chain.labels.longAction,
    shortSequence: chain.shortSequence,
    longSequence: chain.longSequence,
    shortLength: chain.shortLength,
    longLength: chain.longLength,
    gap: chain.gap,
    evidence: chain.signature,
    timingEvidence: chain.timingSignature,
    sampleText: chain.probe?.sampleText ?? '',
    probe: chain.probe ? { complete: chain.probe.complete, fallback: chain.probe.fallback } : null,
  };
}

function sequenceKbdText(sequence) {
  return sequenceText(sequence);
}

function impactGateFromChain(kind, before, after) {
  const current = after;
  const base = before ?? null;
  let title;
  let detail;
  if (kind === 'prefix-new') {
    title = '新的前缀等待：' + current.shortId + ' 要等待 ' + current.longId + ' 的更长序列';
    detail = '在「' + current.scopeLabel + '」场景中，' + current.shortId +
      '（' + current.shortActionLabel + '）的序列 ' + sequenceKbdText(current.shortSequence) +
      ' 是 ' + current.longId + '（' + current.longActionLabel + '）序列 ' + sequenceKbdText(current.longSequence) +
      ' 的前缀。合并后这两个不同行之间新出现共享前缀关系，较短动作会在 ' + current.gap +
      ' 毫秒窗口内等待后续组合，超时才触发短动作。';
  } else {
    const beforeLength = base?.longLength ?? current.longLength;
    const afterLength = current.longLength;
    title = '响应时机变化：' + current.shortId + ' 所在前缀链变长或改键';
    detail = '「' + current.scopeLabel + '」场景中 ' + current.shortId + '（' + current.shortActionLabel +
      '）与 ' + current.longId + '（' + current.longActionLabel + '）共享前缀。基线长序列为 ' +
      sequenceKbdText(base?.longSequence ?? current.longSequence) + '（' + beforeLength +
      ' 个组合，完整动作约 ' + (base?.probe?.complete?.time ?? '—') + ' ms 触发）；合入候选为 ' +
      sequenceKbdText(current.longSequence) + '（' + afterLength + ' 个组合，完整动作约 ' +
      (current.probe?.complete?.time ?? '—') + ' ms 触发）。每一步之后的等待窗口均为 ' + current.gap +
      ' ms；若在中间停下，' + current.shortId + ' 会在最后一键后 ' + current.gap + ' ms 超时触发。';
  }
  return {
    key: IMPACT_GATE(current.key),
    kind,
    severity: 'confirm',
    title,
    detail,
    rows: [current.shortId, current.longId],
    scopes: [current.scope],
    evidence: current.evidence,
    before: base,
    after: current,
  };
}

function matchResolution(resolution, gate) {
  if (!resolution || resolution.key !== gate.key) return false;
  if (gate.severity === 'confirm') {
    return typeof resolution.evidence === 'string' && resolution.evidence === gate.evidence;
  }
  return false;
}

function normalizeResolutions(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter(item => item && typeof item.key === 'string')
    .map(item => ({
      key: item.key.slice(0, 160),
      choice: ['base', 'ours', 'theirs'].includes(item.choice) ? item.choice : null,
      evidence: typeof item.evidence === 'string' ? item.evidence.slice(0, 64) : null,
    }));
}

export function buildMergePlan(input) {
  const base = Number.isSafeInteger(input.base) && input.base >= 1 ? input.base : null;
  const head = Number.isSafeInteger(input.head) && input.head >= 1 ? input.head : null;
  const baseProfile = input.baseProfile;
  const oursProfile = input.oursProfile;
  const headProfile = input.headProfile;
  const oursBlockers = Array.isArray(input.oursBlockers) ? input.oursBlockers : [];
  const resolutions = normalizeResolutions(input.resolutions);
  const resolutionMap = new Map(resolutions.map(item => [item.key, item]));

  const baseRows = indexById(baseProfile);
  const oursRows = indexById(oursProfile);
  const headRows = indexById(headProfile);
  const ids = [...new Set([...baseRows.keys(), ...oursRows.keys(), ...headRows.keys()])];

  const rows = ids.map(id => {
    const row = classifyRow(id, baseRows.get(id) ?? null, oursRows.get(id) ?? null, headRows.get(id) ?? null);
    const applied = effectiveChoice(row, resolutionMap);
    row.choice = applied.choice;
    row.resolved = row.requiresDecision ? applied.resolved : true;
    row.stale = applied.stale;
    row.selected = row.options[row.choice] ?? null;
    return row;
  });

  const deviceScalar = classifyScalar('device', baseProfile.device, oursProfile.device, headProfile.device);
  const gapScalar = classifyScalar('gap', baseProfile.gap, oursProfile.gap, headProfile.gap);
  for (const scalar of [deviceScalar, gapScalar]) {
    const applied = effectiveChoice(scalar, resolutionMap);
    scalar.choice = applied.choice;
    scalar.resolved = scalar.requiresDecision ? applied.resolved : true;
    scalar.stale = applied.stale;
    scalar.selected = scalar[scalar.choice] ?? null;
  }

  const candidate = {
    device: deviceScalar.selected ?? baseProfile.device,
    gap: Number.isInteger(gapScalar.selected) ? gapScalar.selected : baseProfile.gap,
    bindings: rows.map(row => row.selected).filter(Boolean).map(binding => ({
      id: binding.id,
      action: binding.action,
      scope: binding.scope,
      sequence: [...binding.sequence],
    })),
  };

  const baseAudit = inspectDraft(baseProfile);
  const candidateAudit = inspectDraft(candidate);
  const baseChains = prefixChains(baseProfile);
  const candidateChains = prefixChains(candidate);
  const baseChainMap = new Map(baseChains.map(chain => [chain.key, chainSummary(chain)]));
  const candidateChainMap = new Map(candidateChains.map(chain => [chain.key, chainSummary(chain)]));

  const impactGates = [];
  const chainInfos = [];
  for (const after of candidateChainMap.values()) {
    const before = baseChainMap.get(after.key) ?? null;
    chainInfos.push({ before, after });
    if (!before) {
      impactGates.push(impactGateFromChain('prefix-new', null, after));
    } else if (before.timingEvidence !== after.timingEvidence) {
      impactGates.push(impactGateFromChain('timing-changed', before, after));
    }
  }
  const resolvedChains = [];
  for (const before of baseChainMap.values()) {
    if (!candidateChainMap.has(before.key)) resolvedChains.push(before);
  }

  const decisionGates = [];
  for (const row of rows.filter(row => row.requiresDecision)) {
    const resolution = resolutionMap.get(row.key);
    decisionGates.push({
      key: row.key,
      kind: 'row-choice',
      severity: 'decision',
      title: '绑定 ' + row.id + ' 在两份改动中不一致',
      detail: '基线、过期草稿与当前正式版对该行的动作、场景或序列不同，请选择合入时采用哪一侧；选择后可用实际序列试按候选。',
      rows: [row.id],
      evidence: row.hashes[row.choice],
      choice: row.choice,
      options: {
        base: row.hashes.base,
        ours: row.hashes.ours,
        theirs: row.hashes.theirs,
      },
      resolved: row.resolved,
      stale: row.stale,
    });
  }
  for (const scalar of [deviceScalar, gapScalar].filter(item => item.requiresDecision)) {
    const name = scalar.name === 'device' ? '物理配列' : '组合等待毫秒数';
    decisionGates.push({
      key: scalar.key,
      kind: 'scalar-choice',
      severity: 'decision',
      title: name + '在两份改动中不一致',
      detail: '请选择合入候选采用草稿侧还是当前正式版侧的' + name + '。',
      rows: [],
      evidence: scalar.hashes[scalar.choice],
      choice: scalar.choice,
      options: scalar.hashes,
      resolved: scalar.resolved,
      stale: scalar.stale,
    });
  }

  for (const gate of impactGates) {
    const resolution = resolutionMap.get(gate.key);
    gate.resolved = matchResolution(resolution, gate);
    gate.stale = Boolean(resolution && !gate.resolved);
  }

  const gates = [...decisionGates, ...impactGates];
  const hardBlockers = [...candidateAudit.blockers, ...oursBlockers];
  const allGatesResolved = gates.every(gate => gate.resolved);
  const canPublish = hardBlockers.length === 0 && allGatesResolved;

  const candidateFingerprint = hashValue({ base, head, candidate });
  const headEqualsCandidate = sameValue(candidate, headProfile);

  const reconciliation = { preserved: [], invalidated: [], unmatched: [] };
  for (const resolution of resolutions) {
    const gate = gates.find(item => item.key === resolution.key);
    if (!gate) {
      reconciliation.invalidated.push(resolution.key);
    } else if (gate.resolved) {
      reconciliation.preserved.push(resolution.key);
    } else {
      reconciliation.invalidated.push(resolution.key);
    }
  }

  return {
    schema: 1,
    base,
    head,
    fingerprint: candidateFingerprint,
    candidate,
    ours: oursProfile,
    rows: rows.map(row => ({
      key: row.key,
      id: row.id,
      state: row.state,
      stateLabel: ROW_STATES[row.state] ?? row.state,
      requiresDecision: row.requiresDecision,
      resolved: row.resolved,
      stale: row.stale,
      choice: row.choice,
      selected: row.selected,
      base: row.base,
      ours: row.ours,
      theirs: row.theirs,
      hashes: row.hashes,
    })),
    scalars: {
      device: {
        key: deviceScalar.key, name: 'device', label: '物理配列',
        state: deviceScalar.state, stateLabel: ROW_STATES[deviceScalar.state] ?? deviceScalar.state,
        requiresDecision: deviceScalar.requiresDecision, resolved: deviceScalar.resolved, stale: deviceScalar.stale,
        choice: deviceScalar.choice, selected: deviceScalar.selected,
        base: deviceScalar.base, ours: deviceScalar.ours, theirs: deviceScalar.theirs, hashes: deviceScalar.hashes,
      },
      gap: {
        key: gapScalar.key, name: 'gap', label: '组合等待毫秒数',
        state: gapScalar.state, stateLabel: ROW_STATES[gapScalar.state] ?? gapScalar.state,
        requiresDecision: gapScalar.requiresDecision, resolved: gapScalar.resolved, stale: gapScalar.stale,
        choice: gapScalar.choice, selected: gapScalar.selected,
        base: gapScalar.base, ours: gapScalar.ours, theirs: gapScalar.theirs, hashes: gapScalar.hashes,
      },
    },
    audit: { blockers: candidateAudit.blockers, warnings: candidateAudit.warnings },
    baseline: { blockers: baseAudit.blockers, warnings: baseAudit.warnings },
    gates,
    hardBlockers,
    chainChanges: chainInfos,
    resolvedChains,
    reconciliation,
    canPublish,
    changedFromHead: !headEqualsCandidate,
    upToDate: headEqualsCandidate,
    resolutions,
  };
}

export function assertMergePublishable(plan) {
  if (plan.hardBlockers.length) {
    const error = new Error('合入候选仍有阻塞问题');
    error.code = 'blocking';
    error.details = plan.hardBlockers;
    throw error;
  }
  const pending = plan.gates.filter(gate => !gate.resolved);
  if (pending.length) {
    const error = new Error('还有需要核对的影响未处理');
    error.code = 'confirmation-required';
    error.details = pending.map(gate => ({ key: gate.key, kind: gate.kind, title: gate.title, evidence: gate.evidence }));
    throw error;
  }
  if (plan.upToDate) {
    const error = new Error('合入候选与当前正式版本一致，没有需要发布的变化');
    error.code = 'no-change';
    throw error;
  }
  return plan;
}

// 供 UI 与检查脚本构造稳定的核对回执
export function acknowledgement(gate) {
  return { key: gate.key, evidence: gate.evidence };
}
