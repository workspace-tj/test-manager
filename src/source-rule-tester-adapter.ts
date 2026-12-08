import traverse from '@babel/traverse';
import type { NodePath } from '@babel/traverse';
import * as t from '@babel/types';
import type { Diagnostic } from './model.js';
import { diagnostic } from './diagnostics.js';
import { objectProperty } from './source-ast.js';

export type RuleTesterCase = Readonly<{ entry: t.ObjectExpression; category: 'valid' | 'invalid' }>;

const isRuleTester = (expression: t.Expression | t.Super, callPath: NodePath<t.CallExpression>): boolean => {
  const initializer = t.isIdentifier(expression) ? callPath.scope.getBinding(expression.name)?.path : undefined;
  const value = initializer?.isVariableDeclarator() ? initializer.node.init : expression;
  if (!t.isNewExpression(value) || !t.isIdentifier(value.callee)) return false;
  const binding = callPath.scope.getBinding(value.callee.name)?.path;
  if (!binding?.isImportSpecifier()) return false;
  const imported = binding.node.imported;
  const name = t.isIdentifier(imported) ? imported.name : imported.value;
  return name === 'RuleTester' && binding.parentPath.isImportDeclaration() && ['@typescript-eslint/rule-tester', 'oxlint/plugins-dev', 'eslint'].includes(binding.parentPath.node.source.value);
};

export const ruleTesterCases = (ast: t.File, file: string): Readonly<{ cases: ReadonlyArray<RuleTesterCase>; diagnostics: ReadonlyArray<Diagnostic> }> => {
  const cases: RuleTesterCase[] = [];
  const diagnostics: Diagnostic[] = [];
  traverse(ast, {
    CallExpression(callPath) {
      const call = callPath.node;
      if (!t.isMemberExpression(call.callee) || call.callee.computed || !t.isIdentifier(call.callee.property, { name: 'run' }) || !isRuleTester(call.callee.object, callPath)) return;
      const tests = call.arguments[2];
      if (!t.isObjectExpression(tests)) {
        diagnostics.push(diagnostic('TM230', file, 'RuleTester', 'RuleTester cases must use an explicit valid/invalid table', call.loc?.start.line ?? 1));
        return;
      }
      for (const category of ['valid', 'invalid'] as const) {
        const table = objectProperty(tests, category)?.value;
        if (table === undefined) continue;
        if (!t.isArrayExpression(table)) {
          diagnostics.push(diagnostic('TM230', file, category, 'RuleTester case table must be an array literal', table.loc?.start.line ?? 1));
          continue;
        }
        for (const entry of table.elements) {
          if (!t.isObjectExpression(entry)) diagnostics.push(diagnostic('TM230', file, category, 'RuleTester case must be an object with a [CASE-ID] name', entry?.loc?.start.line ?? table.loc?.start.line ?? 1));
          else cases.push({ entry, category });
        }
      }
    },
  });
  return { cases, diagnostics };
};
