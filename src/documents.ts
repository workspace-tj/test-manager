import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { documentIdSchema } from './ids.js';
import type { Diagnostic, KnowledgeDocument, ProjectRules } from './model.js';
import { diagnostic, location } from './diagnostics.js';
import { parseStrictYaml } from './yaml.js';

type DocumentsResult = Readonly<{ documents: ReadonlyArray<KnowledgeDocument>; diagnostics: ReadonlyArray<Diagnostic> }>;

const documentSchema = (rules: ProjectRules) => {
  const id = documentIdSchema(new RegExp(rules.idPattern));
  return z.strictObject({
    id,
    kind: z.string().refine((kind) => rules.documents.kinds[kind] !== undefined, 'must name a configured document kind'),
    title: z.string().min(1),
    parent: id.optional(),
    refs: z.array(id).refine((items) => new Set(items).size === items.length, 'must contain unique document IDs').optional(),
  });
};

// Not exported: the schema is private to this module, so its type stays private with it.
type DocumentFields = z.infer<ReturnType<typeof documentSchema>>;

// `base` is where the validated value sits in the YAML: the root of a frontmatter, or one item of a list.
const schemaDiagnostics = (
  error: z.ZodError,
  file: string,
  base: ReadonlyArray<PropertyKey>,
  rootSubject: string,
  lineAt: (path: ReadonlyArray<PropertyKey>) => number,
): ReadonlyArray<Diagnostic> => {
  const codes: Readonly<Record<string, string>> = { id: 'TM103', kind: 'TM104', title: 'TM105', parent: 'TM106', refs: 'TM107' };
  return error.issues.map((item) => {
    const code = item.code === 'unrecognized_keys' ? 'TM102' : codes[String(item.path[0])] ?? 'TM101';
    const unknownKey = item.code === 'unrecognized_keys' ? item.keys[0] : undefined;
    const diagnosticPath = [...base, ...item.path, ...(unknownKey ? [unknownKey] : [])];
    return diagnostic(code, file, diagnosticPath.map(String).join('.') || rootSubject, item.message, lineAt(diagnosticPath));
  });
};

const knowledgeDocument = (
  data: DocumentFields,
  source: Pick<KnowledgeDocument, 'format' | 'body' | 'location'>,
  fieldLine: (field: string) => number,
): KnowledgeDocument => ({
  id: data.id,
  kind: data.kind,
  title: data.title,
  ...(data.parent ? { parent: data.parent } : {}),
  ...(data.refs ? { refs: data.refs } : {}),
  ...source,
  fieldLocations: Object.fromEntries(['id', 'kind', 'title', 'parent', 'refs'].map((field) => [field, location(source.location.file, fieldLine(field), 1)])),
});

export const readKnowledgeDocument = async (
  file: string,
  projectRoot: string,
  rules: ProjectRules,
): Promise<DocumentsResult> => {
  const relative = path.relative(projectRoot, file);
  const source = await readFile(file, 'utf8');
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/u.exec(source);
  if (!match) return { documents: [], diagnostics: [diagnostic('TM100', relative, 'frontmatter', 'Markdown must begin with one YAML frontmatter block')] };
  const parsed = parseStrictYaml(match[1] ?? '', relative);
  if (parsed.diagnostics.length > 0) return { documents: [], diagnostics: parsed.diagnostics.map((item) => ({ ...item, location: location(relative, item.location.line + 1, item.location.column) })) };
  const lineAt = (yamlPath: ReadonlyArray<PropertyKey>) => parsed.lineAt(yamlPath, 1);
  const result = documentSchema(rules).safeParse(parsed.value);
  if (!result.success) return { documents: [], diagnostics: schemaDiagnostics(result.error, relative, [], 'frontmatter', lineAt) };
  const document = knowledgeDocument(result.data, { format: 'markdown', body: match[2] ?? '', location: location(relative) }, (field) => lineAt([field]));
  return { documents: [document], diagnostics: [] };
};

export const readKnowledgeDocumentList = async (
  file: string,
  projectRoot: string,
  rules: ProjectRules,
): Promise<DocumentsResult> => {
  const relative = path.relative(projectRoot, file);
  const parsed = parseStrictYaml(await readFile(file, 'utf8'), relative);
  if (parsed.diagnostics.length > 0) return { documents: [], diagnostics: parsed.diagnostics };
  const lineAt = (yamlPath: ReadonlyArray<PropertyKey>) => parsed.lineAt(yamlPath);
  const list = z.strictObject({ documents: z.array(z.unknown()) }).safeParse(parsed.value);
  const diagnostics: Diagnostic[] = list.success ? [] : [...schemaDiagnostics(list.error, relative, [], 'documents', lineAt)];
  // Items are read even when the file has an unknown key, so that one mistake does not also report every reference to them as missing.
  const items = z.object({ documents: z.array(z.unknown()) }).safeParse(parsed.value).data?.documents ?? [];
  const schema = documentSchema(rules);
  const documents = items.flatMap((item, index) => {
    const base = ['documents', index];
    const result = schema.safeParse(item);
    if (!result.success) {
      diagnostics.push(...schemaDiagnostics(result.error, relative, base, 'documents', lineAt));
      return [];
    }
    return [knowledgeDocument(result.data, { format: 'list', body: '', location: location(relative, lineAt(base), parsed.columnAt(base)) },(field) => lineAt([...base, field]))];
  });
  return { documents, diagnostics };
};

export const validateDocumentGraph = (
  documents: ReadonlyArray<KnowledgeDocument>,
  rules: ProjectRules,
): ReadonlyArray<Diagnostic> => {
  const diagnostics: Diagnostic[] = [];
  const at = (code: string, document: KnowledgeDocument, subject: string, reason: string): Diagnostic => {
    const fieldLocation = document.fieldLocations?.[subject] ?? document.location;
    return diagnostic(code, document.location.file, subject, reason, fieldLocation.line, fieldLocation.column);
  };
  const byId = new Map<string, KnowledgeDocument>();
  for (const document of documents) {
    const duplicate = byId.get(document.id);
    if (duplicate) diagnostics.push(at('TM110', document, 'id', `duplicate document ID; first declared in ${duplicate.location.file}:${duplicate.fieldLocations?.id?.line ?? duplicate.location.line}`));
    else byId.set(document.id, document);
  }
  for (const document of documents) {
    const rule = rules.documents.kinds[document.kind];
    if (!rule) continue;
    if (rule.format && rule.format !== document.format) diagnostics.push(at('TM118', document, 'kind', `kind ${document.kind} must be written as ${rule.format}, not ${document.format}`));
    if (rule.parent.required && !document.parent) diagnostics.push(at('TM111', document, 'parent', 'parent is required for this kind'));
    if (!document.parent) continue;
    const parent = byId.get(document.parent);
    if (!parent) diagnostics.push(at('TM112', document, 'parent', `reference ${document.parent} does not exist`));
    else if (!rule.parent.targetKinds.includes(parent.kind)) diagnostics.push(at('TM113', document, 'parent', `target ${document.parent} has disallowed kind ${parent.kind}`));
  }
  for (const document of documents) {
    for (const reference of document.refs ?? []) if (!byId.has(reference)) diagnostics.push(at('TM115', document, 'refs', `reference ${reference} does not exist`));
  }
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (document: KnowledgeDocument, chain: ReadonlyArray<string>): void => {
    if (state.get(document.id) === 'done') return;
    if (state.get(document.id) === 'visiting') {
      diagnostics.push(at('TM114', document, 'parent', `parent cycle: ${[...chain, document.id].join(' -> ')}`));
      return;
    }
    state.set(document.id, 'visiting');
    const parent = document.parent ? byId.get(document.parent) : undefined;
    if (parent) visit(parent, [...chain, document.id]);
    state.set(document.id, 'done');
  };
  for (const document of documents) visit(document, []);
  return diagnostics;
};

export const validateDocumentDisplayOrder = (
  documents: ReadonlyArray<KnowledgeDocument>,
  rules: ProjectRules,
  configFile: string,
): ReadonlyArray<Diagnostic> => {
  const byId = new Map<string, KnowledgeDocument>(documents.map((document) => [document.id, document]));
  const diagnostics: Diagnostic[] = [];
  for (const [kind, ids] of Object.entries(rules.documents.displayOrder)) {
    const subject = `documents.displayOrder.${kind}`;
    for (const id of ids) {
      const document = byId.get(id);
      if (!document) diagnostics.push(diagnostic('TM116', configFile, subject, `document ${id} does not exist`));
      else if (document.kind !== kind) diagnostics.push(diagnostic('TM117', configFile, subject, `document ${id} has kind ${document.kind}`));
    }
  }
  return diagnostics;
};

export const sortDocumentsForDisplay = (
  documents: ReadonlyArray<KnowledgeDocument>,
  rules: ProjectRules,
): ReadonlyArray<KnowledgeDocument> => {
  const displayRanks = new Map(Object.entries(rules.documents.displayOrder).map(([kind, ids]) => [
    kind,
    new Map(ids.map((id, index) => [id, index])),
  ]));
  const kindRanks = new Map(Object.keys(rules.documents.kinds).map((kind, index) => [kind, index]));
  return [...documents].sort((left, right) => {
    if (left.kind !== right.kind) return (kindRanks.get(left.kind) ?? Number.MAX_SAFE_INTEGER) - (kindRanks.get(right.kind) ?? Number.MAX_SAFE_INTEGER);
    const ranks = displayRanks.get(left.kind);
    const rankDifference = (ranks?.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (ranks?.get(right.id) ?? Number.MAX_SAFE_INTEGER);
    if (rankDifference !== 0) return rankDifference;
    if (left.format !== right.format) return left.format === 'list' ? -1 : 1;
    if (left.format === 'list') {
      if (left.location.file !== right.location.file) return left.location.file < right.location.file ? -1 : 1;
      return left.location.line - right.location.line || left.location.column - right.location.column;
    }
    return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
  });
};
