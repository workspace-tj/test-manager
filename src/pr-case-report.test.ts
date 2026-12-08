import { describe, expect, it } from 'vitest';
import { createPrCaseReport, prCaseReportSchema } from './pr-case-report.js';
import type { ReleaseCatalogCase, ReleaseCatalogSnapshot } from './release-catalog.js';
import { buildReleaseDiff } from './release-diff.js';
import { CommitSchema } from './run-identity.js';

const snapshot = (commit: string, cases: ReleaseCatalogCase[], impactLabels: Record<string, string> = { '1': '高', '2': '低' }): ReleaseCatalogSnapshot => ({
  schemaVersion: 2,
  commit: CommitSchema.parse(commit),
  idPattern: '^CASE-\\d+$',
  documents: [{ id: 'orders', kind: 'domain', title: '受注' }, { id: 'billing', kind: 'domain', title: '請求' }],
  cases,
  fieldLabels: {
    belongsTo: { label: '所属', kind: 'reference' },
    impact: { label: '影響度', kind: 'enum', values: impactLabels },
    plan: { label: '予定', kind: 'enum', values: { yes: 'あり', no: 'なし' } },
    refs: { label: '関連', kind: 'reference' },
  },
});
const vitestCase = (id: string, fields: Record<string, unknown>, layer = 'unit'): ReleaseCatalogCase => ({
  id, title: `ケース${id}`, layer, source: 'vitest', status: 'active', details: {}, fields: { belongsTo: 'orders', ...fields },
});
const manualCase = (id: string, fields: Record<string, unknown>): ReleaseCatalogCase => ({
  id, title: `ケース${id}`, layer: 'e2e', source: 'manual', status: 'active', procedure: [], details: {}, fields: { belongsTo: 'orders', ...fields },
});
const report = (base: ReleaseCatalogSnapshot, head: ReleaseCatalogSnapshot) => {
  const result = buildReleaseDiff({ production: base, staging: { snapshot: head } });
  if (!result.ok) throw new Error(result.problems.join());
  return createPrCaseReport(result.view, base, head);
};
const only = (value: ReturnType<typeof report>) => value.groups.flatMap((group) => group.cases)[0];

describe('PR case report attributes', () => {
  it('adds layer, source, and named classification values to the after side of an added case', () => {
    const value = report(snapshot('aaaaaaa', []), snapshot('bbbbbbb', [vitestCase('CASE-1', { impact: 1, plan: 'yes', refs: ['billing'] })]));
    expect(only(value)?.after).toMatchObject({
      layer: 'unit',
      source: 'vitest',
      classification: [
        { field: 'belongsTo', label: '所属', value: 'orders', valueLabel: '受注' },
        { field: 'impact', label: '影響度', value: 1, valueLabel: '高' },
        { field: 'plan', label: '予定', value: 'yes', valueLabel: 'あり' },
        { field: 'refs', label: '関連', value: ['billing'], valueLabel: '請求' },
      ],
    });
    expect(only(value)?.before).toBeUndefined();
  });

  it('adds the same attributes to the before side of a removed case', () => {
    const value = report(snapshot('aaaaaaa', [manualCase('CASE-1', { impact: 2 })]), snapshot('bbbbbbb', []));
    expect(only(value)?.before).toMatchObject({
      layer: 'e2e',
      source: 'manual',
      classification: [
        { field: 'belongsTo', value: 'orders', valueLabel: '受注' },
        { field: 'impact', label: '影響度', value: 2, valueLabel: '低' },
      ],
    });
    expect(only(value)?.after).toBeUndefined();
  });

  it('adds attributes to both sides of a changed case, with different values where the classification changed', () => {
    const value = report(
      snapshot('aaaaaaa', [vitestCase('CASE-1', { plan: 'no' })]),
      snapshot('bbbbbbb', [vitestCase('CASE-1', { plan: 'yes' }, 'integration')]),
    );
    const item = only(value);
    expect(item?.kind).toBe('changed');
    expect(item?.before).toMatchObject({ layer: 'unit', classification: [{ field: 'belongsTo' }, { field: 'plan', value: 'no', valueLabel: 'なし' }] });
    expect(item?.after).toMatchObject({ layer: 'integration', classification: [{ field: 'belongsTo' }, { field: 'plan', value: 'yes', valueLabel: 'あり' }] });
  });

  it('omits classification fields that have no value', () => {
    const value = report(snapshot('aaaaaaa', []), snapshot('bbbbbbb', [vitestCase('CASE-1', { impact: undefined })]));
    const fields = only(value)?.after?.classification?.map(({ field }) => field);
    expect(fields).toEqual(['belongsTo']);
  });

  it('produces a report accepted by prCaseReportSchema', () => {
    const value = report(snapshot('aaaaaaa', [vitestCase('CASE-2', {})]), snapshot('bbbbbbb', [vitestCase('CASE-1', { impact: 1 })]));
    expect(() => prCaseReportSchema.parse(JSON.parse(JSON.stringify(value)))).not.toThrow();
  });

  it('names each side of a changed case with that side own labels and document titles', () => {
    const base = snapshot('aaaaaaa', [vitestCase('CASE-1', { impact: 1, plan: 'no' })], { '1': '高', '2': '低' });
    const head = snapshot('bbbbbbb', [vitestCase('CASE-1', { impact: 1, plan: 'yes' })], { '1': '最優先', '2': '低' });
    const renamed: ReleaseCatalogSnapshot = {
      ...head,
      fieldLabels: { ...head.fieldLabels, impact: { label: '重要度', kind: 'enum', values: { '1': '最優先', '2': '低' } } },
      documents: head.documents.map((document) => (document.id === 'orders' ? { ...document, title: '受注管理' } : document)),
    };
    const item = only(report(base, renamed));
    expect(item?.before?.classification).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: 'belongsTo', valueLabel: '受注' }),
      expect.objectContaining({ field: 'impact', label: '影響度', valueLabel: '高' }),
    ]));
    expect(item?.after?.classification).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: 'belongsTo', valueLabel: '受注管理' }),
      expect.objectContaining({ field: 'impact', label: '重要度', valueLabel: '最優先' }),
    ]));
  });

  it('omits classification fields whose value is null or an empty list', () => {
    const value = report(snapshot('aaaaaaa', []), snapshot('bbbbbbb', [vitestCase('CASE-1', { impact: null, refs: [] })]));
    expect(only(value)?.after?.classification?.map(({ field }) => field)).toEqual(['belongsTo']);
  });
});
