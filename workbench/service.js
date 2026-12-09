import { changesMatter, describeChanges, inspectDraft, MappingError } from '../mapping/bindings.js';
import { runTrial } from '../mapping/trial.js';
import { getCatalog } from '../mapping/devices.js';
import { sampleTrials } from './fixtures.js';
import { WorkbenchError } from './ledger.js';
import { assertMergePublishable, buildMergePlan } from './merge.js';

function readBase(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new WorkbenchError(400, 'base', '请选择正整数版本作为编辑基线');
  }
  return value;
}

function readNote(value) {
  const note = typeof value === 'string' ? value.trim() : '';
  if (!note || note.length > 200) {
    throw new WorkbenchError(400, 'note', '发布说明需包含 1 到 200 个字符');
  }
  return note;
}

function readResolutions(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 240) {
    throw new WorkbenchError(400, 'resolutions', '核对决定列表无效');
  }
  return value.map((item, index) => {
    if (!item || typeof item !== 'object' || typeof item.key !== 'string' || !/^[a-z0-9:>_.|-]{1,160}$/.test(item.key)) {
      throw new WorkbenchError(400, 'resolution-key', '第 ' + (index + 1) + ' 项核对决定标识无效');
    }
    const choice = ['base', 'ours', 'theirs'].includes(item.choice) ? item.choice : null;
    const evidence = typeof item.evidence === 'string' && /^[a-f0-9]{8,64}$/.test(item.evidence) ? item.evidence : null;
    return { key: item.key, choice, evidence };
  });
}

function readExpectedHead(value) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new WorkbenchError(400, 'expected-head', '请选择本次核对所依据的当前正式版本');
  }
  return value;
}

export class Studio {
  constructor(ledger, clock = () => new Date()) {
    this.ledger = ledger;
    this.clock = clock;
  }

  home() {
    return this.ledger.list();
  }

  catalog() {
    return { ...getCatalog(), trials: structuredClone(sampleTrials) };
  }

  read(id, version) {
    return this.ledger.get(id, version);
  }

  history(id) {
    return this.ledger.history(id);
  }

  preview(id, request) {
    const base = readBase(request?.base);
    const original = this.ledger.get(id, base);
    const head = this.ledger.get(id).version.number;
    const audit = inspectDraft(request.draft);
    const changes = audit.blockers.length ? null : describeChanges(original.version.snapshot, audit.profile);
    return {
      base,
      head,
      stale: head !== base,
      changed: changes === null ? false : changesMatter(changes),
      compatible: audit.blockers.length === 0,
      changes,
      blockers: audit.blockers,
      warnings: audit.warnings,
    };
  }

  async publish(id, request) {
    const note = readNote(request?.note);
    const result = this.preview(id, request);
    if (result.stale) {
      throw new WorkbenchError(409, 'head-moved', '正式版本已移动，请核对编辑基线', {
        head: result.head,
        expected: result.base,
      });
    }
    if (!result.compatible) {
      throw new WorkbenchError(422, 'blocking', '请先处理阻塞问题', result.blockers);
    }
    if (!result.changed) throw new WorkbenchError(409, 'no-change', '正式配置没有变化');
    const { profile } = inspectDraft(request.draft);
    return this.ledger.publish(id, result.base, profile, note, this.clock);
  }

  mergePreview(id, request) {
    const base = readBase(request?.base);
    if (!request?.draft || typeof request.draft !== 'object') {
      throw new WorkbenchError(400, 'draft', '合入核对需要过期草稿内容');
    }
    const baseRecord = this.ledger.get(id, base);
    const headRecord = this.ledger.get(id);
    const oursAudit = inspectDraft(request.draft);
    if (!oursAudit.profile) {
      throw new WorkbenchError(422, 'blocking', '草稿结构无法读取，无法进入合入核对', oursAudit.blockers);
    }
    const resolutions = readResolutions(request.resolutions);
    return buildMergePlan({
      base,
      baseProfile: baseRecord.version.snapshot,
      oursProfile: oursAudit.profile,
      oursBlockers: oursAudit.blockers,
      head: headRecord.version.number,
      headProfile: headRecord.version.snapshot,
      resolutions,
    });
  }

  async mergePublish(id, request) {
    const note = readNote(request?.note);
    const expectedHead = readExpectedHead(request?.expectedHead);
    const plan = this.mergePreview(id, request);
    if (plan.head !== expectedHead) {
      throw new WorkbenchError(409, 'merge-head-moved', '核对依据的正式版本已经移动，请按最新候选重新核对', {
        expected: expectedHead,
        head: plan.head,
      });
    }
    try {
      assertMergePublishable(plan);
    } catch (error) {
      if (error.code === 'blocking') throw new WorkbenchError(422, 'blocking', error.message, error.details);
      if (error.code === 'confirmation-required') {
        throw new WorkbenchError(422, 'confirmation-required', error.message, error.details);
      }
      if (error.code === 'no-change') throw new WorkbenchError(409, 'no-change', error.message);
      throw error;
    }
    const mergeBasis = {
      kind: 'merge',
      baseVersion: plan.base,
      headVersion: plan.head,
      fingerprint: plan.fingerprint,
      draft: structuredClone(plan.ours),
      resolutions: plan.resolutions,
      gates: plan.gates.map(gate => ({ key: gate.key, kind: gate.kind, evidence: gate.evidence })),
      mergedAt: this.clock().toISOString(),
    };
    return this.ledger.publish(id, plan.head, plan.candidate, note, this.clock, mergeBasis);
  }

  trial(id, request) {
    const selected = this.ledger.get(id, request?.version === undefined ? undefined : readBase(request.version));
    let profile = selected.version.snapshot;
    if (request?.draft !== undefined) {
      if (request.version === undefined) {
        throw new WorkbenchError(400, 'trial-base', '试按编辑稿时请选择基线版本');
      }
      const audit = inspectDraft(request.draft);
      if (audit.blockers.length) {
        throw new WorkbenchError(422, 'blocking', '档案有阻塞问题，无法试按', audit.blockers);
      }
      profile = audit.profile;
    }
    try {
      return {
        id,
        version: selected.version.number,
        source: request?.draft === undefined ? 'published' : 'draft',
        ...runTrial(profile, request),
      };
    } catch (error) {
      if (error instanceof MappingError) throw new WorkbenchError(422, error.code, error.message);
      throw error;
    }
  }

  export(id, number) {
    const record = this.ledger.get(id, number);
    const { version } = record;
    return {
      schema: 1,
      id,
      version: version.number,
      parent: version.parent,
      label: record.label,
      published: version.timestamp,
      mergeBasis: version.mergeBasis ? structuredClone(version.mergeBasis) : null,
      ...version.snapshot,
    };
  }
}
