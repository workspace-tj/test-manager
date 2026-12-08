import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { checkProject } from './catalog.js';
import { createReleaseCatalogSnapshot, parseReleaseCatalogSnapshot } from './release-catalog.js';

it('Node.jsとESLintのケースを設定から読み込み、リリース用のカタログにも残す', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'test-manager-extra-runners-'));
  await writeFile(path.join(root, 'test-manager.yaml'), `version: 1
idPattern: '^[a-zA-Z0-9-]+$'
discovery:
  documents: ['feature.md']
  sources:
    unit:
      node-test: ['native.test.mjs']
      rule-tester: ['rule.test.ts']
documents:
  kinds:
    feature:
      description: 機能
      parent: { required: false, targetKinds: [] }
case:
  fields:
    belongsTo:
      type: reference
      targetKinds: [feature]
      placement: classification
      required: true
`);
  await writeFile(path.join(root, 'feature.md'), '---\nid: feature\nkind: feature\ntitle: 機能\n---\n');
  await writeFile(path.join(root, 'native.test.mjs'), `import test from 'node:test';
/**
 * @case
 * belongsTo: feature
 */
test('結果を返す', { meta: { caseId: 'NODE-U-0001' } }, () => {});`);
  await writeFile(path.join(root, 'rule.test.ts'), `import { RuleTester } from '@typescript-eslint/rule-tester';
new RuleTester({}).run('rule', rule, { valid: [
  /**
   * @case
   * belongsTo: feature
   */
  { name: '[RULE-U-0001] 警告を返さない', code: 'allowed' },
], invalid: [] });`);
  const checked = await checkProject(path.join(root, 'test-manager.yaml'));
  if (!checked.ok) throw new Error(JSON.stringify(checked.diagnostics));
  expect(checked.catalog.cases.map((item) => item.source).sort()).toEqual(['node-test', 'rule-tester']);
  const snapshot = createReleaseCatalogSnapshot(checked.catalog, 'a'.repeat(40));
  const read = parseReleaseCatalogSnapshot(JSON.parse(JSON.stringify(snapshot)));
  expect(read.success).toBe(true);
  expect(snapshot.cases.map((item) => item.id).sort()).toEqual(['NODE-U-0001', 'RULE-U-0001']);
});
