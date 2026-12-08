import type { CaseId, DocumentId } from './ids.js';

export type Location = Readonly<{ file: string; line: number; column: number }>;

export type Diagnostic = Readonly<{
  code: string;
  location: Location;
  subject: string;
  reason: string;
}>;

export const documentFormats = ['markdown', 'list'] as const;
export type DocumentFormat = typeof documentFormats[number];

export type KindRule = Readonly<{
  description: string;
  parent: Readonly<{ required: boolean; targetKinds: ReadonlyArray<string> }>;
  format?: DocumentFormat | undefined;
}>;

type FieldRequiredness = Readonly<
  | { required: true; requiredWhen?: undefined }
  | { required: false; requiredWhen?: Readonly<{ field: string; in: ReadonlyArray<string | number> }> | undefined }
>;

export type FieldRule = FieldRequiredness & Readonly<
  | {
    type: 'reference';
    targetKinds: ReadonlyArray<string>;
  }
  | {
    type: 'reference-list';
    targetKinds: ReadonlyArray<string>;
    minItems?: number | undefined;
    uniqueItems?: boolean | undefined;
  }
  | {
    type: 'enum';
    values: Readonly<Record<string, Readonly<{ label?: string; description: string }>>>;
    playwrightTag?: string;
  }
  | {
    type: 'integer-enum';
    values: Readonly<Record<string, Readonly<{ label?: string; description: string }>>>;
  }
  | { type: 'text' }
  | {
    type: 'text-list';
    minItems?: number | undefined;
    uniqueItems?: boolean | undefined;
  }
  | {
    // Each item is a one-entry map `<key>: <text>`, the key naming the kind of the note (e.g. a todo's kind).
    type: 'keyed-text-list';
    values: Readonly<Record<string, Readonly<{ label?: string; description: string }>>>;
    minItems?: number | undefined;
  }
> & Readonly<{ label?: string; placement: 'classification' | 'detail' }>;

export const sourceKinds = ['vitest', 'playwright', 'node-test', 'rule-tester', 'storybook'] as const;
export type SourceKind = typeof sourceKinds[number];
export type ProjectRules = Readonly<{
  version: 1;
  idPattern: string;
  discovery: Readonly<{
    documents: ReadonlyArray<string>;
    documentLists: ReadonlyArray<string>;
    layers: ReadonlyArray<Readonly<{ name: string; description?: string }>>;
    sources: ReadonlyArray<Readonly<{ kind: CaseSource; layer: string; paths: ReadonlyArray<string> }>>;
  }>;
  documents: Readonly<{
    kinds: Readonly<Record<string, KindRule>>;
    displayOrder: Readonly<Record<string, ReadonlyArray<string>>>;
  }>;
  case: Readonly<{ fields: Readonly<Record<string, FieldRule>> }>;
  runners?: Readonly<{ [Kind in 'vitest' | 'playwright' | 'node-test']?: Readonly<{ testModules: ReadonlyArray<string>; testExports?: ReadonlyArray<string> | undefined }> | undefined }> | undefined;
  reports?: Readonly<{ breakdowns: ReadonlyArray<Readonly<{ rows: string; columns: string }>> }> | undefined;
}>;

export type KnowledgeDocument = Readonly<{
  id: DocumentId;
  kind: string;
  title: string;
  parent?: DocumentId;
  refs?: ReadonlyArray<DocumentId>;
  body: string;
  format: DocumentFormat;
  location: Location;
  fieldLocations?: Readonly<Record<string, Location>>;
}>;

export const caseSources = ['manual', ...sourceKinds] as const;
export type CaseSource = typeof caseSources[number];
export type CaseFields = Readonly<{ belongsTo: DocumentId; refs?: ReadonlyArray<DocumentId>; readonly [key: string]: unknown }>;
type CaseBase = Readonly<{
  id: CaseId;
  title: string;
  layer: string;
  fields: CaseFields;
  details: Readonly<Record<string, unknown>>;
  location: Location;
  snippet: string;
  implementation?: string;
}>;

export type ManagedCase = Readonly<
  | (CaseBase & { source: 'manual'; status: 'active'; procedure: ReadonlyArray<Readonly<{ action: string; expected: string }>> })
  | (CaseBase & { source: 'vitest'; status: 'active' | 'skip' | 'todo'; parameters?: ReadonlyArray<unknown>; parametersSource?: string; procedure?: never })
  | (CaseBase & { source: 'rule-tester'; status: 'active' | 'skip'; procedure?: never })
  | (CaseBase & { source: 'node-test'; status: 'active' | 'skip' | 'todo'; procedure?: never })
  | (CaseBase & { source: 'playwright'; status: 'active' | 'skip'; procedure?: never })
  | (CaseBase & { source: 'storybook'; status: 'active' | 'skip'; procedure?: never })
>;

export type Catalog = Readonly<{
  configPath: string;
  projectRoot: string;
  rules: ProjectRules;
  documents: ReadonlyArray<KnowledgeDocument>;
  cases: ReadonlyArray<ManagedCase>;
}>;

export type CheckResult = Readonly<
  | { ok: true; catalog: Catalog }
  | { ok: false; diagnostics: ReadonlyArray<Diagnostic> }
>;
