import { readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { checkProject } from './catalog.js';
import { renderDailySite } from './daily-site.js';
import { buildDailyView } from './daily-view.js';
import { formatDiagnostic } from './diagnostics.js';
import { writeManagedFiles } from './managed-output.js';
import { buildReleaseDiff } from './release-diff.js';
import { renderReleaseSite } from './release-site.js';
import { createReleaseCatalogSnapshot, parseReleaseCatalogSnapshot, sameReleaseCatalogContent } from './release-catalog.js';
import { describeTestRunCatalogProblem } from './test-run-catalog.js';
import { parseManualResultSet } from './manual-result.js';
import type { ManualResultSet } from './manual-result.js';
import type { ReleaseCatalogSnapshot } from './release-catalog.js';
import { writeSite } from './site.js';
import { assembleTestRun } from './test-run-assembly.js';
import { parseTestRun } from './test-run.js';
import { renderQualitySite } from './quality-site.js';
import { loadDashboardStyles } from './dashboard-styles.js';
import type { CliArguments } from './cli-arguments.js';
import { readJsonInput } from './cli-input.js';
import { initProject } from './init.js';
import { renderPrComment } from './pr-comment.js';
import { createPrCaseReport } from './pr-case-report.js';
import { buildRunHistory, defaultHistoryWindow } from './run-history.js';
import type { RunHistoryView } from './run-history.js';
import type { TestRun } from './test-run.js';
import type { Catalog } from './model.js';
import { rulesJsonSchema } from './rules.js';

export type CliOutput = Readonly<{
  log: (message: string) => void;
  error: (message: string) => void;
}>;

const loadManualEvidence = async (
  options: Readonly<{ manualResults: ReadonlyArray<string>; manualSnapshots: ReadonlyArray<string> }>,
  idPattern: RegExp,
): Promise<Readonly<{ resultSets: ReadonlyArray<ManualResultSet>; snapshots: ReadonlyArray<ReleaseCatalogSnapshot> }> | undefined> => {
  if (options.manualResults.length === 0) {
    if (options.manualSnapshots.length > 0) throw new Error('--manual-snapshot requires --manual-results');
    return undefined;
  }
  const [resultSets, snapshots] = await Promise.all([
    Promise.all(options.manualResults.map(async (file) => {
      const parsed = parseManualResultSet(await readJsonInput(file, 'manual result set'), idPattern);
      if (!parsed.success) throw new Error(`invalid manual result set ${file}: ${parsed.error.message}`);
      return parsed.data;
    })),
    Promise.all(options.manualSnapshots.map(async (file) => {
      const parsed = parseReleaseCatalogSnapshot(await readJsonInput(file, 'manual catalog snapshot'));
      if (!parsed.success) throw new Error(`invalid manual catalog snapshot ${file}: ${parsed.error.message}`);
      return parsed.data;
    })),
  ]);
  return { resultSets, snapshots };
};

const loadRunHistory = async (
  options: Readonly<{ historyDir?: string; historyWindow?: number }>,
  catalog: Catalog,
  current: TestRun,
  idPattern: RegExp,
): Promise<RunHistoryView | undefined> => {
  if (!options.historyDir) return undefined;
  const directory = options.historyDir;
  const candidates = (await readdir(directory)).filter((name) => name.endsWith('.json')).sort().map((name) => path.join(directory, name));
  const runs: TestRun[] = [];
  // Read one file at a time so a large history directory does not exhaust file handles.
  for (const file of candidates) {
    if (!(await stat(file)).isFile()) continue;
    const parsed = parseTestRun(await readJsonInput(file, 'history TestRun'), idPattern);
    if (!parsed.success) throw new Error(`invalid history TestRun ${file}: ${parsed.error.message}`);
    runs.push(parsed.data);
  }
  const history = buildRunHistory(catalog, current, runs, options.historyWindow ?? defaultHistoryWindow);
  if (!history.ok) throw new Error(`invalid run history: ${history.problems.join('; ')}`);
  return history.view;
};

export const executeCliCommand = async (parsed: CliArguments, output: CliOutput): Promise<number> => {
  if (parsed.command === 'schema') {
    output.log(JSON.stringify(rulesJsonSchema(), null, 2));
    return 0;
  }
  if (parsed.command === 'init') {
    const initialized = await initProject(parsed.dir, parsed.force);
    if (!initialized.ok) {
      output.error(initialized.reason);
      return 1;
    }
    for (const file of initialized.written) output.log(`wrote ${file}`);
    const checked = await checkProject(initialized.configPath);
    if (!checked.ok) {
      for (const item of checked.diagnostics) output.error(formatDiagnostic(item));
      output.error(`init wrote ${initialized.written.length} file(s); check then failed with ${checked.diagnostics.length} diagnostic(s) in the project (for example, existing Markdown under knowledge/ without frontmatter)`);
      return 1;
    }
    output.log(`init passed check: ${initialized.configPath}`);
    return 0;
  }
  if (parsed.command === 'pr-comment') {
    const [base, head] = await Promise.all([
      readJsonInput(parsed.baseSnapshot, 'base catalog snapshot').then(parseReleaseCatalogSnapshot),
      readJsonInput(parsed.headSnapshot, 'head catalog snapshot').then(parseReleaseCatalogSnapshot),
    ]);
    if (!base.success) throw new Error(`invalid base catalog snapshot: ${base.error.message}`);
    if (!head.success) throw new Error(`invalid head catalog snapshot: ${head.error.message}`);
    if (base.data.commit === head.data.commit) throw new Error(`base and head snapshots use the same commit ${base.data.commit}`);
    const diff = buildReleaseDiff({ production: base.data, staging: { snapshot: head.data }, compareImplementation: true });
    if (!diff.ok) throw new Error(`invalid pull request comparison: ${diff.problems.join('; ')}`);
    const comment = renderPrComment(diff.view);
    if (parsed.reportData) await writeFile(parsed.reportData, JSON.stringify(createPrCaseReport(diff.view, base.data, head.data)), 'utf8');
    if (parsed.out) await writeFile(parsed.out, comment, 'utf8');
    else output.log(comment.trimEnd());
    return 0;
  }
  if (parsed.command === 'release') {
    const productionSnapshotPath = parsed.productionSnapshot;
    const stagingSnapshotPath = parsed.stagingSnapshot;
    const [production, staging] = await Promise.all([
      readJsonInput(productionSnapshotPath, 'production catalog snapshot').then(parseReleaseCatalogSnapshot),
      readJsonInput(stagingSnapshotPath, 'staging catalog snapshot').then(parseReleaseCatalogSnapshot),
    ]);
    if (!production.success) throw new Error(`invalid production catalog snapshot: ${production.error.message}`);
    if (!staging.success) throw new Error(`invalid staging catalog snapshot: ${staging.error.message}`);
    const stagingRunPath = parsed.latestStagingRun;
    const stagingRun = stagingRunPath
      ? parseTestRun(await readJsonInput(stagingRunPath, 'latest staging TestRun'), new RegExp(staging.data.idPattern, 'u'))
      : undefined;
    if (stagingRun && !stagingRun.success) throw new Error(`invalid staging TestRun: ${stagingRun.error.message}`);
    const manual = await loadManualEvidence(parsed, new RegExp(staging.data.idPattern, 'u'));
    const diff = buildReleaseDiff({
      production: production.data,
      staging: { snapshot: staging.data, ...(stagingRun?.data ? { latestRun: stagingRun.data } : {}) },
      ...(manual ? { manual } : {}),
    });
    if (!diff.ok) throw new Error(`invalid release comparison: ${diff.problems.join('; ')}`);
    const stylesheet = await loadDashboardStyles(parsed.stylesheet);
    await writeManagedFiles(renderReleaseSite(diff.view, stylesheet), parsed.out, path.resolve(stagingSnapshotPath), 'release-v1\n');
    output.log(`release build passed: ${parsed.out}`);
    return 0;
  }
  const config = parsed.config;
  const command = parsed.command;
  const result = await checkProject(config, command === 'snapshot' && parsed.includeImplementation);
  if (!result.ok) {
    for (const item of result.diagnostics) output.error(formatDiagnostic(item));
    output.error(`check failed with ${result.diagnostics.length} diagnostic(s)`);
    return 1;
  }
  if (command === 'check') {
    output.log(`check passed: ${result.catalog.documents.length} document(s), ${result.catalog.cases.length} case(s)`);
    return 0;
  }
  if (command === 'snapshot') {
    const snapshot = createReleaseCatalogSnapshot(result.catalog, parsed.commit, parsed.includeImplementation);
    await writeManagedFiles(new Map([['release-catalog.json', `${JSON.stringify(snapshot, null, 2)}\n`]]), parsed.out, result.catalog.projectRoot, 'release-catalog-v1\n');
    output.log(`snapshot build passed: ${parsed.out}`);
    return 0;
  }
  if (command === 'dashboard') {
    const currentPath = parsed.currentRun;
    const previousPath = parsed.previousRun;
    const productionPath = parsed.productionSnapshot;
    const stagingPath = parsed.stagingSnapshot;
    const latestStagingRunPath = parsed.latestStagingRun;
    const idPattern = new RegExp(result.catalog.rules.idPattern, 'u');
    const [currentRun, previousRun, production, staging, latestStagingRun, stylesheet] = await Promise.all([
      readJsonInput(currentPath, 'current TestRun').then((input) => parseTestRun(input, idPattern)),
      previousPath ? readJsonInput(previousPath, 'previous TestRun').then((input) => parseTestRun(input, idPattern)) : undefined,
      readJsonInput(productionPath, 'production catalog snapshot').then(parseReleaseCatalogSnapshot),
      readJsonInput(stagingPath, 'staging catalog snapshot').then(parseReleaseCatalogSnapshot),
      latestStagingRunPath ? readJsonInput(latestStagingRunPath, 'latest staging TestRun').then((input) => parseTestRun(input, idPattern)) : undefined,
      loadDashboardStyles(parsed.stylesheet),
    ]);
    if (!currentRun.success) throw new Error(`invalid current TestRun: ${currentRun.error.message}`);
    if (previousRun && !previousRun.success) throw new Error(`invalid previous TestRun: ${previousRun.error.message}`);
    if (!production.success) throw new Error(`invalid production catalog snapshot: ${production.error.message}`);
    if (!staging.success) throw new Error(`invalid staging catalog snapshot: ${staging.error.message}`);
    if (latestStagingRun && !latestStagingRun.success) throw new Error(`invalid latest staging TestRun: ${latestStagingRun.error.message}`);
    const configuredSnapshot = createReleaseCatalogSnapshot(result.catalog, staging.data.commit);
    if (!sameReleaseCatalogContent(configuredSnapshot, staging.data)) throw new Error('staging catalog snapshot does not match the configured catalog');
    const daily = buildDailyView(result.catalog, currentRun.data, previousRun?.data);
    if (!daily.ok) throw new Error(`daily view contains invalid run cases: ${daily.problems.map(describeTestRunCatalogProblem).join('; ')}`);
    const manual = await loadManualEvidence(parsed, idPattern);
    const release = buildReleaseDiff({ production: production.data, staging: { snapshot: staging.data, ...(latestStagingRun?.data ? { latestRun: latestStagingRun.data } : {}) }, ...(manual ? { manual } : {}) });
    if (!release.ok) throw new Error(`invalid release comparison: ${release.problems.join('; ')}`);
    const history = await loadRunHistory(parsed, result.catalog, currentRun.data, idPattern);
    await writeManagedFiles(renderQualitySite(result.catalog, daily.view, release.view, stylesheet, history), parsed.out, result.catalog.projectRoot, 'quality-site-v1\n');
    output.log(`dashboard build passed: ${parsed.out}`);
    return 0;
  }
  if (command === 'daily') {
    const idPattern = new RegExp(result.catalog.rules.idPattern, 'u');
    const currentResult = parsed.current.type === 'run'
      ? parseTestRun(await readJsonInput(parsed.current.path, 'current TestRun'), idPattern)
      : assembleTestRun({
        manifest: await readJsonInput(parsed.current.manifest, 'CI manifest'),
        completedAt: parsed.current.completedAt,
        unitArtifacts: await Promise.all(parsed.current.unitArtifacts.map((file) => readJsonInput(file, 'unit artifact'))),
      }, idPattern);
    if (!currentResult.success) throw new Error(`invalid current TestRun: ${currentResult.error.message}`);
    const previousResult = parsed.previousRun ? parseTestRun(await readJsonInput(parsed.previousRun, 'previous TestRun'), idPattern) : undefined;
    if (previousResult && !previousResult.success) throw new Error(`invalid previous TestRun: ${previousResult.error.message}`);
    const view = buildDailyView(result.catalog, currentResult.data, previousResult?.data);
    if (!view.ok) throw new Error(`daily view contains invalid run cases: ${view.problems.map(describeTestRunCatalogProblem).join('; ')}`);
    const stylesheet = await loadDashboardStyles(parsed.stylesheet);
    const history = await loadRunHistory(parsed, result.catalog, currentResult.data, idPattern);
    await writeManagedFiles(renderDailySite(view.view, stylesheet, false, history), parsed.out, result.catalog.projectRoot, 'daily-v1\n');
    output.log(`daily build passed: ${parsed.out}`);
    return 0;
  }
  await writeSite(result.catalog, parsed.out);
  output.log(`build passed: ${parsed.out}`);
  return 0;
};
