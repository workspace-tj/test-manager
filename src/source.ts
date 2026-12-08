import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse, type ParserPlugin } from '@babel/parser';
import traverseModule from '@babel/traverse';
import * as t from '@babel/types';
import type { NodePath } from '@babel/traverse';
import { caseIdSchema } from './ids.js';
import { createCaseFieldParser, partitionCaseFields } from './case-fields.js';
import type { Diagnostic, KnowledgeDocument, Location, ManagedCase, ProjectRules, SourceKind } from './model.js';
import { diagnostic, location } from './diagnostics.js';
import { ambiguousObject, objectProperty, stringValue } from './source-ast.js';
import { runnerSourceAdapter, type RunnerModuleMatcher } from './source-runner-adapters.js';
import { collectPlaywrightTags, fieldsFromTags, tagFieldNames } from './playwright-tags.js';
import { ruleTesterCases } from './source-rule-tester-adapter.js';
import { storybookDeclarations } from './source-storybook-adapter.js';
import { isRecord, parseStrictYaml, unknownKeys } from './yaml.js';

type Comment = t.CommentBlock | t.CommentLine;

const traverse = traverseModule;

const commentLines = (comment: Comment): ReadonlyArray<string> => comment.value
  .split(/\r?\n/u)
  .map((line) => line.replace(/^\s*\* ?/u, ''));

const markerYaml = (
  comment: Comment | undefined,
  marker: '@case' | '@case-doc',
  file: string,
  allowedKeys: ReadonlyArray<string>,
  placementCode: 'TM207' | 'TM208',
): Readonly<{ found: boolean; value?: Record<string, unknown>; location?: Location; fieldLocations?: Readonly<Record<string, Location>>; diagnostics: ReadonlyArray<Diagnostic> }> => {
  if (!comment) return { found: false, diagnostics: [] };
  const lines = commentLines(comment);
  const markerIndex = lines.findIndex((line) => line.trim().length > 0);
  if (markerIndex < 0 || lines[markerIndex]?.trim() !== marker) return { found: false, diagnostics: [] };
  const markerLine = (comment.loc?.start.line ?? 1) + markerIndex;
  const markerLocation = location(file, markerLine, 1);
  const yamlSource = lines.slice(markerIndex + 1).join('\n').trimEnd();
  const parsed = parseStrictYaml(yamlSource, file);
  if (parsed.diagnostics.length > 0) {
    return {
      found: true,
      location: markerLocation,
      diagnostics: parsed.diagnostics.map((item) => ({ ...item, location: location(file, markerLine + item.location.line, item.location.column) })),
    };
  }
  if (!isRecord(parsed.value)) return { found: true, location: markerLocation, diagnostics: [diagnostic('TM201', file, marker, 'comment body must be a YAML mapping', markerLine)] };
  const [unknownKey] = unknownKeys(parsed.value, allowedKeys);
  if (unknownKey !== undefined) {
    return {
      found: true,
      location: markerLocation,
      diagnostics: [diagnostic(placementCode, file, unknownKey, `${unknownKey} is not allowed in ${marker}`, markerLine + parsed.lineAt([unknownKey]))],
    };
  }
  const fieldLocations = Object.fromEntries(Object.keys(parsed.value).map((key) => [key, location(file, markerLine + parsed.lineAt([key]), 1)]));
  return { found: true, value: parsed.value, location: markerLocation, fieldLocations, diagnostics: [] };
};

const immediateComment = (node: t.Node): Comment | undefined => {
  const comments = node.leadingComments;
  const comment = comments?.[comments.length - 1];
  if (!comment?.loc || !node.loc || comment.loc.end.line + 1 !== node.loc.start.line) return undefined;
  return comment;
};

// `@case-ignore <reason>` keeps a test out of management (setup-only tests, fixture checks); the reason says why.
const ignoreMarker = (comment: Comment | undefined): Readonly<{ found: boolean; reason?: string; line?: number }> => {
  if (!comment) return { found: false };
  const lines = commentLines(comment);
  const index = lines.findIndex((line) => line.trim().length > 0);
  const match = index < 0 ? null : /^@case-ignore(?:\s+(.*))?$/u.exec(lines[index]?.trim() ?? '');
  if (!match) return { found: false };
  const reason = [match[1] ?? '', ...lines.slice(index + 1)].join(' ').trim();
  return { found: true, ...(reason ? { reason } : {}), line: (comment.loc?.start.line ?? 1) + index };
};

const hasLegacyStoryId = (story: t.ObjectExpression): boolean => {
  const parameters = objectProperty(story, 'parameters')?.value;
  if (!t.isObjectExpression(parameters)) return false;
  const manager = objectProperty(parameters, 'testManager')?.value;
  return t.isObjectExpression(manager) && (objectProperty(manager, 'caseId') !== undefined || objectProperty(manager, 'caseIds') !== undefined);
};

const firstBodyComment = (call: t.CallExpression): Comment | undefined => {
  const callback = call.arguments.find((argument) => t.isArrowFunctionExpression(argument) || t.isFunctionExpression(argument));
  if (!callback || !t.isBlockStatement(callback.body)) return undefined;
  const first = callback.body.body[0];
  if (!first) return callback.body.innerComments?.[0];
  // The @case-doc block may be followed by ordinary line comments (`// why: ...`) before the first statement,
  // so look through the comments stacked directly above it, not only the nearest one.
  const comments = first.leadingComments ?? [];
  let above = first.loc?.start.line;
  for (let index = comments.length - 1; index >= 0; index -= 1) {
    const comment = comments[index];
    if (!comment?.loc || above === undefined || comment.loc.end.line + 1 !== above) break;
    if (/^\*?\s*(?:\*\s*)?@case-doc\b/u.test(comment.value.trimStart())) return comment;
    above = comment.loc.start.line;
  }
  return immediateComment(first);
};

const parseSource = (source: string, file: string): Readonly<{ ast?: t.File; diagnostics: ReadonlyArray<Diagnostic> }> => {
  try {
    // TypeScript files cannot contain JSX, and there `<T>(x) => x` is a generic arrow function rather than an element.
    const plugins: ParserPlugin[] = /\.[cm]?ts$/u.test(file) ? ['typescript'] : ['typescript', 'jsx'];
    return { ast: parse(source, { sourceType: 'module', plugins, errorRecovery: false }), diagnostics: [] };
  } catch (error) {
    const at = isRecord(error) && isRecord(error.loc) ? error.loc : undefined;
    return { diagnostics: [diagnostic('TM200', file, 'source', String(error), typeof at?.line === 'number' ? at.line : 1, typeof at?.column === 'number' ? at.column + 1 : 1)] };
  }
};

// The runner's own module always counts. Configured entries match a bare specifier exactly, or a relative import
// resolved to a project-relative path without extension, e.g. `apps/**/__e2e__/fixtures` for `import { test } from './fixtures'`.
const runnerModuleMatcher = (defaultModule: string, configured: ReadonlyArray<string>, file: string): RunnerModuleMatcher => (specifier) => {
  if (specifier === defaultModule || configured.includes(specifier)) return true;
  if (!specifier.startsWith('.')) return false;
  const resolved = path.posix.join(path.posix.dirname(file.split(path.sep).join('/')), specifier.replace(/[?#].*$/u, ''))
    .replace(/\.[cm]?[jt]sx?$/u, '')
    .replace(/\/index$/u, '');
  return configured.some((pattern) => path.matchesGlob(resolved, pattern));
};

const markerFieldLocations = (marker: Readonly<{ fieldLocations?: Readonly<Record<string, Location>> }>): Readonly<Record<string, Location>> => marker.fieldLocations ?? {};

const sourceImplementation = (source: string, node: t.Node | undefined, detailComment: Comment | undefined): { implementation?: string } => {
  if (node?.start == null || node.end == null) return {};
  const withoutDetails = detailComment?.start != null && detailComment.end != null &&
    detailComment.start >= node.start && detailComment.end <= node.end;
  const implementation = withoutDetails
    ? source.slice(node.start, detailComment.start).trimEnd() + source.slice(detailComment.end, node.end)
    : source.slice(node.start, node.end);
  return { implementation: implementation.replace(/\r\n?/gu, '\n') };
};

export const readTestSource = async (
  file: string,
  projectRoot: string,
  kind: SourceKind,
  layer: string,
  rules: ProjectRules,
  documents: ReadonlyArray<KnowledgeDocument>,
  includeImplementation = false,
): Promise<Readonly<{ cases: ReadonlyArray<ManagedCase>; diagnostics: ReadonlyArray<Diagnostic> }>> => {
  const relative = path.relative(projectRoot, file);
  const source = await readFile(file, 'utf8');
  const sourceLines = source.split(/\r?\n/u);
  const parsed = parseSource(source, relative);
  if (!parsed.ast) return { cases: [], diagnostics: parsed.diagnostics };
  const idSchema = caseIdSchema(new RegExp(rules.idPattern));
  const parseFields = createCaseFieldParser({ source: kind, layer }, rules.case.fields, documents, new RegExp(rules.idPattern));
  const cases: ManagedCase[] = [];
  const diagnostics: Diagnostic[] = [...parsed.diagnostics];
  if (kind === 'rule-tester') {
    const found = ruleTesterCases(parsed.ast, relative);
    diagnostics.push(...found.diagnostics);
    const classificationKeys = Object.entries(rules.case.fields).filter(([, rule]) => rule.placement === 'classification').map(([key]) => key);
    const detailKeys = Object.entries(rules.case.fields).filter(([, rule]) => rule.placement === 'detail').map(([key]) => key);
    for (const { entry } of found.cases) {
      const line = entry.loc?.start.line ?? 1;
      const before = markerYaml(immediateComment(entry), '@case', relative, classificationKeys, 'TM207');
      diagnostics.push(...before.diagnostics);
      if (!before.found) diagnostics.push(diagnostic('TM204', relative, 'RuleTester', 'managed RuleTester case requires an immediately preceding @case comment', line));
      const nameProperty = objectProperty(entry, 'name');
      const name = stringValue(nameProperty?.value);
      const match = name ? /^\[([^\]]+)\]\s+(.+)$/u.exec(name) : undefined;
      if (!match) {
        diagnostics.push(diagnostic('TM231', relative, 'name', 'RuleTester case name must begin with [CASE-ID] followed by a display name', line));
        continue;
      }
      const id = idSchema.safeParse(match[1]);
      if (!id.success) {
        diagnostics.push(diagnostic('TM232', relative, match[1] ?? 'name', 'RuleTester case ID does not match idPattern', line));
        continue;
      }
      const detailComment = nameProperty ? immediateComment(nameProperty) : undefined;
      const details = markerYaml(detailComment, '@case-doc', relative, detailKeys, 'TM208');
      diagnostics.push(...details.diagnostics);
      if (!before.value || (details.found && !details.value)) continue;
      const fields = parseFields({ ...before.value, ...details.value }, relative, before.location, { ...markerFieldLocations(before), ...markerFieldLocations(details) });
      if (!fields.ok) { diagnostics.push(...fields.diagnostics); continue; }
      const separated = partitionCaseFields(fields.fields, rules.case.fields);
      const skip = objectProperty(entry, 'skip')?.value;
      cases.push({ id: id.data, title: match[2] ?? '', source: 'rule-tester', status: t.isBooleanLiteral(skip, { value: true }) ? 'skip' : 'active', layer, fields: separated.classification, details: separated.details, location: location(relative, line), snippet: sourceLines.slice(line - 1, entry.loc?.end.line ?? line).join('\n'), ...(includeImplementation ? sourceImplementation(source, entry, details.found ? detailComment : undefined) : {}) });
    }
  } else if (kind !== 'storybook') {
    const adapter = runnerSourceAdapter(kind);
    const isRunnerModule = runnerModuleMatcher(adapter.defaultModule, rules.runners?.[kind]?.testModules ?? [], relative);
    const detailKeys = Object.entries(rules.case.fields).filter(([, rule]) => rule.placement === 'detail').map(([key]) => key);
    const classificationKeys = Object.entries(rules.case.fields).filter(([, rule]) => rule.placement === 'classification').map(([key]) => key);
    const reasonlessMarkers = new Set<number>();
    traverse(parsed.ast, {
      CallExpression(callPath: NodePath<t.CallExpression>) {
        const call = callPath.node;
        const shape = adapter.declaration(callPath, isRunnerModule, rules.runners?.[kind]?.testExports);
        if (!shape.name) {
          const statement = t.isExpressionStatement(callPath.parent) ? callPath.parent : undefined;
          const unsupported = statement ? markerYaml(immediateComment(statement), '@case', relative, Object.keys(rules.case.fields), 'TM207') : { found: false };
          if (unsupported.found) diagnostics.push(diagnostic('TM203', relative, 'declaration', 'marked declaration uses an unsupported runner syntax or wrapper', call.loc?.start.line ?? 1));
          return;
        }
        const commentNode = t.isExpressionStatement(callPath.parent) ? callPath.parent : call;
        const line = call.loc?.start.line ?? 1;
        // A marker on an enclosing statement (a describe, a loop, a forEach call) leaves out every test inside it.
        const enclosing: t.Node[] = [commentNode];
        callPath.findParent((parent) => {
          if (parent.isStatement()) enclosing.push(parent.node);
          return false;
        });
        const ignored = enclosing.map((node) => ignoreMarker(immediateComment(node))).find((marker) => marker.found);
        if (ignored) {
          const markerLine = ignored.line ?? line;
          if (!ignored.reason && !reasonlessMarkers.has(markerLine)) {
            reasonlessMarkers.add(markerLine);
            diagnostics.push(diagnostic('TM214', relative, 'declaration', '@case-ignore needs a reason, e.g. `@case-ignore fixture check only`', markerLine));
          }
          // A test that also carries @case was meant to be managed, so dropping it quietly would hide it.
          if (markerYaml(immediateComment(commentNode), '@case', relative, Object.keys(rules.case.fields), 'TM207').found) {
            diagnostics.push(diagnostic('TM215', relative, 'declaration', 'test marked @case is inside a @case-ignore block', line));
          }
          return;
        }
        const title = stringValue(call.arguments[0]);
        if (!title) {
          diagnostics.push(diagnostic('TM202', relative, 'title', 'managed test title must be a static string', line));
          return;
        }
        // A table that cannot be read as values is kept as its source text, so the case still lists what it varies.
        const parametersSource = shape.dynamicEach && shape.tableRange ? source.slice(shape.tableRange.start, shape.tableRange.end).replace(/\r\n?/gu, '\n') : undefined;
        if (shape.dynamicEach && parametersSource === undefined) diagnostics.push(diagnostic('TM203', relative, title, 'each table could not be located', line));
        const before = markerYaml(immediateComment(commentNode), '@case', relative, classificationKeys, 'TM207');
        diagnostics.push(...before.diagnostics);
        if (!before.found) diagnostics.push(diagnostic('TM204', relative, title, 'managed test requires an immediately preceding @case comment', line));
        const detailComment = firstBodyComment(call);
        const details = markerYaml(detailComment, '@case-doc', relative, detailKeys, 'TM208');
        diagnostics.push(...details.diagnostics);
        const extractedId = adapter.extractCaseId(call);
        const rawId = extractedId.id;
        if (extractedId.invalidMultiplicity) diagnostics.push(diagnostic('TM209', relative, title, 'a declaration must contain exactly one current case ID field', line));
        if (extractedId.unsupportedShape) diagnostics.push(diagnostic('TM210', relative, title, 'case ID metadata must not use spreads or computed properties', line));
        if (!rawId) diagnostics.push(diagnostic('TM205', relative, title, adapter.idRequirement, line));
        const id = idSchema.safeParse(rawId);
        if (rawId && !id.success) diagnostics.push(diagnostic('TM206', relative, rawId, 'case ID does not match idPattern', line));
        let tagged: Readonly<Record<string, string>> = {};
        let tagProblem = false;
        if (kind === 'playwright' && tagFieldNames(rules.case.fields).length > 0) {
          const collected = collectPlaywrightTags(callPath, shape.name);
          if (collected.dynamic) diagnostics.push(diagnostic('TM211', relative, title, 'tags must be static strings so tag fields can be read', line));
          const fromTags = fieldsFromTags(collected.levels, rules.case.fields);
          for (const conflict of fromTags.conflicts) diagnostics.push(diagnostic('TM212', relative, title, `tags set ${conflict.field} to several values: ${conflict.values.join(', ')}`, line));
          for (const name of tagFieldNames(rules.case.fields)) if (before.value && name in before.value) {
            diagnostics.push(diagnostic('TM213', relative, title, `${name} must be written as a Playwright tag, not in @case`, line));
          }
          tagProblem = collected.dynamic || fromTags.conflicts.length > 0 || tagFieldNames(rules.case.fields).some((name) => before.value !== undefined && name in before.value);
          tagged = fromTags.values;
        }
        if (!before.value || (details.found && !details.value) || !id.success || (shape.dynamicEach && parametersSource === undefined) || extractedId.invalidMultiplicity || extractedId.unsupportedShape || tagProblem) return;
        const fields = parseFields({ ...before.value, ...tagged, ...details.value }, relative, before.location, { ...markerFieldLocations(before), ...markerFieldLocations(details) });
        if (!fields.ok) {
          diagnostics.push(...fields.diagnostics);
          return;
        }
        const endLine = call.loc?.end.line ?? line;
        const separated = partitionCaseFields(fields.fields, rules.case.fields);
        const callback = includeImplementation ? call.arguments.find((argument) => t.isArrowFunctionExpression(argument) || t.isFunctionExpression(argument)) : undefined;
        const base = { id: id.data, title, layer, fields: separated.classification, details: separated.details, location: location(relative, line), snippet: sourceLines.slice(line - 1, endLine).join('\n'), ...sourceImplementation(source, callback, details.found ? detailComment : undefined) };
        if (kind === 'vitest') cases.push({ ...base, source: 'vitest', status: runnerSourceAdapter('vitest').status(shape.name, call), ...(shape.parameters ? { parameters: shape.parameters } : {}), ...(parametersSource !== undefined ? { parametersSource } : {}) });
        else if (kind === 'node-test') cases.push({ ...base, source: 'node-test', status: runnerSourceAdapter('node-test').status(shape.name, call) });
        else cases.push({ ...base, source: 'playwright', status: runnerSourceAdapter('playwright').status(shape.name) });
      },
    });
  } else {
    const detailKeys = Object.entries(rules.case.fields).filter(([, rule]) => rule.placement === 'detail').map(([key]) => key);
    const classificationKeys = Object.entries(rules.case.fields).filter(([, rule]) => rule.placement === 'classification').map(([key]) => key);
    for (const { exportNode, declaration, variable } of storybookDeclarations(parsed.ast)) {
          if (!t.isIdentifier(variable.id)) continue;
          if (!t.isObjectExpression(variable.init)) {
            const marker = markerYaml(immediateComment(exportNode) ?? immediateComment(declaration), '@case', relative, Object.keys(rules.case.fields), 'TM207');
            if (marker.found) diagnostics.push(diagnostic('TM222', relative, variable.id.name, 'marked Story must use an object literal', variable.loc?.start.line ?? 1));
            continue;
          }
          const before = markerYaml(immediateComment(exportNode) ?? immediateComment(declaration), '@case', relative, classificationKeys, 'TM207');
          const nameProperty = objectProperty(variable.init, 'name');
          const rawName = stringValue(nameProperty?.value);
          if (!rawName) {
            if (!before.found) continue;
            diagnostics.push(...before.diagnostics);
            diagnostics.push(diagnostic('TM220', relative, variable.id.name, 'managed Story must have an explicit static name with [CASE-ID] prefix', variable.loc?.start.line ?? 1));
            continue;
          }
          const nameMatch = /^\[([^\]]+)\]\s+(.+)$/u.exec(rawName);
          if (!nameMatch) {
            if (!before.found) continue;
            diagnostics.push(diagnostic('TM221', relative, variable.id.name, 'Story name must begin with [CASE-ID] followed by a display name', variable.loc?.start.line ?? 1));
            continue;
          }
          diagnostics.push(...before.diagnostics);
          const ambiguous = ambiguousObject(variable.init);
          if (ambiguous) diagnostics.push(diagnostic('TM223', relative, variable.id.name, 'Story object must not use spreads, computed properties, or duplicate keys', variable.loc?.start.line ?? 1));
          if (hasLegacyStoryId(variable.init)) diagnostics.push(diagnostic('TM209', relative, variable.id.name, 'Story case ID must appear only in the name prefix', variable.loc?.start.line ?? 1));
          if (!before.found) diagnostics.push(diagnostic('TM204', relative, rawName, 'managed Story requires an immediately preceding @case comment', variable.loc?.start.line ?? 1));
          const firstProperty = variable.init.properties.find((property) => t.isObjectProperty(property));
          const detailComment = firstProperty ? immediateComment(firstProperty) : undefined;
          const details = markerYaml(detailComment, '@case-doc', relative, detailKeys, 'TM208');
          diagnostics.push(...details.diagnostics);
          const rawId = nameMatch[1] ?? '';
          const id = idSchema.safeParse(rawId);
          if (!id.success) diagnostics.push(diagnostic('TM206', relative, rawId, 'case ID does not match idPattern', variable.loc?.start.line ?? 1));
          if (!before.value || (details.found && !details.value) || !id.success || hasLegacyStoryId(variable.init) || ambiguous) continue;
          const fields = parseFields({ ...before.value, ...details.value }, relative, before.location, { ...markerFieldLocations(before), ...markerFieldLocations(details) });
          if (!fields.ok) {
            diagnostics.push(...fields.diagnostics);
            continue;
          }
          const tags = objectProperty(variable.init, 'tags')?.value;
          const skipped = t.isArrayExpression(tags) && tags.elements.some((tag) => stringValue(tag) === 'skip-test');
          const separated = partitionCaseFields(fields.fields, rules.case.fields);
          cases.push({ id: id.data, title: nameMatch[2] ?? rawName, layer, source: 'storybook', status: skipped ? 'skip' : 'active', fields: separated.classification, details: separated.details, location: location(relative, variable.loc?.start.line ?? 1), snippet: sourceLines.slice((variable.loc?.start.line ?? 1) - 1, variable.loc?.end.line ?? variable.loc?.start.line ?? 1).join('\n'), ...(includeImplementation ? sourceImplementation(source, variable.init, details.found ? detailComment : undefined) : {}) });
    }
  }
  return { cases, diagnostics };
};
