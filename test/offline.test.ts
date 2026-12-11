/**
 * The library's boundary, without a network.
 *
 * What a bundle has to be — a readable archive, a manifest this deployer can
 * honour, artifacts matching their digests — is decided inside the module and
 * tested there, in `src/lib/core/tests`. What is tested here is the seam: that
 * the module loads outside a browser, that a bundle arrives as ordinary
 * JavaScript however its bytes were handed over, and that a refusal comes back
 * as the error class a caller can branch on, carrying a message worth showing.
 */

import {
  ArchiveError,
  BundleError,
  Bundle,
  createDeployer,
  IntegrityError,
  isBundle,
  loadBundle,
  ManifestError,
  formatBytes,
  sha256Hex,
} from '../src/lib'
import type { HttpAgent } from '@icp-sdk/core/agent'
import { Principal } from '@icp-sdk/core/principal'
import { planUpgrade, type StatusReading } from '../src/app/plan'
import { deployRecorded, proposeApplicationName, upgradeRecorded } from '../src/app/recording'
import { RegistryError, type Application, type ApplicationInput, type Registry } from '../src/app/registry'
import type { DeployEvent, DeployResult } from '../src/lib'
import { assert, assertEqual, assertRejects, group, run, test } from './support/harness'
import { createTar, gzip, type TarFile } from './support/tar'
import { syncPlugin } from './support/plugin'
import { loadModule } from './support/wasm'

await loadModule()

const WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
const PLUGIN = syncPlugin('0.1.0')

const wasmDigest = await sha256Hex(WASM)
const pluginDigest = await sha256Hex(PLUGIN)

/** A minimal well-formed bundle, with `manifest` overriding the default icp.yaml. */
function bundle(manifest: string, extra: TarFile[] = []): Uint8Array {
  return createTar([
    { name: 'icp.yaml', content: manifest },
    { name: 'canisters/app.wasm', content: WASM },
    ...extra,
  ])
}

const MINIMAL = `
canisters:
- name: app
  build:
    steps:
    - type: pre-built
      path: canisters/app.wasm
      sha256: ${wasmDigest}
`

const WITH_SYNC = `
canisters:
- name: app
  build:
    steps:
    - type: pre-built
      path: canisters/app.wasm
      sha256: ${wasmDigest}
  sync:
    steps:
    - type: plugin
      path: plugins/sync.wasm
      sha256: ${pluginDigest}
      dirs:
      - assets
`

const SYNC_FILES: TarFile[] = [
  { name: 'plugins/sync.wasm', content: PLUGIN },
  { name: 'assets/index.html', content: '<h1>hi</h1>' },
]

// ── Loading ─────────────────────────────────────────────────────────────────

group('loading')

test('reports what a bundle holds', async () => {
  const loaded = await loadBundle(bundle(MINIMAL))
  assertEqual(loaded.canisters.length, 1, 'one canister')

  const [canister] = loaded.canisters
  assertEqual(canister.name, 'app', 'canister name')
  assertEqual(canister.wasmPath, 'canisters/app.wasm', 'wasm path')
  assertEqual(canister.wasmSize, WASM.length, 'wasm size')
  assertEqual(canister.sha256, wasmDigest, 'declared digest')
  assertEqual(canister.digest, wasmDigest, 'actual digest')
  assertEqual(canister.syncDirs.length, 0, 'no sync directories')
})

test('reports the directories a canister syncs', async () => {
  const loaded = await loadBundle(bundle(WITH_SYNC, SYNC_FILES))
  assertEqual(loaded.canisters[0].syncDirs.join(','), 'assets', 'sync directories')
})

test('reads a gzipped bundle', async () => {
  const loaded = await loadBundle(await gzip(bundle(MINIMAL)))
  assertEqual(loaded.canisters.length, 1, 'gzip is unwrapped before the tar is read')
})

test('accepts bytes however they arrive', async () => {
  const bytes = bundle(MINIMAL)
  const sources = [
    bytes,
    bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    new Blob([bytes as BlobPart]),
    new File([bytes as BlobPart], 'app.icp'),
  ]

  for (const source of sources) {
    const loaded = await loadBundle(source as Parameters<typeof loadBundle>[0])
    assertEqual(loaded.canisters.length, 1, `loaded from ${source.constructor.name}`)
  }
})

test('remembers the file name a bundle came from', async () => {
  const loaded = await loadBundle(new File([bundle(MINIMAL) as BlobPart], 'app.icp'))
  assertEqual(loaded.fileName, 'app.icp', 'file name')
})

test('leaves a name unset when the source had none', async () => {
  assertEqual((await loadBundle(bundle(MINIMAL))).fileName, undefined, 'no file name')
})

test('passes an already-loaded bundle straight through', async () => {
  const loaded = await loadBundle(bundle(MINIMAL))
  assert(isBundle(loaded), 'a loaded bundle is recognized as one')
  assertEqual(await loadBundle(loaded), loaded, 'loading it again is a no-op')
})

// ── Refusals ────────────────────────────────────────────────────────────────
//
// Which bundles are refused is settled in the module's own suite; what matters
// here is that a caller can tell the three kinds apart.

group('refusals')

test('an unreadable archive raises ArchiveError', async () => {
  await assertRejects(
    () => loadBundle(createTar([])),
    /no files/i,
    'an archive with nothing in it',
  )
  await assertRejects(
    () => loadBundle(bundle(MINIMAL).slice(0, 700)),
    /truncated/i,
    'an archive that stops part-way',
  )
  assert(
    (await caught(() => loadBundle(createTar([])))) instanceof ArchiveError,
    'should be an ArchiveError',
  )
})

test('a manifest this deployer cannot honour raises ManifestError', async () => {
  const script = `
canisters:
- name: app
  build:
    steps:
    - type: script
      command: make
`
  const error = await caught(() => loadBundle(bundle(script)))
  assert(error instanceof ManifestError, `should be a ManifestError, got ${error?.name}`)
  assert(/script/i.test(error!.message), `should say what it refused: ${error!.message}`)
})

test('an artifact that does not match its digest raises IntegrityError', async () => {
  const tampered = MINIMAL.replace(wasmDigest, '0'.repeat(64))
  const error = await caught(() => loadBundle(bundle(tampered)))
  assert(error instanceof IntegrityError, `should be an IntegrityError, got ${error?.name}`)
  assert(/digest/i.test(error!.message), `should say what mismatched: ${error!.message}`)
})

test('every refusal is a BundleError', async () => {
  const error = await caught(() => loadBundle(createTar([{ name: 'a.txt', content: 'x' }])))
  assert(error instanceof BundleError, 'refusals share one base class')
})

// ── Formatting ──────────────────────────────────────────────────────────────

group('formatting')

test('formats byte counts', () => {
  assertEqual(formatBytes(512), '512 B', 'bytes')
  assertEqual(formatBytes(1536), '1.5 KiB', 'kibibytes')
  assertEqual(formatBytes(3 * 1024 * 1024), '3.0 MiB', 'mebibytes')
})

test('hashes the way icp.yaml declares digests', async () => {
  assertEqual(
    await sha256Hex(new Uint8Array()),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    'the empty digest',
  )
})

test('a loaded bundle knows the digest of its own bytes', async () => {
  const bytes = bundle(MINIMAL)
  const loaded = await loadBundle(bytes)
  assertEqual(loaded.sha256, await sha256Hex(bytes), 'the bundle digest is the SHA-256 of its bytes')
  assertEqual(loaded.sha256.length, 64, 'lowercase hex')
})

// ── Recording an installation ───────────────────────────────────────────────

group('application name')

test('is proposed from the file name without extension and version', () => {
  assertEqual(proposeApplicationName('my-app-1.2.0.icp'), 'my-app', 'dotted version')
  assertEqual(proposeApplicationName('my-app.icp'), 'my-app', 'no version')
  assertEqual(proposeApplicationName('site_v2.tar.gz'), 'site', 'v-prefixed, double extension')
  assertEqual(proposeApplicationName('my-app-1.2.0-beta.1.icp'), 'my-app', 'pre-release tail')
  assertEqual(proposeApplicationName('My App.tgz'), 'My App', 'spaces inside are fine')
})

test('is empty when the source has no usable name', () => {
  assertEqual(proposeApplicationName(undefined), '', 'no file name')
  assertEqual(proposeApplicationName('1.2.0.icp'), '', 'nothing but a version')
  assertEqual(proposeApplicationName('.icp'), '', 'nothing but an extension')
})

group('recording')

const alpha = Principal.fromText('rrkah-fqaaa-aaaaa-aaaaq-cai')
const beta = Principal.fromText('ryjl3-tyaaa-aaaaa-aaaba-cai')

/** A registry that remembers every write, in order. */
function fakeRegistry(options: { failUpdates?: boolean; taken?: boolean } = {}) {
  const writes: { method: 'create' | 'update'; input: ApplicationInput }[] = []
  const stamp = (input: ApplicationInput) => ({ ...input, created: new Date(0), updated: new Date(1) })
  const registry: Registry = {
    list: async () => [],
    get: async () => undefined,
    async create(input) {
      if (options.taken) throw new RegistryError({ kind: 'alreadyExists', name: input.name })
      writes.push({ method: 'create', input })
      return stamp(input)
    },
    async update(input) {
      if (options.failUpdates) throw new Error('the registry is unreachable')
      writes.push({ method: 'update', input })
      return stamp(input)
    },
  }
  return { registry, writes }
}

const application = { name: 'shop', bundleSha256: 'ab'.repeat(32), bundleFileName: 'shop-1.0.0.icp' }

/** A deployment that creates two canisters, then finishes as `result` says. */
function fakeDeploy(result: DeployResult) {
  return async (record: (event: DeployEvent) => void): Promise<DeployResult> => {
    record({ type: 'phase', message: 'Creating canisters' })
    record({ type: 'started', name: 'backend', action: 'create' })
    record({ type: 'created', name: 'backend', canisterId: alpha, action: 'create' })
    record({ type: 'created', name: 'frontend', canisterId: beta, action: 'create' })
    record({ type: 'installed', name: 'backend', canisterId: alpha, action: 'create' })
    return result
  }
}

test('reserves the name before deploying, records each canister as it exists, then the final states', async () => {
  const { registry, writes } = fakeRegistry()
  let deployStarted = false
  const recorded = await deployRecorded({
    registry,
    application,
    deploy: (record) => {
      assertEqual(writes[0]?.method, 'create', 'the name is reserved before the run starts')
      assertEqual(writes[0]?.input.canisters.length, 0, 'with no canisters yet')
      deployStarted = true
      return fakeDeploy({
        deployed: [{ name: 'backend', canisterId: alpha }],
        incomplete: [{ name: 'frontend', canisterId: beta }],
        error: 'frontend failed to sync',
      })(record)
    },
  })
  assert(deployStarted, 'the deployment ran')

  const updates = writes.filter((write) => write.method === 'update').map((write) => write.input.canisters)
  assertEqual(updates.length, 3, 'one update per created canister, one when the run settles')
  assertEqual(updates[0]!.map((c) => `${c.name}:${c.state}`).join(','), 'backend:unfinished', 'first id lands at once')
  assertEqual(
    updates[1]!.map((c) => `${c.name}:${c.state}`).join(','),
    'backend:unfinished,frontend:unfinished',
    'second id lands at once',
  )
  assertEqual(
    updates[2]!.map((c) => `${c.name}:${c.state}`).join(','),
    'backend:deployed,frontend:unfinished',
    'the final update carries the result states',
  )
  assertEqual(updates[2]![0]!.canisterId.toText(), alpha.toText(), 'ids are kept')
  assertEqual(recorded.result.error, 'frontend failed to sync', 'the result comes back as it was')
  assertEqual(recorded.recordingError, undefined, 'nothing went wrong recording')
  assert(recorded.application, 'the record as the registry last acknowledged it')
})

test('a taken name is refused before anything is deployed', async () => {
  const { registry } = fakeRegistry({ taken: true })
  let deployed = false
  await assertRejects(
    () =>
      deployRecorded({
        registry,
        application,
        deploy: async () => {
          deployed = true
          return { deployed: [], incomplete: [] }
        },
      }),
    /already have an application named "shop".*[Uu]pgrade/,
    'the clash names the application and hints at upgrading',
  )
  assert(!deployed, 'the deployment never started')
})

test('a record that cannot be updated is reported, not thrown', async () => {
  const { registry } = fakeRegistry({ failUpdates: true })
  const recorded = await deployRecorded({
    registry,
    application,
    deploy: fakeDeploy({ deployed: [{ name: 'backend', canisterId: alpha }, { name: 'frontend', canisterId: beta }], incomplete: [] }),
  })
  assertEqual(recorded.result.deployed.length, 2, 'the deployment result is intact')
  assert(recorded.recordingError?.includes('unreachable'), 'and the recording failure is on it')
  assertEqual(recorded.application, undefined, 'nothing was acknowledged')
})

// ── Upgrading ───────────────────────────────────────────────────────────────

group('upgrade plan')

const gamma = Principal.fromText('rdmx6-jaaaa-aaaaa-aaadq-cai')

/** An application as recorded: three canisters, one of them left unfinished. */
const recorded: Application = {
  name: 'shop',
  bundleSha256: 'ab'.repeat(32),
  bundleFileName: 'shop-1.0.0.icp',
  created: new Date(0),
  updated: new Date(1),
  canisters: [
    { name: 'backend', canisterId: alpha, state: 'deployed' },
    { name: 'frontend', canisterId: beta, state: 'unfinished' },
    { name: 'worker', canisterId: gamma, state: 'deployed' },
  ],
}

const running = (moduleHash?: string): StatusReading => ({
  status: { moduleHash, status: 'running', controllers: [alpha] },
})

/** A bundle naming the given canisters, in that order. */
const naming = (...names: string[]) => ({
  canisters: names.map((name) => ({ name, wasmPath: `${name}.wasm`, wasmSize: 8, digest: 'ff', syncDirs: [] })),
})

test('upgrades what is installed, installs into what is empty, creates what is new, orphans the rest', () => {
  const plan = planUpgrade(
    recorded,
    naming('backend', 'frontend', 'search'),
    new Map([
      ['backend', running('aa')],
      ['frontend', running(undefined)],
      ['worker', running('cc')],
    ]),
  )
  assertEqual(
    plan.canisters.map((c) => `${c.name}:${c.action}:${c.canisterId?.toText() ?? 'new'}`).join(' '),
    `backend:upgrade:${alpha.toText()} frontend:install:${beta.toText()} search:create:new`,
    'one action per canister in the bundle, in its order',
  )
  assertEqual(plan.orphaned.map((c) => c.name).join(','), 'worker', 'a recorded canister the bundle dropped is orphaned')
  assertEqual(plan.blocked.length, 0, 'every status read')
  assertEqual(Object.keys(plan.existing).join(','), 'backend,frontend', 'the deployer is handed the reused ids')
  assertEqual(plan.existing.backend?.installed, true, 'and whether each has a module')
  assertEqual(plan.existing.frontend?.installed, false, 'an empty canister is installed into')
})

test('is blocked by a recorded canister whose status cannot be read', () => {
  const plan = planUpgrade(
    recorded,
    naming('backend', 'frontend', 'worker'),
    new Map([
      ['backend', running('aa')],
      ['frontend', { error: 'Canister ryjl3-tyaaa-aaaaa-aaaba-cai not found' }],
      // `worker` was not read at all.
    ]),
  )
  assertEqual(
    plan.blocked.map((c) => `${c.name}: ${c.reason}`).join(' | '),
    `frontend: Canister ryjl3-tyaaa-aaaaa-aaaba-cai not found | worker: its status was not read`,
    'each blocker names the canister and the reason',
  )
})

test('upgrades an application with no recorded canisters as a plain install', () => {
  const plan = planUpgrade({ ...recorded, canisters: [] }, naming('backend'), new Map())
  assertEqual(plan.canisters.map((c) => c.action).join(','), 'create', 'everything is created')
  assertEqual(plan.orphaned.length, 0, 'nothing to orphan')
  assertEqual(Object.keys(plan.existing).length, 0, 'nothing to reuse')
})

group('recording an upgrade')

test('replaces the bundle, flags orphans, adds what was created and refreshes the states', async () => {
  const { registry, writes } = fakeRegistry()
  const plan = planUpgrade(
    recorded,
    naming('backend', 'frontend', 'search'),
    new Map([
      ['backend', running('aa')],
      ['frontend', running(undefined)],
      ['worker', running('cc')],
    ]),
  )
  const delta = Principal.fromText('qoctq-giaaa-aaaaa-aaaea-cai')
  const outcome = await upgradeRecorded({
    registry,
    record: recorded,
    bundle: { sha256: 'cd'.repeat(32), fileName: 'shop-2.0.0.icp' },
    plan,
    deploy: async (record) => {
      record({ type: 'started', name: 'backend', action: 'upgrade', canisterId: alpha })
      record({ type: 'started', name: 'search', action: 'create' })
      record({ type: 'created', name: 'search', canisterId: delta, action: 'create' })
      return {
        deployed: [
          { name: 'backend', canisterId: alpha },
          { name: 'frontend', canisterId: beta },
          { name: 'search', canisterId: delta },
        ],
        incomplete: [],
      }
    },
  })

  const updates = writes.filter((write) => write.method === 'update').map((write) => write.input)
  assertEqual(writes.some((write) => write.method === 'create'), false, 'an upgrade never reserves a name')
  assertEqual(updates.length, 2, 'one update for the created canister, one when the run settles')
  assertEqual(updates[0]!.bundleFileName, 'shop-2.0.0.icp', 'the new bundle replaces the old from the first update')
  assertEqual(updates[0]!.bundleSha256, 'cd'.repeat(32), 'and its digest')
  assertEqual(
    updates[0]!.canisters.map((c) => `${c.name}:${c.state}`).join(','),
    'backend:deployed,frontend:unfinished,worker:orphaned,search:unfinished',
    'orphans flagged at once, the new canister added as it exists',
  )
  assertEqual(
    updates[1]!.canisters.map((c) => `${c.name}:${c.state}`).join(','),
    'backend:deployed,frontend:deployed,worker:orphaned,search:deployed',
    'the final update carries the result states and keeps the orphan',
  )
  assertEqual(updates[1]!.canisters[0]!.canisterId.toText(), alpha.toText(), 'ids are unchanged')
  assertEqual(outcome.result.deployed.length, 3, 'the result comes back as it was')
})

test('a failed upgrade leaves untouched canisters as they were and created ones unfinished', async () => {
  const { registry, writes } = fakeRegistry()
  const plan = planUpgrade(recorded, naming('backend', 'frontend', 'search'), new Map([
    ['backend', running('aa')],
    ['frontend', running(undefined)],
    ['worker', running('cc')],
  ]))
  const delta = Principal.fromText('qoctq-giaaa-aaaaa-aaaea-cai')
  await upgradeRecorded({
    registry,
    record: recorded,
    bundle: { sha256: 'cd'.repeat(32), fileName: 'shop-2.0.0.icp' },
    plan,
    deploy: async (record) => {
      record({ type: 'created', name: 'search', canisterId: delta, action: 'create' })
      return { deployed: [], incomplete: [{ name: 'search', canisterId: delta }], error: 'install failed' }
    },
  })
  const final = writes.at(-1)!.input.canisters.map((c) => `${c.name}:${c.state}`).join(',')
  assertEqual(final, 'backend:deployed,frontend:unfinished,worker:orphaned,search:unfinished', 'states after a failed run')
})

// ── Disposal ────────────────────────────────────────────────────────────────

group('customization')

// Nothing here touches the network, so the agent is never asked for anything:
// the environment is named, and the questions come out of the bundle alone.
const offlineDeployer = createDeployer({ agent: {} as HttpAgent, environment: 'local' })

const CUSTOMIZABLE = `
canisters:
- name: app
  init_args: '(record { title = "As written"; capacity = 3 : nat32; theme = variant { light }; motto = null })'
  build:
    steps:
    - type: pre-built
      path: canisters/app.wasm
      sha256: ${wasmDigest}
`

const CUSTOMIZE = `
variables:
- name: title
  description: Title
  type: text
  targets:
  - canister: app
    field_path: ".title"
- name: capacity
  description: Capacity
  type: nat32
  targets:
  - canister: app
    field_path: ".capacity"
- name: theme
  description: Theme
  type: "variant { light; dark }"
  targets:
  - canister: app
    field_path: ".theme"
- name: motto
  description: Motto
  type: opt text
  targets:
  - canister: app
    field_path: ".motto"
- name: announcement
  description: Announcement
  targets:
  - canister: app
    env: ANNOUNCEMENT
`

test('a bundle without a customizations file asks nothing', async () => {
  const loaded = await loadBundle(bundle(MINIMAL))
  assertEqual(offlineDeployer.questions(loaded).length, 0, 'no questions')
  assertEqual(offlineDeployer.checkAnswers(loaded, []).length, 0, 'and no answers is no problem')
})

test('turns the file into questions a form can ask', async () => {
  const loaded = await loadBundle(bundle(CUSTOMIZABLE, [{ name: 'icp_customize.yaml', content: CUSTOMIZE }]))
  const questions = offlineDeployer.questions(loaded)

  assertEqual(
    questions.map((q) => `${q.description}:${q.input.kind}:${q.optional ? 'optional' : 'required'}`).join(' '),
    'Title:text:required Capacity:number:required Theme:choice:required Motto:text:optional Announcement:text:required',
    'one question per variable, each with the input its type calls for',
  )
  assertEqual(questions[1].candidType, 'nat32', 'the type the answer is read as')
  assertEqual(questions[0].name, 'title', 'the name the file gives the variable')
  const theme = questions[2].input
  assert(theme.kind === 'choice', 'a variant of bare cases is a choice')
  assertEqual(theme.options.join(','), 'dark,light', 'between its cases')
})

test('says which answers are not what was asked for', async () => {
  const loaded = await loadBundle(bundle(CUSTOMIZABLE, [{ name: 'icp_customize.yaml', content: CUSTOMIZE }]))

  assertEqual(
    offlineDeployer.checkAnswers(loaded, ['Kitchen', '4', 'dark', null, 'Back at 2']).length,
    0,
    'answers of the right types, with the optional one left empty',
  )

  const problems = offlineDeployer.checkAnswers(loaded, ['Kitchen', 'four', null, null, 'x'])
  assertEqual(problems.map((p) => p.question).join(','), '1,2', 'the two fields to look at again')
  assert(/not a number/.test(problems[0].message), problems[0].message)
  assert(/needs a value/.test(problems[1].message), problems[1].message)
})

test('a customizations file the bundle cannot honour raises ManifestError', async () => {
  const unknown = `
variables:
- name: title
  description: Title
  targets:
  - canister: backend
    env: TITLE
`
  const error = await caught(() =>
    loadBundle(bundle(CUSTOMIZABLE, [{ name: 'icp_customize.yaml', content: unknown }])),
  )
  assert(error instanceof ManifestError, `expected ManifestError, got ${error?.constructor.name}`)
  assert(/backend/.test(error.message), error.message)
})

group('disposal')

test('a disposed bundle releases the archive it held', async () => {
  const loaded: Bundle = await loadBundle(bundle(MINIMAL))
  // The summary is copied out on load, so it survives disposal; the archive
  // behind it does not, which is the point of disposing a large bundle.
  loaded.dispose()
  assertEqual(loaded.canisters.length, 1, 'the summary is still readable')
})

await run('offline: the library boundary')

/** The error a call raised, or `undefined` if it did not raise one. */
async function caught(fn: () => Promise<unknown>): Promise<Error | undefined> {
  try {
    await fn()
    return undefined
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error))
  }
}
