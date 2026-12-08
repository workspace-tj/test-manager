import { z } from 'zod';
import { escapeHtml } from './html.js';
import type {
  ReleaseCatalogCase,
  ReleaseCatalogSnapshot,
} from './release-catalog.js';
import {
  hasImplementationChange,
  sideNamer,
  type ReleaseDiffView,
} from './release-diff.js';

const classificationSchema = z.strictObject({
  field: z.string(),
  label: z.string(),
  value: z.unknown(),
  valueLabel: z.string(),
});
const sideSchema = z.strictObject({
  layer: z.string().optional(),
  source: z.string().optional(),
  classification: z.array(classificationSchema).optional(),
  purpose: z.string().optional(),
  preconditions: z.array(z.string()).optional(),
  code: z.string().optional(),
  inputTable: z.string().optional(),
  steps: z
    .array(z.strictObject({ action: z.string(), expected: z.string() }))
    .optional(),
});
const fieldSchema = z.strictObject({
  field: z.string(),
  label: z.string(),
  before: z.string(),
  after: z.string(),
});
const caseSchema = z.strictObject({
  id: z.string(),
  title: z.string(),
  kind: z.enum(['added', 'changed', 'removed']),
  labels: z.array(z.string()),
  fields: z.array(fieldSchema),
  before: sideSchema.optional(),
  after: sideSchema.optional(),
});
export const prCaseReportSchema = z.strictObject({
  version: z.literal(1),
  base: z.string(),
  head: z.string(),
  groups: z.array(
    z.strictObject({ title: z.string(), cases: z.array(caseSchema) })
  ),
});
export type PrCaseReport = z.infer<typeof prCaseReportSchema>;
type CaseSide = z.infer<typeof sideSchema>;
type ReportCase = z.infer<typeof caseSchema>;
const labels = { added: '追加', changed: '変更', removed: '削除' } as const;

// A case's `fields` are its classification values; `details` are not.
const detail = (
  item: ReleaseCatalogCase,
  snapshot: ReleaseCatalogSnapshot,
  other: ReleaseCatalogSnapshot
): CaseSide => {
  const name = sideNamer(snapshot, other);
  const classification = Object.entries(item.fields)
    .filter(
      ([, value]) =>
        value !== undefined &&
        value !== null &&
        !(Array.isArray(value) && value.length === 0)
    )
    .map(([field, value]) => ({
      field,
      label:
        snapshot.fieldLabels?.[field]?.label ??
        other.fieldLabels?.[field]?.label ??
        field,
      value,
      valueLabel: name(field, value),
    }));
  const { purpose, preconditions } = item.details;
  const inputTable =
    item.source !== 'vitest'
      ? undefined
      : (item.parametersSource ??
        (item.parameters === undefined
          ? undefined
          : JSON.stringify(item.parameters, null, 2)));
  return {
    layer: item.layer,
    source: item.source,
    classification,
    ...(typeof purpose === 'string' ? { purpose } : {}),
    ...(Array.isArray(preconditions)
      ? {
          preconditions: preconditions.filter(
            (entry): entry is string => typeof entry === 'string'
          ),
        }
      : {}),
    ...(item.implementation === undefined ? {} : { code: item.implementation }),
    ...(item.source === 'manual' ? { steps: item.procedure } : {}),
    ...(inputTable === undefined ? {} : { inputTable }),
  };
};

export function createPrCaseReport(
  view: ReleaseDiffView,
  base: ReleaseCatalogSnapshot,
  head: ReleaseCatalogSnapshot
): PrCaseReport {
  const beforeById = new Map(base.cases.map((item) => [item.id, item]));
  const afterById = new Map(head.cases.map((item) => [item.id, item]));
  return {
    version: 1,
    base: base.commit,
    head: head.commit,
    groups: view.groups.map((group) => ({
      title: [group.domainTitle, group.featureTitle]
        .filter(Boolean)
        .join(' / '),
      cases: group.changes.map((change) => {
        const before = beforeById.get(change.caseId);
        const after = afterById.get(change.caseId);
        const fields = [...(change.fieldChanges ?? [])];
        if (before && after) {
          for (const [field, label] of [
            ['title', 'ケース名'],
            ['layer', 'テストの層'],
            ['status', '状態'],
            ['source', 'テストの種類'],
          ] as const) {
            if (before[field] !== after[field])
              fields.push({
                field,
                label,
                before: before[field],
                after: after[field],
              });
          }
        }
        const changes = new Set(fields.map(({ label }) => label));
        if (before && after && hasImplementationChange(before, after))
          changes.add('実装');
        if (
          before?.source === 'manual' &&
          after?.source === 'manual' &&
          JSON.stringify(before.procedure) !== JSON.stringify(after.procedure)
        )
          changes.add('手順');
        const beforeDetail = before ? detail(before, base, head) : undefined;
        const afterDetail = after ? detail(after, head, base) : undefined;
        if (
          before &&
          after &&
          beforeDetail?.inputTable !== afterDetail?.inputTable
        )
          changes.add('入力表');
        return {
          id: change.caseId,
          title: change.title,
          kind: change.kind,
          labels:
            changes.size || change.kind !== 'changed'
              ? [...changes]
              : ['ケース定義'],
          fields,
          ...(beforeDetail ? { before: beforeDetail } : {}),
          ...(afterDetail ? { after: afterDetail } : {}),
        };
      }),
    })),
  };
}

export function prCaseReportCounts(
  report: PrCaseReport
): [number, number, number] {
  const counts = { added: 0, changed: 0, removed: 0 };
  for (const group of report.groups)
    for (const item of group.cases) counts[item.kind] += 1;
  return [counts.added, counts.changed, counts.removed];
}

const e = escapeHtml;
const code = (text: string) => `<pre><code>${e(text)}</code></pre>`;
const details = (caption: string, body: string) =>
  `<details><summary>${e(caption)}</summary>${body}</details>`;

function changedLines(before: string, after: string): string {
  const left = before.split('\n');
  const right = after.split('\n');
  let start = 0;
  while (
    start < Math.min(left.length, right.length) &&
    left[start] === right[start]
  )
    start += 1;
  let end = 0;
  while (
    end < Math.min(left.length, right.length) - start &&
    left[left.length - end - 1] === right[right.length - end - 1]
  )
    end += 1;
  const oldLines = left.slice(start, left.length - end);
  const newLines = right.slice(start, right.length - end);
  const width = newLines.length + 1;
  const cells = (oldLines.length + 1) * width;
  if (cells > 250_000)
    return '<p>実装の変更範囲が大きいため、変更前後の全文を確認してください。</p>';
  const shared = new Uint32Array(cells);
  for (let row = oldLines.length - 1; row >= 0; row -= 1) {
    for (let col = newLines.length - 1; col >= 0; col -= 1) {
      const offset = row * width + col;
      shared[offset] =
        oldLines[row] === newLines[col]
          ? (shared[offset + width + 1] ?? 0) + 1
          : Math.max(shared[offset + width] ?? 0, shared[offset + 1] ?? 0);
    }
  }

  const output: string[] = [];
  let row = 0;
  let col = 0;
  while (row < oldLines.length || col < newLines.length) {
    const oldLine = oldLines[row];
    const newLine = newLines[col];
    if (oldLine !== undefined && oldLine === newLine) {
      output.push(`  ${e(oldLine)}`);
      row += 1;
      col += 1;
    } else if (
      oldLine !== undefined &&
      (newLine === undefined ||
        (shared[(row + 1) * width + col] ?? 0) >=
          (shared[row * width + col + 1] ?? 0))
    ) {
      output.push(`<span class="removed">− ${e(oldLine)}</span>`);
      row += 1;
    } else {
      output.push(`<span class="added">+ ${e(newLine)}</span>`);
      col += 1;
    }
  }
  return `<pre aria-label="実装の変更行"><code>${output.join('\n')}</code></pre>`;
}

function context(item: ReportCase): string {
  const side = item.after ?? item.before;
  const previous = item.kind === 'changed' ? item.before : undefined;
  const renderField = (
    label: string,
    before: string | undefined,
    after: string | undefined
  ) => {
    if (before === undefined && after === undefined) return '';
    return `<dt>${label}</dt><dd>${previous && before !== after ? `<div>変更前: ${before ?? '記載なし'}</div><div>変更後: ${after ?? '記載なし'}</div>` : (after ?? '')}</dd>`;
  };
  const list = (entries: string[] | undefined) =>
    entries?.length
      ? `<ul>${entries.map((entry) => `<li>${e(entry)}</li>`).join('')}</ul>`
      : undefined;
  const purpose = renderField(
    '目的',
    previous?.purpose === undefined ? undefined : e(previous.purpose),
    side?.purpose === undefined ? undefined : e(side.purpose)
  );
  const preconditions = renderField(
    '前提条件',
    list(previous?.preconditions),
    list(side?.preconditions)
  );
  return purpose || preconditions ? `<dl>${purpose}${preconditions}</dl>` : '';
}

function implementation(item: ReportCase): string {
  const { before, after } = item;
  const content = (side: CaseSide | undefined): string => {
    if (side?.steps)
      return `<table><thead><tr><th>操作</th><th>期待結果</th></tr></thead><tbody>${side.steps.map(({ action, expected }) => `<tr><td>${e(action)}</td><td>${e(expected)}</td></tr>`).join('')}</tbody></table>`;
    return side?.code === undefined ? '' : code(side.code);
  };
  if (item.kind !== 'changed') return content(after ?? before);
  if (
    before?.code !== undefined &&
    after?.code !== undefined &&
    before.code !== after.code
  ) {
    return (
      changedLines(before.code, after.code) +
      details('変更前の実装', code(before.code)) +
      details('変更後の実装', code(after.code))
    );
  }
  if (JSON.stringify(before?.steps) !== JSON.stringify(after?.steps)) {
    return `<h4>変更前の実装・手順</h4>${content(before)}<h4>変更後の実装・手順</h4>${content(after)}`;
  }
  const current = content(after ?? before);
  return current ? details('現在の実装・手順を確認', current) : '';
}

function inputTable(item: ReportCase): string {
  const before = item.before?.inputTable;
  const after = item.after?.inputTable;
  if (before === undefined && after === undefined) return '';
  if (item.kind !== 'changed' || before === after)
    return details('入力表を確認', code(after ?? before ?? ''));
  return (
    '<h4>入力表</h4>' +
    changedLines(before ?? '', after ?? '') +
    details('変更前の入力表', code(before ?? '記載なし')) +
    details('変更後の入力表', code(after ?? '記載なし'))
  );
}

export function renderPrCaseReport(
  report: PrCaseReport,
  title: string
): string {
  const [added, changed, removed] = prCaseReportCounts(report);
  let index = 0;
  const groups = report.groups.map((group) => ({
    title: group.title,
    cases: group.cases.map((item) => ({ ...item, anchor: `case-${++index}` })),
  }));
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${e(title)}</title><style>
body{margin:2.5rem auto;max-width:64rem;padding:0 1.25rem;color:#19283c;font:1rem/1.65 system-ui,sans-serif;overflow-wrap:anywhere}
a{color:#1456a0} small,dt{color:#4b5b70} h2{border-top:1px solid #d8e0eb;padding-top:1rem} article{border-bottom:1px solid #d8e0eb;padding:1rem 0} article:target{background:#f3f7fc} pre{background:#f1f4f8;padding:1rem;overflow:auto} .removed{background:#ffe3e3}.added{background:#dcfce7} td,th{padding:.3rem .7rem;border-bottom:1px solid #d8e0eb} summary{cursor:pointer} dd{margin-left:0;white-space:pre-wrap}
</style></head><body><main><h1>${e(title)}</h1>
<p>追加 <strong>${added}</strong> · 変更 <strong>${changed}</strong> · 削除 <strong>${removed}</strong></p>
<p><code>${e(report.base.slice(0, 12))}</code> → <code>${e(report.head.slice(0, 12))}</code></p>
<h2 id="cases">変更されたケース</h2>
${groups.length ? groups.map((group) => `<h3>${e(group.title)}</h3><ul>${group.cases.map((item) => `<li><a href="#${item.anchor}">${e(item.title)}</a> <small>${labels[item.kind]}${item.labels.length ? ' · ' + e(item.labels.join('、')) : ''}</small></li>`).join('')}</ul>`).join('') : '<p>ケースの変更はありません。</p>'}
${groups.length ? '<h2>ケースの詳細</h2>' : ''}
${groups
  .flatMap((group) => group.cases)
  .map(
    (
      item
    ) => `<article id="${item.anchor}"><h3>${e(item.title)}</h3><p><code>${e(item.id)}</code> · ${labels[item.kind]}</p>
${context(item)}${
      item.fields.some(
        (field) => field.field !== 'purpose' && field.field !== 'preconditions'
      )
        ? `<dl>${item.fields
            .filter(
              (field) =>
                field.field !== 'purpose' && field.field !== 'preconditions'
            )
            .map(
              (field) =>
                `<dt>${e(field.label)}</dt><dd>${e(field.before)} → ${e(field.after)}</dd>`
            )
            .join('')}</dl>`
        : ''
    }
${inputTable(item)}${implementation(item)}<a href="#cases">ケース一覧へ戻る</a></article>`
  )
  .join('')}
</main></body></html>\n`;
}
