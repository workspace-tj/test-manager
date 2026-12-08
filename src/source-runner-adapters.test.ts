import { parse } from '@babel/parser';
import traverseModule from '@babel/traverse';
import type { NodePath } from '@babel/traverse';
import * as t from '@babel/types';
import { describe, expect, it } from 'vitest';
import { runnerSourceAdapter } from './source-runner-adapters.js';

const firstCall = (source: string): NodePath<t.CallExpression> => {
  const ast = parse(source, { sourceType: 'module', plugins: ['typescript'] });
  let result: NodePath<t.CallExpression> | undefined;
  traverseModule(ast, {
    CallExpression(callPath) {
      result ??= callPath;
    },
  });
  if (!result) throw new Error('fixture must contain a call expression');
  return result;
};

describe('runner source adapters', () => {
  it.each([
    {
      kind: 'vitest' as const,
      source: "import { test } from 'vitest'; test('case', { meta: { caseId: 'CASE-101' } }, () => {});",
      expectedId: 'CASE-101',
    },
    {
      kind: 'playwright' as const,
      source: "import { test } from '@playwright/test'; test('case', { annotation: { type: 'case-id', description: 'CASE-101' } }, () => {});",
      expectedId: 'CASE-101',
    },
  ])('isolates $kind metadata behind one runner-neutral contract', ({ kind, source, expectedId }) => {
    const callPath = firstCall(source);
    const adapter = runnerSourceAdapter(kind);

    expect(adapter.declaration(callPath, (specifier) => specifier === adapter.defaultModule)).toEqual({ name: 'test' });
    expect(adapter.extractCaseId(callPath.node)).toEqual({ id: expectedId, invalidMultiplicity: false });
    expect(adapter.status('test')).toBe('active');
  });
});


describe('Node.js のテスト宣言', () => {
  it.each([
    "import { test } from 'node:test';",
    "import test from 'node:test';",
    "import { it as verify } from 'node:test';",
  ])('%s: ケースIDを持つテストを読み取る', (statement) => {
    const name = statement.includes('verify') ? 'verify' : 'test';
    const callPath = firstCall(`${statement} ${name}('case', { meta: { caseId: 'NODE-U-0001' } }, () => {});`);
    const adapter = runnerSourceAdapter('node-test');
    expect(adapter.declaration(callPath, (module) => module === 'node:test')).toEqual({ name });
    expect(adapter.extractCaseId(callPath.node)).toEqual({ id: 'NODE-U-0001', invalidMultiplicity: false });
  });

  it('Vitestの宣言をNode.jsのテストとして登録しない', () => {
    const callPath = firstCall("import { test } from 'vitest'; test('case', () => {});");
    const adapter = runnerSourceAdapter('node-test');
    expect(adapter.declaration(callPath, (module) => module === 'node:test')).toEqual({});
  });

  it.each([
    { options: '{ skip: true }', expected: 'skip' },
    { options: '{ todo: true }', expected: 'todo' },
    { options: '{ skip: false }', expected: 'active' },
  ])('$options: 実行を止める指定を保持する', ({ options, expected }) => {
    const callPath = firstCall(`import { test } from 'node:test'; test('case', ${options}, () => {});`);
    expect(runnerSourceAdapter('node-test').status('test', callPath.node)).toBe(expected);
  });
});

describe('名前付きフィクスチャと条件付きの宣言', () => {
  it('明示したフィクスチャのexportだけをテスト宣言として認識する', () => {
    const callPath = firstCall("import { nenchoFinalizeTest as test } from './fixtures'; test('case', { annotation: { type: 'case-id', description: 'CASE-101' } }, () => {});");
    const adapter = runnerSourceAdapter('playwright');
    expect(adapter.declaration(callPath, (module) => module === './fixtures')).toEqual({});
    expect(adapter.declaration(callPath, (module) => module === './fixtures', ['nenchoFinalizeTest'])).toEqual({ name: 'test' });
    expect(adapter.declaration(callPath, () => false, ['nenchoFinalizeTest'])).toEqual({});
  });

  it.each([
    { declaration: 'test.skipIf(false)', expectedStatus: 'active', expectedName: 'test.skipIf' },
    { declaration: 'test.skipIf(true)', expectedStatus: 'skip', expectedName: 'test.skipIf' },
    { declaration: 'test.runIf(false)', expectedStatus: 'skip', expectedName: 'test.runIf' },
    { declaration: 'test.runIf(true)', expectedStatus: 'active', expectedName: 'test.runIf' },
    { declaration: 'test.skipIf(flag).each([1, 2])', expectedStatus: 'active', expectedName: 'test.skipIf.each' },
  ])('$declaration: 条件を持つ宣言を取りこぼさず、固定の実行条件を保持する', ({ declaration, expectedStatus, expectedName }) => {
    const callPath = firstCall(`import { test } from 'vitest'; ${declaration}('case', { meta: { caseId: 'CASE-101' } }, () => {});`);
    const adapter = runnerSourceAdapter('vitest');
    const result = adapter.declaration(callPath, (module) => module === 'vitest');
    expect(result.name).toBe(expectedName);
    if (expectedName.endsWith('.each')) expect(result.parameters).toEqual([1, 2]);
    expect(adapter.extractCaseId(callPath.node).id).toBe('CASE-101');
    expect(adapter.status(expectedName, callPath.node)).toBe(expectedStatus);
  });
});
