import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { checkProject } from './catalog.js';
import { sortDocumentsForDisplay } from './documents.js';
import { renderSite } from './site.js';

type Options = Readonly<{
  discovery?: string;
  formats?: Readonly<{ domain?: 'markdown' | 'list'; feature?: 'markdown' | 'list' }>;
  displayOrder?: string;
}>;

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const project = async (files: Readonly<Record<string, string>>, options: Options = {}): Promise<string> => {
  const root = await mkdtemp(path.join(tmpdir(), 'test-manager-document-list-'));
  roots.push(root);
  const format = (value: string | undefined) => value === undefined ? '' : `, format: ${value}`;
  const config = `version: 1
idPattern: "^[a-z][a-z0-9-]*$"
discovery:
  documents: ["knowledge/**/*.md"]
  ${options.discovery ?? 'documentLists: ["knowledge/**/*.yaml"]'}
  sources: {}
documents:
  kinds:
    domain: { description: 業務領域, parent: { required: false, targetKinds: [] }${format(options.formats?.domain)} }
    feature: { description: 機能, parent: { required: true, targetKinds: [domain] }${format(options.formats?.feature)} }
${options.displayOrder ?? ''}
case:
  fields:
    belongsTo: { type: reference, targetKinds: [feature], required: true, placement: classification }
`;
  for (const [name, content] of Object.entries({ 'test-manager.yaml': config, ...files })) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content, 'utf8');
  }
  return path.join(root, 'test-manager.yaml');
};

const markdown = (id: string, kind: string, parent?: string) =>
  `---\nid: ${id}\nkind: ${kind}\ntitle: ${id}\n${parent ? `parent: ${parent}\n` : ''}---\n`;

const diagnosticsOf = async (config: string) => {
  const result = await checkProject(config);
  return result.ok ? [] : result.diagnostics.map((item) => [item.code, item.location.file, item.location.line, item.subject]);
};

describe('document list files', () => {
  it('reads several documents with an empty body from one list file', async () => {
    const result = await checkProject(await project({
      'knowledge/orders.md': markdown('orders', 'domain'),
      'knowledge/features.yaml': `documents:
  - { id: cancel, kind: feature, title: 取消, parent: orders }
  - id: checkout
    kind: feature
    title: 確定
    parent: orders
    refs: [cancel]
`,
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.catalog.documents.map((item) => [item.id, item.format, item.location.file, item.location.line])).toEqual([
      ['orders', 'markdown', 'knowledge/orders.md', 1],
      ['cancel', 'list', 'knowledge/features.yaml', 2],
      ['checkout', 'list', 'knowledge/features.yaml', 3],
    ]);
    expect(result.catalog.documents.find((item) => item.id === 'checkout')).toMatchObject({ body: '', title: '確定', parent: 'orders', refs: ['cancel'] });
  });

  it('reports unknown keys and invalid fields at the line of the item or field', async () => {
    const diagnostics = await diagnosticsOf(await project({
      'knowledge/orders.md': markdown('orders', 'domain'),
      'knowledge/features.yaml': `extra: true
documents:
  - id: Bad ID
    kind: feature
    title: 取消
  - id: checkout
    kind: unknown
    owner: someone
  - just text
`,
    }));
    const file = 'knowledge/features.yaml';
    expect(diagnostics).toEqual(expect.arrayContaining([
      ['TM102', file, 1, 'extra'],
      ['TM103', file, 3, 'documents.0.id'],
      ['TM104', file, 7, 'documents.1.kind'],
      ['TM105', file, 6, 'documents.1.title'],
      ['TM102', file, 8, 'documents.1.owner'],
      ['TM101', file, 9, 'documents.2'],
    ]));
    expect(diagnostics).toHaveLength(6);
  });

  it('rejects a file without a documents array', async () => {
    const diagnostics = await diagnosticsOf(await project({
      'knowledge/orders.md': markdown('orders', 'domain'),
      'knowledge/features.yaml': 'documents: nothing\n',
    }));
    expect(diagnostics).toEqual([['TM101', 'knowledge/features.yaml', 1, 'documents']]);
  });

  it('reports a duplicate ID within one list with both lines', async () => {
    const result = await checkProject(await project({
      'knowledge/orders.md': markdown('orders', 'domain'),
      'knowledge/features.yaml': `documents:
  - { id: cancel, kind: feature, title: 取消, parent: orders }
  - { id: cancel, kind: feature, title: 取消2, parent: orders }
`,
    }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.diagnostics).toEqual([{
      code: 'TM110',
      location: { file: 'knowledge/features.yaml', line: 3, column: 1 },
      subject: 'id',
      reason: 'duplicate document ID; first declared in knowledge/features.yaml:2',
    }]);
  });

  it.each([
    {
      name: 'a Markdown document',
      files: {
        'knowledge/cancel.md': markdown('cancel', 'feature', 'orders'),
        'knowledge/features.yaml': 'documents:\n  - { id: cancel, kind: feature, title: 取消, parent: orders }\n',
      },
      first: 'knowledge/cancel.md:2',
    },
    {
      name: 'another list file',
      files: {
        'knowledge/1.yaml': 'documents:\n  - { id: checkout, kind: feature, title: 確定, parent: orders }\n  - { id: cancel, kind: feature, title: 取消, parent: orders }\n',
        'knowledge/features.yaml': 'documents:\n  - { id: cancel, kind: feature, title: 取消, parent: orders }\n',
      },
      first: 'knowledge/1.yaml:3',
    },
  ])('points a duplicate of an ID declared in $name at that declaration', async ({ files, first }) => {
    const result = await checkProject(await project({ 'knowledge/orders.md': markdown('orders', 'domain'), ...files }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.diagnostics).toEqual([{
      code: 'TM110',
      location: { file: 'knowledge/features.yaml', line: 2, column: 1 },
      subject: 'id',
      reason: `duplicate document ID; first declared in ${first}`,
    }]);
  });

  it('reads no document and reports nothing for an empty list', async () => {
    const result = await checkProject(await project({
      'knowledge/orders.md': markdown('orders', 'domain'),
      'knowledge/features.yaml': 'documents: []\n',
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.catalog.documents.map((item) => item.id)).toEqual(['orders']);
  });

  it('rejects a document written in a format its kind does not allow', async () => {
    const diagnostics = await diagnosticsOf(await project({
      'knowledge/features.yaml': 'documents:\n  - { id: orders, kind: domain, title: 受注 }\n',
      'knowledge/cancel.md': markdown('cancel', 'feature', 'orders'),
    }, { formats: { domain: 'markdown', feature: 'list' } }));
    expect(diagnostics).toEqual([
      ['TM118', 'knowledge/cancel.md', 3, 'kind'],
      ['TM118', 'knowledge/features.yaml', 2, 'kind'],
    ]);
  });

  it('rejects a file matched by both documents and documentLists', async () => {
    const diagnostics = await diagnosticsOf(await project(
      { 'knowledge/orders.md': markdown('orders', 'domain') },
      { discovery: 'documentLists: ["knowledge/orders.md"]' },
    ));
    expect(diagnostics.map(([code]) => code)).toContain('TM010');
  });

  it('reads only Markdown documents when documentLists is omitted', async () => {
    const result = await checkProject(await project({
      'knowledge/orders.md': markdown('orders', 'domain'),
      'knowledge/features.yaml': 'not a document list\n',
    }, { discovery: '' }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.catalog.documents.map((item) => [item.id, item.format])).toEqual([['orders', 'markdown']]);
  });
});

describe('document pages', () => {
  const pages = async () => {
    const result = await checkProject(await project({
      'knowledge/orders.md': `${markdown('orders', 'domain')}受注の本文\n`,
      'knowledge/features.yaml': 'documents:\n  - { id: cancel, kind: feature, title: 取消, parent: orders }\n',
    }));
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    const site = await renderSite(result.catalog);
    return { markdownPage: site.get('documents/orders.html') ?? '', listPage: site.get('documents/cancel.html') ?? '' };
  };

  it('shows the body area only for a document that has a body', async () => {
    const { markdownPage, listPage } = await pages();
    expect(markdownPage).toContain('<article class="document-body">');
    expect(listPage).not.toContain('<article class="document-body">');
  });

  it('names the line as the source only for a document from a list file', async () => {
    const { markdownPage, listPage } = await pages();
    expect(listPage).toContain('Source: <code>knowledge/features.yaml:2</code>');
    expect(markdownPage).toContain('Source: <code>knowledge/orders.md</code>');
  });
});

describe('display order with document lists', () => {
  const files = {
    'knowledge/a-markdown.md': markdown('a-markdown', 'feature', 'orders'),
    'knowledge/b-markdown.md': markdown('b-markdown', 'feature', 'orders'),
    'knowledge/orders.md': markdown('orders', 'domain'),
    'knowledge/1.yaml': `documents:
  - { id: zulu, kind: feature, title: Z, parent: orders }
  - { id: pinned, kind: feature, title: P, parent: orders }
  - { id: alpha, kind: feature, title: A, parent: orders }
`,
    'knowledge/2.yaml': 'documents:\n  - { id: bravo, kind: feature, title: B, parent: orders }\n',
  };
  const orderOf = async (options: Options) => {
    const result = await checkProject(await project(files, options));
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    return sortDocumentsForDisplay([...result.catalog.documents].reverse(), result.catalog.rules).map((item) => item.id);
  };

  it('orders by kind, then list position, then ID', async () => {
    expect(await orderOf({})).toEqual(['orders', 'zulu', 'pinned', 'alpha', 'bravo', 'a-markdown', 'b-markdown']);
  });

  it('keeps the written order of items on one line', async () => {
    const result = await checkProject(await project({
      'knowledge/orders.md': markdown('orders', 'domain'),
      'knowledge/features.yaml': 'documents: [{ id: zulu, kind: feature, title: Z, parent: orders }, { id: alpha, kind: feature, title: A, parent: orders }]\n',
    }));
    if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
    expect(sortDocumentsForDisplay([...result.catalog.documents].reverse(), result.catalog.rules).map((item) => item.id))
      .toEqual(['orders', 'zulu', 'alpha']);
  });

  it('puts documents named in displayOrder first', async () => {
    expect(await orderOf({ displayOrder: '  displayOrder: { feature: [b-markdown, pinned] }' }))
      .toEqual(['orders', 'b-markdown', 'pinned', 'zulu', 'alpha', 'bravo', 'a-markdown']);
  });
});
