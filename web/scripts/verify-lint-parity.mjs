import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFile, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { ESLint } from 'eslint';

const root = fileURLToPath(new URL('../', import.meta.url));
const folder = path.join(root, 'src', `lint-parity-${randomUUID()}`);
const jsFile = path.join(root, `lint-parity-${randomUUID()}.cjs`);
const original = new ESLint({ cwd: root, overrideConfigFile: 'eslint.config.mjs' });
// Finds the files the reference configuration selects. Selection comes from the
// file patterns and ignores, so the rules and type programs stay off here.
const lister = new ESLint({ cwd: root, overrideConfigFile: 'eslint.config.mjs', ruleFilter: () => false, overrideConfig: [{ languageOptions: { parserOptions: { projectService: false } } }] });
const residualLint = new ESLint({ cwd: root, overrideConfigFile: 'eslint.oxlint.config.mjs' });
const config = JSON.parse(readFileSync(path.join(root, '.oxlintrc.json'), 'utf8'));
const ruleMap = JSON.parse(readFileSync(path.join(root, 'lint-rule-map.json'), 'utf8'));
const compiled = spawnSync(path.join(root, 'node_modules/.bin/oxlint'), ['--print-config', '--disable-nested-config'], { cwd: root, encoding: 'utf8', timeout: 120_000 });
if (compiled.error || compiled.status !== 0) throw new Error(`Oxlint configuration did not compile: ${compiled.error?.message ?? compiled.stderr}`);
const validated = JSON.parse(compiled.stdout);
if (!validated.options?.typeAware || !['typescript', 'react'].every((plugin) => validated.plugins.includes(plugin))) throw new Error('Required native plugins or type-aware mode are disabled');
// eslint-plugin-oxlint derives the residual ESLint rule set from the rules this
// Oxlint version implements, so the two packages must be the same version.
const installed = (name) => JSON.parse(readFileSync(path.join(root, 'node_modules', name, 'package.json'), 'utf8')).version;
if (installed('oxlint') !== installed('eslint-plugin-oxlint')) throw new Error(`oxlint ${installed('oxlint')} and eslint-plugin-oxlint ${installed('eslint-plugin-oxlint')} must be the same version`);
const severity = { deny: 2, warn: 1, allow: 0 };
function normalizeNative(value) {
  if (typeof value === 'string' && Object.hasOwn(severity, value)) return [severity[value]];
  // Oxlint 1.94 prints options inline after the severity: ["deny", option, ...].
  // Each option must be a real value; anything else is a shape this check does not know.
  if (Array.isArray(value) && Object.hasOwn(severity, value[0]) && value.slice(1).every((option) => option !== null && option !== undefined)) return [severity[value[0]], ...value.slice(1)];
  throw new Error(`Missing or unsupported compiled native rule options: ${JSON.stringify(value)}`);
}
if (validated.overrides.length !== config.overrides.length) throw new Error('Native override compilation changed scope');
for (let i = 0; i < config.overrides.length; i++) {
  if (JSON.stringify(validated.overrides[i].files) !== JSON.stringify(config.overrides[i].files)) throw new Error('Native override globs changed scope');
  for (const [rule, value] of Object.entries(config.overrides[i].rules ?? {})) {
    const compiledRule = validated.overrides[i].rules?.[rule];
    if (compiledRule === undefined) throw new Error(`Oxlint did not compile configured rule ${rule}`);
    if (JSON.stringify(normalizeNative(compiledRule)) !== JSON.stringify(value)) throw new Error(`Oxlint compiled different options for ${rule}`);
  }
}

// Every enabled ESLint rule must remain enabled with the same options in
// either the native configuration or the residual ESLint pass, for every file.
const referenceFiles = await lister.lintFiles('.');
const listing = spawnSync(path.join(root, 'node_modules/.bin/oxlint'), ['--disable-nested-config', '--debug', 'files', '.'], { cwd: root, encoding: 'utf8', timeout: 120_000 });
if (listing.error || listing.status !== 0) throw new Error(`Oxlint file listing failed: ${listing.error?.message ?? listing.stderr}`);
const nativeFiles = new Set(listing.stdout.trim().split(/\r?\n/).map((file) => path.resolve(root, file)));
if (!referenceFiles.length || !nativeFiles.has(path.join(root, 'eslint.config.mjs'))) throw new Error('Empty or unexpected lint file listing');
for (const { filePath } of referenceFiles) {
  if (!nativeFiles.has(filePath)) throw new Error(`Oxlint skips ESLint file ${filePath}`);
  const relative = path.relative(root, filePath);
  const before = await original.calculateConfigForFile(filePath);
  const after = await residualLint.calculateConfigForFile(filePath);
  const nativeRules = Object.fromEntries(Object.entries(validated.rules ?? {}).map(([rule, value]) => [rule, normalizeNative(value)]));
  for (const override of validated.overrides) {
    if (override.files.some((glob) => path.matchesGlob(relative, glob))) {
      for (const [rule, value] of Object.entries(override.rules ?? {})) nativeRules[rule] = normalizeNative(value);
    }
  }
  for (const [rule, options] of Object.entries(before.rules)) {
    if (options[0] === 0) continue;
    if (!Object.hasOwn(ruleMap, rule)) throw new Error(`${relative}: unmapped reference rule ${rule}; update lint-rule-map.json and verify coverage`);
    const nativeName = ruleMap[rule];
    const residualOwns = JSON.stringify(after.rules[rule]) === JSON.stringify(options);
    const nativeOwns = nativeName !== null && nativeRules[nativeName]?.[0] > 0 && JSON.stringify(nativeRules[nativeName]) === JSON.stringify(options);
    if (!residualOwns && !nativeOwns) throw new Error(`${relative}: dropped or changed ${rule}: ${JSON.stringify(options)}`);
    if (nativeOwns && after.rules[rule]?.[0] > 0) throw new Error(`${relative}: duplicate rule ownership for ${rule}`);
  }
}
console.log(`Preserved configured rules and options for ${referenceFiles.length} ESLint files.`);
const cases = [
  ['inline-rule.ts', `/* eslint @typescript-eslint/no-explicit-any: off */
export const explicit: any = 1;
`, []],
  ['inline-typed-rule.ts', `/* eslint @typescript-eslint/no-floating-promises: [error, { ignoreVoid: false }] */
void Promise.resolve();
`, ['@typescript-eslint/no-floating-promises']],
  ['inline-rule.cjs', `/* eslint no-undef: off */
module.exports = undeclaredLintProbe;
`, []],
  ['inline-global.cjs', `/* global injectedLintProbe: readonly */
module.exports = injectedLintProbe;
`, []],
  ['syntax.ts', 'export const explicit: any = 1;\nexport const broken = ;\n', ['fatal']],
  ['hooks.tsx', `import { useEffect, useState } from 'react';
export function useProbe(flag: boolean, dependency: number) {
  if (flag) useState(0);
  useEffect(() => { console.log(dependency); }, []);
  return 0;
}`, ['react-hooks/rules-of-hooks', 'react-hooks/exhaustive-deps']],
  ['typed.ts', `export const explicit: any = 1;
export const unsafe: number = JSON.parse('1');
Promise.resolve();
const unused = 1;
const _allowed = 1;
`, ['@typescript-eslint/no-explicit-any', '@typescript-eslint/no-unsafe-assignment', '@typescript-eslint/no-floating-promises', '@typescript-eslint/no-unused-vars']],
  ['scope.test.ts', `Promise.resolve();
export const explicit: any = 1;
`, ['@typescript-eslint/no-explicit-any']],
  ['aliases.test.ts', `export const kept = 1;
new Array();
0;
`, ['@typescript-eslint/no-array-constructor', '@typescript-eslint/no-unused-expressions']],
  ['suppression.ts', `// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const explicit: any = 1;
`, []],
  ['unused-suppression.ts', `// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const value = 1;
`, ['unused-disable']],
  ['unused-fallback.cjs', `// eslint-disable-next-line no-undef
module.exports = 1;
`, ['unused-disable']],
  ['valid-fallback.cjs', `// eslint-disable-next-line no-undef
module.exports = undeclaredLintProbe;
`, []],
  ['described-fallback.cjs', `  // eslint-disable-next-line   no-undef -- injected by a host
module.exports = undeclaredLintProbe;
`, []],
  ['mixed-fallback.cjs', `/* eslint-disable no-debugger,
no-undef */
debugger;
module.exports = undeclaredLintProbe;
`, []],
  ['blanket.cjs', `/* eslint-disable */
module.exports = undeclaredLintProbe;
`, []],
  ['unused-blanket.cjs', `/* eslint-disable */
module.exports = 1;
`, ['unused-disable']],
];

function run(binary, args) {
  const command = binary === 'bun' ? process.execPath : path.join(root, 'node_modules/.bin', binary);
  return new Promise((resolve, reject) => {
    execFile(command, args, { cwd: root, encoding: 'utf8', timeout: 120_000, maxBuffer: 20 * 1024 * 1024 }, (error, stdout, stderr) => {
      // Exit 1 means the linter ran and found problems, which most cases expect.
      if (error && error.code !== 1) return reject(new Error(`${binary}: ${stderr || error.message}`));
      try { resolve(JSON.parse(stdout)); }
      catch { reject(new Error(`${binary} did not return JSON: ${stderr || stdout}`)); }
    });
  });
}
function eslintCodes(output, filePath, label) {
  const files = output.filter((result) => result.filePath === filePath);
  if (files.length !== 1) throw new Error(`${label}: expected one result, received ${files.length}`);
  return files.flatMap((file) => file.messages.map((message) => message.fatal ? 'fatal' : message.ruleId ?? (message.message.startsWith('Unused eslint-disable directive') ? 'unused-disable' : 'unmapped-null-rule')));
}
function equal(actual, expected, label) {
  const normalize = (values) => JSON.stringify([...new Set(values)].sort());
  if (normalize(actual) !== normalize(expected)) throw new Error(`${label}: expected ${normalize(expected)}, received ${normalize(actual)}`);
}

const probes = [...cases, [jsFile, 'module.exports = undeclaredLintProbe;\n', ['no-undef']]]
  .map(([name, source, expected]) => ({ name, source, expected, file: path.resolve(folder, name) }));
const probeFiles = probes.map(({ file }) => file);
mkdirSync(folder);
try {
  for (const { file, source } of probes) writeFileSync(file, source);
  // Starting a linter costs seconds and linting a probe costs milliseconds, so
  // each linter starts once with every probe. Results are still compared per
  // file. allSettled: both must be done reading before the probes are removed.
  const [reference, migrated] = (await Promise.allSettled([
    run('eslint', ['--config', 'eslint.config.mjs', '--format', 'json', ...probeFiles]),
    run('bun', ['scripts/lint.mjs', '--json', ...probeFiles]),
  ])).map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value;
  });
  for (const { name, file, expected } of probes) {
    equal(eslintCodes(reference, file, `${name}: ESLint contract`), expected, `${name}: ESLint contract`);
    equal(eslintCodes(migrated, file, `${name}: combined lint`), expected, `${name}: combined lint`);
    console.log(`${name}: preserved ${expected.join(', ') || 'valid suppression'}`);
  }
} finally {
  rmSync(folder, { recursive: true, force: true });
  rmSync(jsFile, { force: true });
}
