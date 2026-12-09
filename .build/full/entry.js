class ApiError extends Error {
  constructor(response, payload) {
    super(payload?.message ?? '工作台请求失败');
    this.status = response.status;
    this.code = payload?.code;
    this.details = payload?.details;
  }
}

async function request(path, body, signal) {
  const response = await fetch(path, {
    signal,
    ...(body === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
  });
  const payload = await response.json();
  if (!response.ok) throw new ApiError(response, payload);
  return payload;
}

function clientFor(id, signal) {
  const base = '/api/profiles/' + encodeURIComponent(id);
  return {
    read: version => request(base + (version === undefined ? '' : '?version=' + encodeURIComponent(version)), undefined, signal),
    history: () => request(base + '/history', undefined, signal),
    preview: body => request(base + '/preview', body, signal),
    publish: body => request(base + '/publish', body, signal),
    merge: body => request(base + '/merge', body, signal),
    mergePublish: body => request(base + '/merge-publish', body, signal),
    trial: body => request(base + '/trial', body, signal),
    exportUrl: version => base + '/export?version=' + encodeURIComponent(version),
  };
}

const getCatalog = signal => request('/api/catalog', undefined, signal);
const getProfiles = signal => request('/api/profiles', undefined, signal);

function node(tag, properties = {}, ...content) {
  const element = document.createElement(tag);
  for (const [property, value] of Object.entries(properties)) {
    if (property === 'className') element.className = value;
    else if (property.startsWith('on')) element.addEventListener(property.slice(2), value);
    else if (property !== 'list' && property in element) element[property] = value;
    else element.setAttribute(property, value);
  }
  element.append(...content.flat().filter(value => value !== null && value !== undefined));
  return element;
}

const heading = (title, detail) => node('header', { className: 'section-heading' },
  node('h2', {}, title),
  detail ? node('p', {}, detail) : null,
);

function select(label, options, value) {
  const field = node('select', { 'aria-label': label },
    options.map(option => node('option', { value: option.id }, option.label)));
  field.value = String(value);
  return field;
}

function table(headers, rows) {
  return node('div', { className: 'table-scroll' },
    node('table', {},
      node('thead', {}, node('tr', {}, headers.map(header => node('th', { scope: 'col' }, header)))),
      node('tbody', {}, rows.map(row => node('tr', {}, row.map(cell => node('td', {}, cell))))),
    ),
  );
}

function keySequence(sequence) {
  return node('span', { className: 'sequence' }, sequence.map(stroke => node('kbd', {}, stroke)));
}

const field = (label, input) => node('label', { className: 'field' }, node('span', {}, label), input);
const button = (label, click, className = '') => node('button', { type: 'button', onclick: click, className }, label);

function reportError(element, error) {
  element.replaceChildren(node('p', { className: 'notice error', role: 'alert' }, error.message));
  if (Array.isArray(error.details)) {
    element.append(node('ul', { className: 'notice error' },
      error.details.map(issue => node('li', {}, issue.rows.join(' / ') + ' · ' + issue.message))));
  }
}

function localDate(timestamp) {
  return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' }).format(new Date(timestamp));
}

async function renderOverview(context) {
  const { profile, api, openTrial, labels } = context;
  const history = await api.history();
  if (!context.active()) return;
  const { version } = profile;
  const links = node('div', { className: 'actions' },
    button('用此版本试按', () => openTrial(version.number)),
    node('a', { className: 'button-link', href: api.exportUrl(version.number), download: '' }, '导出配置'),
  );
  const profileTable = table(
    ['动作', '生效场景', '物理键序列'],
    version.snapshot.bindings.map(binding => [
      labels.action(binding.action),
      labels.scope(binding.scope),
      keySequence(binding.sequence),
    ]),
  );
  const historyTable = table(
    ['版本', '发布时间', '说明', '配列', '导出'],
    history.map(record => [
      'v' + record.number,
      localDate(record.timestamp),
      record.note,
      labels.device(record.device),
      node('a', { href: api.exportUrl(record.number), download: '' }, '导出 v' + record.number),
    ]),
  );
  context.mount.replaceChildren(
    heading('当前正式配置', '组合等待 ' + version.snapshot.gap + ' 毫秒'),
    links,
    version.snapshot.bindings.length ? profileTable : node('p', { className: 'notice' }, '此版本没有快捷绑定'),
    heading('发布记录'),
    historyTable,
  );
}

const views = {
  overview: async () => ({ render: renderOverview }),
  editor: () => Promise.resolve().then(function () { return editor; }),
  merge: () => Promise.resolve().then(function () { return mergeView; }),
  trial: () => Promise.resolve().then(function () { return trialView; }),
};

const sidebar = document.querySelector('#profiles');
const title = document.querySelector('#profile-title');
const subtitle = document.querySelector('#profile-subtitle');
const status = document.querySelector('#status');
const navigation = document.querySelector('#navigation');
const mount = document.querySelector('#view');
const drafts = new Map();
let controller;
let catalog;
let currentId;
let currentView = 'overview';
let trialVersion;
let trialDraft = false;

function labelFor(list, id) {
  return list.find(value => value.id === id)?.label ?? id;
}

function renderSidebar(profiles) {
  sidebar.replaceChildren(...profiles.map(profile => {
    const choose = button(profile.label, () => {
      currentId = profile.id;
      trialVersion = undefined;
      trialDraft = false;
      show('overview');
    }, 'profile-choice');
    choose.setAttribute('aria-current', String(profile.id === currentId));
    choose.append(node('span', {}, 'v' + profile.head + ' · ' + profile.count + ' 项绑定'));
    return choose;
  }));
}

function openTrial(version, draft = false) {
  trialVersion = version;
  trialDraft = draft;
  return show('trial');
}

async function show(view) {
  controller?.abort();
  controller = new AbortController();
  const signal = controller.signal;
  currentView = view;
  const active = () => !signal.aborted;
  const api = clientFor(currentId, signal);
  const id = currentId;
  status.textContent = '正在加载';
  mount.replaceChildren();
  for (const item of navigation.querySelectorAll('button')) {
    item.setAttribute('aria-pressed', String(item.dataset.view === view));
  }
  try {
    const [profiles, profile, module] = await Promise.all([
      getProfiles(signal),
      api.read(),
      views[view](),
    ]);
    if (!active()) return;
    title.textContent = profile.label;
    subtitle.textContent = 'v' + profile.version.number + ' · ' + labelFor(catalog.devices, profile.version.snapshot.device);
    renderSidebar(profiles);
    const viewContext = {
      mount,
      api,
      catalog,
      profile,
      active,
      draft: drafts.get(id),
      draftTrial: trialDraft,
      trialVersion,
      labels: {
        action: action => labelFor(catalog.actions, action),
        scope: scope => labelFor(catalog.scopes, scope),
        device: device => labelFor(catalog.devices, device),
      },
      saveDraft: draft => drafts.set(id, draft),
      forgetDraft: () => drafts.delete(id),
      openTrial,
      openMerge: () => show('merge'),
      openEditor: () => show('editor'),
      published: () => show('overview'),
    };
    await module.render(viewContext);
    if (!active()) return;
    status.textContent = '';
    mount.dataset.view = view;
    performance.mark('workbench:' + view + ':ready');
  } catch (error) {
    if (!active()) return;
    status.textContent = '';
    reportError(mount, error);
  }
}

navigation.addEventListener('click', event => {
  const view = event.target.closest('button')?.dataset.view;
  if (view && currentId && view !== currentView) {
    trialVersion = undefined;
    trialDraft = false;
    show(view);
  }
});

try {
  const [masterCatalog, profiles] = await Promise.all([getCatalog(), getProfiles()]);
  catalog = masterCatalog;
  currentId = profiles[0]?.id;
  if (currentId) await show('overview');
  else status.textContent = '没有可用档案';
} catch (error) {
  reportError(mount, error);
}

function makeDraft(profile) {
  return {
    base: profile.version.number,
    snapshot: structuredClone(profile.version.snapshot),
    note: '',
  };
}

function issueList(title, issues, kind) {
  if (!issues.length) return null;
  return node('div', { className: 'notice ' + kind },
    node('h3', {}, title),
    node('ul', {}, issues.map(issue =>
      node('li', {}, (issue.rows.length ? issue.rows.join(' / ') + ' · ' : '') + issue.message))),
  );
}

function showReview(target, review, onMerge) {
  const changes = review.changes;
  const mergeEntry = review.stale && typeof onMerge === 'function'
    ? node('div', { className: 'actions merge-entry' },
      button('进入合入核对', onMerge, 'primary'),
      node('span', { className: 'muted' }, '草稿基线 v' + review.base + ' 已落后于正式版 v' + review.head +
        '，可把草稿与最新正式版的改动放到一起核对'))
    : null;
  target.replaceChildren(...[
    review.stale ? node('p', { className: 'notice error' },
      '编辑基线 v' + review.base + '，当前正式版 v' + review.head) : null,
    issueList('阻塞问题', review.blockers, 'error'),
    issueList('需要确认的等待', review.warnings, 'warning'),
    changes ? node('p', { className: 'notice' },
      changes.added.length + ' 项新增 · ' + changes.changed.length + ' 项修改 · ' +
      changes.removed.length + ' 项删除' + (changes.device ? ' · 更换配列' : '') +
      (changes.gap ? ' · 更新等待时间' : '')) : null,
    mergeEntry,
  ].filter(Boolean));
}

function rowRecord(binding, index, context, refresh, remove, device) {
  const action = select('动作 ' + binding.id, context.catalog.actions, binding.action);
  const scope = select('场景 ' + binding.id, context.catalog.scopes, binding.scope);
  const sequence = node('input', {
    'aria-label': '序列 ' + binding.id,
    size: 30,
    value: binding.sequence.join(' '),
    list: 'device-key-codes',
  });
  const keyList = index === 0 ? node('datalist', { id: 'device-key-codes' },
    device.codes.map(code => node('option', { value: code }))) : null;
  action.addEventListener('change', () => {
    binding.action = action.value;
    refresh();
  });
  scope.addEventListener('change', () => {
    binding.scope = scope.value;
    refresh();
  });
  sequence.addEventListener('input', () => {
    binding.sequence = sequence.value.trim().split(/\s+/).filter(Boolean);
    refresh();
  });
  return [binding.id, action, scope, node('div', {}, sequence, keyList), button('删除 ' + binding.id, remove)];
}

function render$2(context) {
  let draft = context.draft ?? makeDraft(context.profile);
  let epoch = 0;
  let pending = false;
  const { mount, api, catalog, profile } = context;
  const review = node('div', { id: 'review-result', role: 'status', 'aria-live': 'polite' });
  const editorTable = node('div');
  const baseStatus = node('p', { className: 'notice', id: 'draft-base' });
  const device = select('物理配列', catalog.devices, draft.snapshot.device);
  const gap = node('input', { type: 'number', min: 200, max: 2000, step: 10, value: draft.snapshot.gap });
  const note = node('input', { type: 'text', maxLength: 200, value: draft.note, placeholder: '说明本次修改的用途' });
  const release = button('发布正式版本', publish, 'primary');
  const preview = button('校验变更', validate);
  const sandbox = button('试按当前草稿', () => context.openTrial(draft.base, true));
  const add = button('添加绑定', addBinding);

  function invalidate() {
    epoch++;
    context.saveDraft(draft);
    review.replaceChildren();
    release.disabled = true;
    sandbox.disabled = true;
  }

  function updateTable() {
    const selected = catalog.devices.find(item => item.id === draft.snapshot.device);
    editorTable.replaceChildren(table(['标识', '动作', '场景', '物理键序列', '操作'],
      draft.snapshot.bindings.map((binding, index) => rowRecord(binding, index, context, invalidate, () => {
        if (pending) return;
        draft.snapshot.bindings.splice(index, 1);
        invalidate();
        updateTable();
      }, selected))));
    add.disabled = pending || draft.snapshot.bindings.length >= catalog.limits.rows;
  }

  function addBinding() {
    const known = new Set(draft.snapshot.bindings.map(binding => binding.id));
    let number = 1;
    while (known.has('custom-' + number)) number++;
    draft.snapshot.bindings.push({
      id: 'custom-' + number,
      action: catalog.actions[0].id,
      scope: 'write',
      sequence: [],
    });
    invalidate();
    updateTable();
  }

  function updateBase() {
    baseStatus.textContent = '编辑基线 v' + draft.base + (draft.base !== profile.version.number
      ? ' · 当前正式版 v' + profile.version.number : '');
  }

  function reset() {
    draft = makeDraft(profile);
    device.value = draft.snapshot.device;
    gap.value = draft.snapshot.gap;
    note.value = draft.note;
    invalidate();
    updateBase();
    updateTable();
  }

  async function validate() {
    const revision = ++epoch;
    preview.disabled = true;
    release.disabled = true;
    sandbox.disabled = true;
    try {
      const result = await api.preview({ base: draft.base, draft: draft.snapshot });
      if (!context.active() || revision !== epoch) return;
      showReview(review, result, () => context.openMerge());
      release.disabled = !result.compatible || !result.changed || result.stale;
      sandbox.disabled = !result.compatible;
    } catch (error) {
      if (context.active() && revision === epoch) reportError(review, error);
    } finally {
      if (context.active()) preview.disabled = pending;
    }
  }

  async function publish() {
    pending = true;
    const group = mount.querySelector('fieldset');
    group.disabled = true;
    try {
      await api.publish({ base: draft.base, draft: draft.snapshot, note: draft.note });
      context.forgetDraft();
      if (context.active()) await context.published();
    } catch (error) {
      if (context.active()) {
        reportError(review, error);
        release.disabled = error.code !== 'note';
      }
    } finally {
      pending = false;
      group.disabled = false;
    }
  }

  device.addEventListener('change', () => {
    draft.snapshot.device = device.value;
    invalidate();
    updateTable();
  });
  gap.addEventListener('input', () => {
    draft.snapshot.gap = gap.value === '' ? null : Number(gap.value);
    invalidate();
  });
  note.addEventListener('input', () => {
    draft.note = note.value;
    context.saveDraft(draft);
  });

  updateBase();
  updateTable();
  invalidate();
  mount.replaceChildren(
    heading('编辑物理键绑定', '组合以空格隔开，修饰键和物理键以 + 相连'),
    baseStatus,
    node('fieldset', {},
      node('div', { className: 'fields' },
        field('物理配列', device), field('组合等待毫秒数', gap),
        button('从当前正式版重开', reset)),
      editorTable,
      node('div', { className: 'actions' }, add, preview, sandbox),
      field('发布说明', note),
      review,
      node('div', { className: 'actions' }, release),
    ),
  );
}

var editor = /*#__PURE__*/Object.freeze({
  __proto__: null,
  render: render$2
});

function parseLine$1(line, index) {
  const match = line.trim().match(/^(\d+)\s+(\S+)$/);
  if (!match) throw new Error('第 ' + (index + 1) + ' 行需要毫秒数和一个事件');
  const time = Number(match[1]);
  const token = match[2];
  if (token === 'wait' || token === 'cancel') return { time, type: token };
  if (token.startsWith('@')) return { time, type: 'scope', scope: token.slice(1) };
  if (token.startsWith('~')) return { time, type: 'key', stroke: token.slice(1), repeat: true };
  return { time, type: 'key', stroke: token };
}

function parseEvents$1(value) {
  const events = [];
  for (const [index, line] of value.split('\n').entries()) {
    if (line.trim()) events.push(parseLine$1(line, index));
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

async function render$1(context) {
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
      events = parseEvents$1(text);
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

var mergeView = /*#__PURE__*/Object.freeze({
  __proto__: null,
  render: render$1
});

const reasons = {
  complete: '序列完成',
  timeout: '等待结束',
  'different-key': '输入了其他键',
  scope: '切换场景',
  cancel: '取消试按',
};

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
  return events;
}

function outcomeCells(entry, labels) {
  const strokes = entry.sequence ?? [entry.stroke];
  return [
    entry.time + ' ms',
    labels.scope(entry.scope),
    keySequence(strokes),
    entry.type === 'action' ? labels.action(entry.action) : entry.type === 'discard' ? '取消待定序列' : '无匹配',
    reasons[entry.reason] ?? '',
  ];
}

function showReport(report, labels) {
  const source = report.source === 'draft' ? '基于 v' + report.version + ' 的草稿' : '正式版 v' + report.version;
  const pending = report.pending;
  return node('section', { 'aria-label': '试按结果' },
    heading(source, '结束场景 ' + labels.scope(report.finalScope) + ' · 时钟 ' + report.clock + ' ms'),
    report.outcomes.length
      ? table(['时间', '场景', '组合', '动作', '原因'], report.outcomes.map(entry => outcomeCells(entry, labels)))
      : node('p', { className: 'notice' }, '尚未产生动作'),
    pending ? node('p', { className: 'notice warning' },
      '待定 ', keySequence(pending.sequence), ' · 等待至 ' + pending.expires + ' ms',
      pending.action ? ' · 超时触发 ' + labels.action(pending.action) : null) : null,
  );
}

async function render(context) {
  const profiles = await context.api.history();
  if (!context.active()) return;
  const choices = profiles.map(profile => ({ id: profile.number, label: '正式版 v' + profile.number }));
  if (context.draft) choices.unshift({ id: 'draft', label: '编辑草稿 · v' + context.draft.base });
  const chosen = context.draftTrial ? 'draft' : context.trialVersion ?? context.profile.version.number;
  const source = select('试按来源', choices, chosen);
  const scope = select('起始场景', context.catalog.scopes.filter(item => item.id !== 'all'), 'write');
  const sample = select('试按样例', context.catalog.trials, context.catalog.trials[0].id);
  const input = node('textarea', { 'aria-label': '试按序列', rows: 7, maxLength: 16000 });
  const result = node('div', { id: 'trial-result', role: 'status' });
  const launch = button('回放试按', play, 'primary');
  let revision = 0;

  function invalidate() {
    revision++;
    result.replaceChildren();
  }

  function useSample() {
    const fixture = context.catalog.trials.find(candidate => candidate.id === sample.value);
    scope.value = fixture.scope;
    input.value = fixture.text;
    invalidate();
  }

  async function play() {
    const requestRevision = ++revision;
    launch.disabled = true;
    try {
      const body = { scope: scope.value, events: parseEvents(input.value) };
      if (source.value === 'draft') {
        body.version = context.draft.base;
        body.draft = context.draft.snapshot;
      } else {
        body.version = Number(source.value);
      }
      const report = await context.api.trial(body);
      if (context.active() && revision === requestRevision) result.replaceChildren(showReport(report, context.labels));
    } catch (error) {
      if (context.active() && revision === requestRevision) reportError(result, error);
    } finally {
      launch.disabled = false;
    }
  }

  useSample();
  for (const control of [source, scope, input]) control.addEventListener('input', invalidate);
  sample.addEventListener('change', useSample);
  context.mount.replaceChildren(
    heading('试按回放', '以相对时间录入测试事件。试按使用这里的序列，不读取实际键盘记录。'),
    node('div', { className: 'fields' }, field('来源', source), field('起始场景', scope), field('样例', sample)),
    field('试按事件', input),
    node('p', { className: 'muted' }, '每行输入相对毫秒数和事件。用 @layout 切换场景，wait 等待，cancel 取消，~ 标记长按产生的重复事件。'),
    node('div', { className: 'actions' }, launch),
    result,
  );
}

var trialView = /*#__PURE__*/Object.freeze({
  __proto__: null,
  render: render
});
