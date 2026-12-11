import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { evaluateAudits, parseAuditProcess } from '../../scripts/security-audit-policy.mjs'

// Functional: zero findings passes, all runtime findings block.
// Non-functional: command/transport/parse failures block with diagnosable errors.
// Data: npm metadata, graph links, lock paths and dev flags must agree.
// UI: no UI here; E2E covers the user data affected by dependency updates.
// Normal/error/boundary/state cases below cover expiry equality, runtime
// promotion and a second advisory so an exception cannot expand silently.
const url = 'https://github.com/advisories/GHSA-1111-2222-3333'
const now = new Date('2026-10-06T00:00:00.000Z')
function report(items = {}) {
  const counts = { info: 0, low: 0, moderate: 0, high: 0, critical: 0, total: 0 }
  for (const item of Object.values(items)) { counts[item.severity]++; counts.total++ }
  return { auditReportVersion: 2, vulnerabilities: items, metadata: { vulnerabilities: counts } }
}
function finding(name = 'leaf', severity = 'high', via = [{ url, severity }]) {
  return { name, severity, via, nodes: [`node_modules/${name}`] }
}
function fixture() {
  return {
    production: report(), full: report({ leaf: finding() }), now,
    lock: { lockfileVersion: 3, packages: { '': {}, 'node_modules/leaf': { version: '1.0.0', dev: true } } },
    exceptions: [{ advisory: url, owner: 'Maintainers', reason: 'No published fix',
      expires: '2026-10-07T00:00:00.000Z', packages: { leaf: { 'node_modules/leaf': '1.0.0' } } }],
  }
}
test('normal: an empty production and full graph succeeds without exceptions', () => {
  const f = fixture(); f.full = report(); f.exceptions = []
  assert.equal(evaluateAudits(f).ok, true)
})
for (const severity of ['info', 'low', 'moderate', 'high', 'critical']) {
  test(`error: production ${severity} blocks even with a matching exception`, () => {
    const f = fixture(); f.full = f.production = report({ leaf: finding('leaf', severity) })
    assert.equal(evaluateAudits(f).ok, false)
  })
}
test('error: development findings block when no exception is configured', () => {
  const f = fixture(); f.exceptions = []; assert.equal(evaluateAudits(f).ok, false)
})
test('normal: only exact, unexpired development findings are excepted', () => {
  assert.deepEqual(evaluateAudits(fixture()), { ok: true, blocked: [], excepted: ['leaf'] })
})
for (const [label, date, ok] of [
  ['before', '2026-10-06T23:59:59.999Z', true],
  ['equal', '2026-10-07T00:00:00.000Z', false],
  ['after', '2026-10-07T00:00:00.001Z', false],
]) test(`boundary: ${label} expiry`, () => {
  const f = fixture(); f.now = new Date(date); assert.equal(evaluateAudits(f).ok, ok)
})
const mutations = {
  'runtime promotion': (f) => { delete f.lock.packages['node_modules/leaf'].dev },
  'version changes': (f) => { f.lock.packages['node_modules/leaf'].version = '1.0.1' },
  'path changes': (f) => {
    f.full.vulnerabilities.leaf.nodes = ['node_modules/parent/node_modules/leaf']
    f.lock.packages['node_modules/parent/node_modules/leaf'] = { version: '1.0.0', dev: true }
  },
  'another advisory': (f) => { f.full.vulnerabilities.leaf.via.push({ url: url + '-extra', severity: 'low' }) },
  'critical finding': (f) => { f.full = report({ leaf: finding('leaf', 'critical') }) },
  'critical advisory': (f) => { f.full.vulnerabilities.leaf.via[0].severity = 'critical' },
  'missing lock path': (f) => { delete f.lock.packages['node_modules/leaf'] },
  'missing owner': (f) => { delete f.exceptions[0].owner },
  'missing reason': (f) => { delete f.exceptions[0].reason },
  'invalid UTC expiry': (f) => { f.exceptions[0].expires = 'not a date' },
  'metadata disagreement': (f) => { f.full.metadata.vulnerabilities.total = 0 },
  'severity disagreement': (f) => { f.full.metadata.vulnerabilities.high = 0 },
  'missing metadata': (f) => { delete f.full.metadata },
  'array instead of graph': (f) => { f.full.vulnerabilities = [] },
  'missing advisory': (f) => { f.full.vulnerabilities.leaf.via = [] },
  'missing nodes': (f) => { f.full.vulnerabilities.leaf.nodes = [] },
  'unknown severity': (f) => { f.full.vulnerabilities.leaf.severity = 'unknown' },
  'npm error response': (f) => { f.full.error = { code: 'ENOAUDIT' } },
  'unsupported schema': (f) => { f.full.auditReportVersion = 3 },
  'missing lock packages': (f) => { delete f.lock.packages },
}
for (const [label, mutate] of Object.entries(mutations)) test(`error/state: ${label} blocks`, () => {
  const f = fixture(); mutate(f); assert.equal(evaluateAudits(f).ok, false)
})
test('normal/state: dependency-derived findings must resolve to the same allowed advisory', () => {
  const f = fixture(); f.full = report({ leaf: finding(), parent: finding('parent', 'high', ['leaf']) })
  f.lock.packages['node_modules/parent'] = { version: '2.0.0', dev: true }
  f.exceptions[0].packages.parent = { 'node_modules/parent': '2.0.0' }
  assert.equal(evaluateAudits(f).ok, true)
  f.full.vulnerabilities.leaf.via.push({ url: url + '-new', severity: 'low' })
  assert.equal(evaluateAudits(f).ok, false)
})
test('error: cyclic or missing advisory references never qualify for exceptions', () => {
  const f = fixture(); f.full.vulnerabilities.leaf.via = ['leaf']
  assert.equal(evaluateAudits(f).ok, false)
  f.full.vulnerabilities.leaf.via = ['missing']; assert.equal(evaluateAudits(f).ok, false)
})

// Multiple advisories can share a parent. Each path must be independently
// authorized, and all causes must remain covered without severity escalation.
function combinedFixture() {
  const other = 'https://github.com/advisories/GHSA-4444-5555-6666'
  const exceptions = [
    { advisory: url, severity: 'low', owner: 'Maintainers', reason: 'Scoped low', expires: '2026-10-07T00:00:00.000Z',
      packages: { low: { 'node_modules/low': '1.0.0' }, parent: { 'node_modules/parent': '1.0.0' } } },
    { advisory: other, severity: 'moderate', owner: 'Maintainers', reason: 'Scoped moderate', expires: '2026-10-07T00:00:00.000Z',
      packages: { moderate: { 'node_modules/moderate': '1.0.0' }, parent: { 'node_modules/parent': '1.0.0' } } },
  ]
  return { production: report(), now, exceptions,
    full: report({ low: finding('low', 'low', [{ url, severity: 'low' }]),
      moderate: finding('moderate', 'moderate', [{ url: other, severity: 'moderate' }]),
      parent: finding('parent', 'moderate', ['low', 'moderate']) }),
    lock: { lockfileVersion: 3, packages: { '': {}, ...Object.fromEntries(['low', 'moderate', 'parent'].map(name => [`node_modules/${name}`, { version: '1.0.0', dev: true }])) } },
  }
}
test('independently scoped low and moderate causes can share a parent', () => {
  assert.deepEqual(evaluateAudits(combinedFixture()), { ok: true, blocked: [], excepted: ['low', 'moderate', 'parent'] })
})
for (const [label, mutate] of Object.entries({
  'one exception expires': (f) => { f.exceptions[0].expires = '2026-10-06T00:00:00.000Z' },
  'one path is absent': (f) => { delete f.exceptions[0].packages.parent },
  'ancestor version changes': (f) => { f.lock.packages['node_modules/parent'].version = '1.0.1' },
  'ancestor becomes production': (f) => { delete f.lock.packages['node_modules/parent'].dev },
  'new unapproved advisory': (f) => { f.full.vulnerabilities.low.via.push({ url: url + '-new', severity: 'low' }) },
  'parent severity escalates': (f) => { f.full.vulnerabilities.parent.severity = 'high'; f.full = report(f.full.vulnerabilities) },
  'parent severity understates cause': (f) => { f.full.vulnerabilities.parent.severity = 'low'; f.full = report(f.full.vulnerabilities) },
  'leaf severity escalates': (f) => { f.full.vulnerabilities.low.via[0].severity = 'moderate' },
  'critical cause': (f) => { f.full.vulnerabilities.low.via[0].severity = 'critical' },
  'cycle across causes': (f) => { f.full.vulnerabilities.low.via.push('parent') },
})) test(`combined advisories fail closed: ${label}`, () => {
  const f = combinedFixture(); mutate(f)
  assert.ok(evaluateAudits(f).blocked.includes('full: parent'))
})
test('normal: exit codes 0 and 1 parse clean and finding responses respectively', () => {
  assert.deepEqual(parseAuditProcess({ status: 0, stdout: JSON.stringify(report()) }), report())
  assert.deepEqual(parseAuditProcess({ status: 1, stdout: JSON.stringify(fixture().full) }), fixture().full)
})
for (const [label, result] of [
  ['network failure', { status: 1, stdout: JSON.stringify({ error: { code: 'ECONNRESET' } }) }],
  ['timeout', { status: null, error: new Error('ETIMEDOUT') }],
  ['signal', { status: 0, signal: 'SIGTERM', stdout: JSON.stringify(report()) }],
  ['invalid JSON', { status: 0, stdout: '{' }],
  ['empty output', { status: 0, stdout: '' }],
  ['unexpected exit', { status: 2, stdout: JSON.stringify(report()) }],
  ['false clean exit', { status: 0, stdout: JSON.stringify(fixture().full) }],
  ['finding exit with no findings', { status: 1, stdout: JSON.stringify(report()) }],
]) test(`execution error: ${label} cannot pass`, () => assert.throws(() => parseAuditProcess(result)))

// Exercise the command entrypoint in an isolated project, including evidence
// preservation. Never fake npm in the real checkout or contact real accounts.
for (const mode of ['clean', 'findings', 'network', 'invalid-json']) {
  test(`integration: ${mode} preserves both scopes and the final decision`, () => {
    const root = mkdtempSync(join(tmpdir(), 'mkb-audit-test-'))
    try {
      mkdirSync(join(root, 'scripts'))
      for (const file of ['security-audit.mjs', 'security-audit-policy.mjs']) {
        copyFileSync(new URL(`../../scripts/${file}`, import.meta.url), join(root, 'scripts', file))
      }
      writeFileSync(join(root, 'package-lock.json'), JSON.stringify(fixture().lock))
      const fakeCli = join(root, 'fake-npm.cjs')
      const productionOutput = mode === 'network' ? JSON.stringify({ error: { code: 'ECONNRESET' } })
        : mode === 'invalid-json' ? '{' : mode === 'findings' ? JSON.stringify(fixture().full) : JSON.stringify(report())
      writeFileSync(fakeCli, `
        const production = process.argv.includes('--omit=dev');
        if (process.argv.includes('--version')) console.log('11.6.2');
        else {
          process.stdout.write(production ? ${JSON.stringify(productionOutput)} : ${JSON.stringify(JSON.stringify(report()))});
          process.exitCode = production && ${JSON.stringify(mode)} !== 'clean' ? 1 : 0;
        }
      `)
      const result = spawnSync(process.execPath, [join(root, 'scripts/security-audit.mjs')], {
        cwd: root, env: { ...process.env, npm_execpath: fakeCli }, encoding: 'utf8', timeout: 15_000,
      })
      assert.equal(result.status, mode === 'clean' ? 0 : 1, result.stderr)
      const evidence = join(root, '.security-audit')
      assert.equal(readFileSync(join(evidence, 'production.json'), 'utf8'), productionOutput)
      assert.deepEqual(JSON.parse(readFileSync(join(evidence, 'full.json'), 'utf8')), report())
      const execution = JSON.parse(readFileSync(join(evidence, 'execution.json'), 'utf8'))
      assert.equal(execution.audits.full.status, 0)
      assert.equal(JSON.parse(readFileSync(join(evidence, 'policy.json'), 'utf8')).ok, mode === 'clean')
    } finally {
      if (!resolve(root).startsWith(resolve(tmpdir()) + sep)) throw new Error('Unexpected test directory')
      rmSync(root, { recursive: true, force: true })
    }
  })
}

// Exercise the real, approved exception without relying on live registry data.
function deepmergeExceptionFixture() {
  // Preserve the November 12 policy as a historical test, not an active allowance.
  const { exceptions: historical, lock } = JSON.parse(readFileSync(new URL('../fixtures/audit-overlap-2026-11-05.json', import.meta.url), 'utf8'))
  const advisory = 'https://github.com/advisories/GHSA-gcqx-w48m-w2h4'
  const exceptions = historical.filter((entry) => entry.advisory === advisory)
    .map((entry) => ({ ...entry, expires: '2026-12-12T00:00:00.000Z' }))
  assert.equal(exceptions.length, 1)
  assert.equal(exceptions[0].advisory, advisory)
  assert.equal(exceptions[0].expires, '2026-12-12T00:00:00.000Z')
  assert.equal(exceptions[0].severity, 'low')
  assert.deepEqual(exceptions[0].packages, {
    deepmerge: { 'node_modules/deepmerge': '4.3.1' },
    '@rollup/plugin-node-resolve': { 'node_modules/@rollup/plugin-node-resolve': '16.0.3' },
    'workbox-build': { 'node_modules/workbox-build': '7.4.1' },
    'vite-plugin-pwa': { 'node_modules/vite-plugin-pwa': '1.3.0' },
  })
  return {
    production: report(),
    full: report({
      deepmerge: finding('deepmerge', 'low', [{ url: advisory, severity: 'low' }]),
      '@rollup/plugin-node-resolve': finding('@rollup/plugin-node-resolve', 'low', ['deepmerge']),
      'workbox-build': finding('workbox-build', 'low', ['@rollup/plugin-node-resolve']),
      'vite-plugin-pwa': finding('vite-plugin-pwa', 'low', ['workbox-build']),
    }),
    lock, exceptions, now: new Date('2026-11-12T00:00:00.000Z'),
  }
}
test('historical deepmerge exception allows exactly the four development findings', () => {
  const result = evaluateAudits(deepmergeExceptionFixture())
  assert.deepEqual(result, { ok: true, blocked: [], excepted: [
    'deepmerge', '@rollup/plugin-node-resolve', 'workbox-build', 'vite-plugin-pwa',
  ] })
})

test('historical exceptions cover the exact overlapping audit graph without granting unrelated findings', () => {
  // Freeze both sides of this historical policy test. Dependency upgrades must
  // not silently rewrite the old graph or require renewed production exceptions.
  const { exceptions, lock } = JSON.parse(readFileSync(new URL('../fixtures/audit-overlap-2026-11-05.json', import.meta.url), 'utf8'))
  const deepmerge = 'https://github.com/advisories/GHSA-gcqx-w48m-w2h4'
  const minimatch = 'https://github.com/advisories/GHSA-g3hv-75wg-m249'
  const glob = 'https://github.com/advisories/GHSA-3g3m-2fjr-6pw4'
  const nodes = (name) => [...new Set(exceptions.flatMap((entry) => Object.keys(entry.packages[name] ?? {})))]
  const item = (name, severity, via) => ({ name, severity, via, nodes: nodes(name) })
  const graph = {
    deepmerge: item('deepmerge', 'low', [{ url: deepmerge, severity: 'low' }]),
    '@rollup/plugin-node-resolve': item('@rollup/plugin-node-resolve', 'low', ['deepmerge']),
    minimatch: item('minimatch', 'moderate', [{ url: minimatch, severity: 'moderate' }]),
    glob: item('glob', 'moderate', [{ url: glob, severity: 'moderate' }, 'minimatch']),
    'workbox-build': item('workbox-build', 'moderate', ['@rollup/plugin-node-resolve', 'glob']),
    'vite-plugin-pwa': item('vite-plugin-pwa', 'moderate', ['workbox-build']),
    '@typescript-eslint/typescript-estree': item('@typescript-eslint/typescript-estree', 'moderate', ['minimatch']),
    '@typescript-eslint/parser': item('@typescript-eslint/parser', 'moderate', ['@typescript-eslint/typescript-estree']),
    '@typescript-eslint/utils': item('@typescript-eslint/utils', 'moderate', ['@typescript-eslint/typescript-estree']),
    '@typescript-eslint/type-utils': item('@typescript-eslint/type-utils', 'moderate', ['@typescript-eslint/typescript-estree', '@typescript-eslint/utils']),
    '@typescript-eslint/eslint-plugin': item('@typescript-eslint/eslint-plugin', 'moderate', ['@typescript-eslint/parser', '@typescript-eslint/type-utils', '@typescript-eslint/utils']),
    'typescript-eslint': item('typescript-eslint', 'moderate', ['@typescript-eslint/eslint-plugin', '@typescript-eslint/parser', '@typescript-eslint/typescript-estree', '@typescript-eslint/utils']),
  }
  const f = { production: report(), full: report(graph), exceptions, lock, now: new Date('2026-11-05T00:00:00.000Z') }
  assert.equal(evaluateAudits(f).ok, true)
  // Old allowances must not approve the same reported graph against new versions.
  const currentLock = JSON.parse(readFileSync(new URL('../../package-lock.json', import.meta.url), 'utf8'))
  const current = evaluateAudits({ ...f, lock: currentLock })
  assert.equal(current.ok, false)
  assert.ok(current.blocked.includes('full: glob'))
  assert.ok(current.blocked.includes('full: minimatch'))
  for (const advisory of [deepmerge, minimatch, glob]) {
    const missing = { ...f, exceptions: exceptions.filter(entry => entry.advisory !== advisory) }
    assert.equal(evaluateAudits(missing).ok, false)
    assert.ok(evaluateAudits(missing).blocked.includes('full: workbox-build'))
  }
  assert.equal(evaluateAudits({ ...f, now: new Date('2026-11-12T00:00:00.000Z') }).ok, false)
})
for (const [date, ok] of [
  ['2026-12-11T23:59:59.999Z', true],
  ['2026-12-12T00:00:00.000Z', false],
  ['2026-12-12T00:00:00.001Z', false],
]) test(`historical deepmerge exception expiry: ${date}`, () => {
  const f = deepmergeExceptionFixture(); f.now = new Date(date)
  assert.equal(evaluateAudits(f).ok, ok)
})
for (const [label, mutate] of Object.entries({
  'additional advisory propagates to all parents': (f) => {
    f.full.vulnerabilities.deepmerge.via.push({ url, severity: 'low' })
  },
  'production finding': (f) => { f.production = f.full },
  'runtime promotion': (f) => { delete f.lock.packages['node_modules/deepmerge'].dev },
  'version change': (f) => { f.lock.packages['node_modules/deepmerge'].version = '4.3.2' },
  'path change': (f) => {
    const path = 'node_modules/workbox-build/node_modules/deepmerge'
    f.lock.packages[path] = { version: '4.3.1', dev: true }
    f.full.vulnerabilities.deepmerge.nodes = [path]
  },
  'critical advisory': (f) => { f.full.vulnerabilities.deepmerge.via[0].severity = 'critical' },
})) test(`historical deepmerge exception rejects ${label}`, () => {
  const f = deepmergeExceptionFixture(); mutate(f)
  const result = evaluateAudits(f)
  assert.equal(result.ok, false)
  assert.equal(result.excepted.length, 0)
})
test('historical deepmerge exception does not allow an unrelated low finding', () => {
  const f = deepmergeExceptionFixture()
  f.lock.packages['node_modules/leaf'] = { version: '1.0.0', dev: true }
  f.full = report({ ...f.full.vulnerabilities, leaf: finding('leaf', 'low') })
  assert.deepEqual(evaluateAudits(f).blocked, ['full: leaf'])
})

for (const severity of ['moderate', 'high', 'critical']) {
  test(`historical deepmerge exception rejects advisory severity escalation to ${severity}`, () => {
    const f = deepmergeExceptionFixture()
    f.full.vulnerabilities.deepmerge.via[0].severity = severity
    assert.equal(evaluateAudits(f).ok, false)
    assert.equal(evaluateAudits(f).excepted.length, 0)
  })
  test(`historical deepmerge exception rejects package severity escalation to ${severity}`, () => {
    const f = deepmergeExceptionFixture()
    f.full.vulnerabilities.deepmerge.severity = severity
    f.full = report(f.full.vulnerabilities)
    assert.equal(evaluateAudits(f).ok, false)
    assert.equal(evaluateAudits(f).excepted.length, 0)
  })
}
test('invalid explicit exception severity fails closed', () => {
  const f = deepmergeExceptionFixture(); f.exceptions[0].severity = 'anything'
  assert.equal(evaluateAudits(f).ok, false)
})

test('active policy has no exceptions and blocks the historical deepmerge report', () => {
  const exceptions = JSON.parse(readFileSync(new URL('../../security-audit-exceptions.json', import.meta.url), 'utf8'))
  assert.deepEqual(exceptions, [])
  const result = evaluateAudits({ ...deepmergeExceptionFixture(), exceptions })
  assert.equal(result.ok, false)
  assert.deepEqual(result.blocked, [
    'full: deepmerge', 'full: @rollup/plugin-node-resolve', 'full: workbox-build', 'full: vite-plugin-pwa',
  ])
  assert.deepEqual(result.excepted, [])
})
for (const [name, advisory] of [
  ['glob', 'https://github.com/advisories/GHSA-3g3m-2fjr-6pw4'],
  ['minimatch', 'https://github.com/advisories/GHSA-g3hv-75wg-m249'],
]) test(`historical deepmerge exception blocks a reintroduced ${name} finding and its parents`, () => {
  const f = deepmergeExceptionFixture()
  const historical = JSON.parse(readFileSync(new URL('../fixtures/audit-overlap-2026-11-05.json', import.meta.url), 'utf8'))
  const entry = historical.exceptions.find(item => item.advisory === advisory)
  for (const path of Object.keys(entry.packages[name])) {
    f.lock.packages[path] = historical.lock.packages[path]
  }
  const graph = f.full.vulnerabilities
  graph[name] = { ...finding(name, 'moderate', [{ url: advisory, severity: 'moderate' }]), nodes: Object.keys(entry.packages[name]) }
  graph['workbox-build'].via.push(name)
  graph['workbox-build'].severity = 'moderate'
  graph['vite-plugin-pwa'].severity = 'moderate'
  f.full = report(graph)
  const result = evaluateAudits(f)
  assert.deepEqual(result.blocked, ['full: workbox-build', 'full: vite-plugin-pwa', `full: ${name}`])
  assert.deepEqual(result.excepted, ['deepmerge', '@rollup/plugin-node-resolve'])
})
for (const name of ['@rollup/plugin-node-resolve', 'workbox-build', 'vite-plugin-pwa']) {
  test(`historical deepmerge exception rejects changed ancestor version: ${name}`, () => {
    const f = deepmergeExceptionFixture()
    f.lock.packages[`node_modules/${name}`].version = '99.0.0'
    const result = evaluateAudits(f)
    assert.equal(result.ok, false)
    assert.ok(result.blocked.includes(`full: ${name}`))
  })
}
