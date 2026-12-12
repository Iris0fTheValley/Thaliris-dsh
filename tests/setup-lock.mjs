// node --test tests/setup-lock.mjs (CPython >= 3.11, no network or host profile)
import assert from 'node:assert/strict'
import { fork, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { createRuntimeSetup, packageTreeSha256, SETUP_CODES } from '../setup.mjs'

function options(home) {
  return {
    config: { authorityDirectory: home },
    lockPath: join(home, 'pin.json'),
    env: { ...process.env, DSH_HOME: home, THALIRIS_CORE_TARBALL: '', THALIRIS_PYTHON: '' },
    fetch: async () => new Response(readFileSync(join(home, 'core.tgz'))),
  }
}

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'thaliris-setup-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }))
  const files = {
    '__init__.py': '__version__ = "1.2.3"', 'core.py': '_STATE_SCHEMA_VERSION = 7',
    'authority.py': '', 'errors.py': '', 'identity.py': '', 'identity_basis.py': '',
  }
  const archive = join(home, 'core.tgz')
  const built = spawnSync(process.platform === 'win32' ? 'python.exe' : 'python3', ['-I', '-c', `
import io, json, sys, tarfile
with tarfile.open(sys.argv[1], "w:gz") as tar:
    def add(name, body):
        data = body.encode()
        info = tarfile.TarInfo("repo/" + name)
        info.size = len(data)
        tar.addfile(info, io.BytesIO(data))
    add("pyproject.toml", 'version = "1.2.3"')
    for name, text in json.loads(sys.argv[2]).items():
        add("src/thaliris/" + name, text)
print("%d.%d" % sys.version_info[:2])
`, archive, JSON.stringify(files)], { encoding: 'utf8', windowsHide: true })
  assert.equal(built.status, 0, built.stderr)
  writeFileSync(join(home, 'pin.json'), JSON.stringify({
    repository: 'test/core', commit: 'b'.repeat(40), version: '1.2.3', state_schema_version: 7,
    source: { sha256: createHash('sha256').update(readFileSync(archive)).digest('hex') },
    package_tree_sha256: packageTreeSha256(Object.entries(files).map(([path, body]) => ({ path, body }))),
  }))
  return {
    home, lock: join(home, 'provision.lock'), manifest: join(home, 'runtime.json'),
    prefix: join(home, `runtime-1.2.3-py${built.stdout.trim()}`),
    setup: overrides => createRuntimeSetup({ ...options(home), ...overrides }),
  }
}

if (process.argv[2] === 'installer') {
  const config = options(process.argv[3])
  const setup = createRuntimeSetup({ ...config, fetch: async () => {
    process.send('locked')
    const [action] = await once(process, 'message')
    if (action === 'crash') process.exit(42)
    return config.fetch()
  } })
  process.send(await setup.prepare())
  process.disconnect()
} else {
  async function installer(t, home) {
    const child = fork(new URL(import.meta.url), ['installer', home], { windowsHide: true, execArgv: [] })
    t.after(() => { if (child.exitCode === null) child.kill() })
    const [first] = await once(child, 'message', { signal: AbortSignal.timeout(10000) })
    assert.equal(first, 'locked', JSON.stringify(first))
    return child
  }

  test('an old live owner survives contention and the peer verifies its published runtime', async t => {
    const { home, setup, lock, prefix, manifest } = fixture(t)
    const owner = await installer(t, home)
    utimesSync(lock, 1, 1)
    const bytes = readFileSync(lock)
    const peer = setup({ fetch: async () => { throw Error('peer must not fetch') } })
    const pending = peer.prepare()
    const signal = AbortSignal.timeout(10000)
    while (peer.status().step !== 'wait-for-lock' && peer.busy()) await delay(10, undefined, { signal })
    assert.equal(peer.status().step, 'wait-for-lock')
    assert.deepEqual(readFileSync(lock), bytes)
    const result = once(owner, 'message', { signal })
    const exit = once(owner, 'exit', { signal })
    owner.send('finish')
    const [first] = await result
    assert.equal(first.provisioned, true, JSON.stringify(first))
    assert.equal((await exit)[0], 0)
    const second = await pending
    assert.equal(second.verified, true, JSON.stringify(second))
    assert.equal(second.already, true)
    assert.equal(second.runtime.source, 'recorded')
    assert.equal(second.runtime.pythonExecutable, first.runtime.pythonExecutable)
    assert.equal(JSON.parse(readFileSync(manifest)).runtime.prefix, prefix)
    assert.equal(existsSync(lock), false)
    assert.equal(readdirSync(home).filter(name => name.startsWith('runtime-')).length, 1)
    // A valid version and import alone do not prove a matching package.
    writeFileSync(join(second.runtime.corePath, 'thaliris', 'identity.py'), '# changed')
    assert.equal((await setup().recheck()).code, SETUP_CODES.coreVerifyFailed)
    assert.equal((await setup().prepare()).provisioned, true)
    assert.equal(JSON.parse(readFileSync(manifest)).runtime.prefix, prefix + '-repair')
    assert.equal(readFileSync(join(second.runtime.corePath, 'thaliris', 'identity.py'), 'utf8'), '# changed')
    const repair = JSON.parse(readFileSync(manifest)).corePath
    writeFileSync(join(repair, 'thaliris', 'identity.py'), '# changed again')
    assert.equal((await setup().prepare()).code, SETUP_CODES.coreInstallFailed)
    assert.equal(readFileSync(join(repair, 'thaliris', 'identity.py'), 'utf8'), '# changed again')
    assert.equal(readdirSync(home).filter(name => name.startsWith('runtime-')).length, 2)
  })

  test('a settings change while waiting for the lock re-verifies the new authority for all callers', async t => {
    const a = fixture(t), b = fixture(t)
    const installed = await a.setup({ config: { authorityDirectory: b.home } }).ensure()
    writeFileSync(a.lock, 'other owner')
    const config = { authorityDirectory: a.home }
    const setup = a.setup({ config, fetch: async () => { throw Error('obsolete authority must not install') } })
    const first = setup.ensure()
    const signal = AbortSignal.timeout(10000)
    while (setup.status().step !== 'wait-for-lock' && setup.busy()) await delay(10, undefined, { signal })
    assert.equal(setup.status().step, 'wait-for-lock')
    config.authorityDirectory = b.home
    const second = setup.ensure()
    for (const result of await Promise.all([first, second])) {
      assert.equal(result.runtime.authorityDirectory, b.home)
      assert.equal(result.runtime.pythonExecutable, installed.runtime.pythonExecutable)
      assert.equal(result.runtime.source, 'recorded')
      assert.equal(result.runtime, (await setup.ensure()).runtime)
    }
    assert.equal(setup.generation(), 1)
    assert.equal(existsSync(a.manifest), false)
    assert.equal(readFileSync(a.lock, 'utf8'), 'other owner')
    config.pythonExecutable = installed.runtime.pythonExecutable
    config.corePath = join(b.home, 'missing-core')
    assert.equal(setup.status().verified, false)
    config.corePath = installed.runtime.corePath
    const pending = setup.recheck()
    config.pythonExecutable = join(b.home, 'missing-python')
    const stale = await pending
    assert.equal(stale.verified, false)
    assert.equal(stale.code, SETUP_CODES.coreVerifyFailed)
    assert.equal(setup.generation(), 1)
    await assert.rejects(setup.ensure(), { code: SETUP_CODES.coreVerifyFailed })
  })

  test('continued settings changes stop the shared flight and a later request can recover', async t => {
    const a = fixture(t)
    const config = { authorityDirectory: a.home }
    let fetches = 0
    const setup = a.setup({ config, fetch: async () => {
      config.authorityDirectory = join(a.home, 'next-' + ++fetches)
      if (fetches > 2) throw Error('unexpected extra retry')
      return options(a.home).fetch()
    } })
    const result = await setup.prepare()
    assert.equal(result.ok, false)
    assert.equal(result.verified, false)
    assert.equal(result.code, 'THALIRIS_RUNTIME_NOT_READY')
    assert.equal(fetches, 2)
    assert.equal(setup.busy(), false)
    assert.equal(setup.generation(), 0)
    for (const home of [a.home, join(a.home, 'next-1')]) {
      assert.equal(existsSync(join(home, 'runtime.json')), false)
      assert.equal(existsSync(join(home, 'provision.lock')), false)
    }
    config.authorityDirectory = a.home
    assert.equal((await setup.ensure()).runtime.authorityDirectory, a.home)
  })

  test('a single manual path is included in the verified pair even on first install', async t => {
    const a = fixture(t), b = fixture(t)
    const { runtime } = await a.setup().ensure()
    const setup = b.setup({ config: { authorityDirectory: b.home, corePath: runtime.corePath } })
    const result = await setup.ensure()
    assert.equal(result.provisioned, true)
    assert.equal(result.runtime.corePath, runtime.corePath)
    assert.equal(result.runtime.pythonExecutable, JSON.parse(readFileSync(b.manifest)).pythonExecutable)
    assert.equal((await setup.recheck()).runtime.corePath, runtime.corePath)
  })

  test('a crashed local owner is reclaimed once and unknown runtime directories survive', async t => {
    const { home, setup, lock, prefix } = fixture(t)
    const owner = await installer(t, home)
    const exit = once(owner, 'exit')
    owner.send('crash')
    assert.equal((await exit)[0], 42)
    assert.equal(existsSync(lock), true)
    for (const dir of [prefix, join(home, 'runtime-not-ours')]) {
      mkdirSync(dir)
      writeFileSync(join(dir, 'keep'), 'owned elsewhere')
    }
    const results = await Promise.all([setup().prepare(), setup().prepare(), setup().prepare()])
    assert.ok(results.every(result => result.verified), JSON.stringify(results))
    assert.equal(results.filter(result => result.provisioned).length, 1)
    assert.equal(readdirSync(home).some(name => name.startsWith('provision.lock')), false)
    for (const dir of [prefix, join(home, 'runtime-not-ours')]) assert.equal(readFileSync(join(dir, 'keep'), 'utf8'), 'owned elsewhere')
  })

  test('live, unknown, legacy and foreign locks time out without deletion or fetch', async t => {
    const { home, setup, lock } = fixture(t)
    const legacy = { pid: process.pid, started_at: new Date().toISOString(), host: process.platform }
    const local = { ...legacy, kind: 'thaliris-provision-v1', hostname: hostname(), token: randomUUID() }
    for (const bytes of ['unknown', '', JSON.stringify(legacy), JSON.stringify(local), JSON.stringify({ ...local, hostname: 'foreign-host', pid: 2147483647 })]) {
      writeFileSync(lock, bytes)
      utimesSync(lock, 1, 1)
      const result = await setup({ lockWaitMs: 60 }).prepare()
      assert.equal(result.code, SETUP_CODES.runtimeProvisioning)
      assert.equal(readFileSync(lock, 'utf8'), bytes)
      assert.equal(existsSync(join(home, 'cache')), false)
    }
  })

  test('a replaced lock survives release and a failed fetch preserves existing bytes', async t => {
    const { home, setup, lock, prefix, manifest } = fixture(t)
    mkdirSync(prefix)
    writeFileSync(join(prefix, 'keep'), 'original')
    const failed = await setup({ fetch: async () => new Response('corrupt') }).prepare()
    assert.equal(failed.code, SETUP_CODES.sourceHashMismatch)
    assert.equal(existsSync(lock), false)
    assert.equal(readFileSync(join(prefix, 'keep'), 'utf8'), 'original')
    const changed = await setup({ fetch: async () => {
      writeFileSync(lock, 'somebody else')
      return options(home).fetch()
    } }).prepare()
    assert.equal(changed.code, SETUP_CODES.runtimeProvisioning)
    assert.equal(readFileSync(lock, 'utf8'), 'somebody else')
    assert.equal(existsSync(manifest), false)
    assert.equal(existsSync(prefix + '-repair'), false)
  })

  test('failed schema verification cleans only this attempt and preserves unrecognized cache bytes', async t => {
    const { home, setup, lock, prefix, manifest } = fixture(t)
    const pin = JSON.parse(readFileSync(options(home).lockPath))
    writeFileSync(options(home).lockPath, JSON.stringify({ ...pin, state_schema_version: 8 }))
    mkdirSync(join(home, 'cache'))
    const cache = join(home, 'cache', `core-${pin.commit}.tar.gz`)
    writeFileSync(cache, 'unknown')
    const result = await setup().prepare()
    assert.equal(result.code, SETUP_CODES.coreVersionMismatch)
    assert.equal(readFileSync(cache, 'utf8'), 'unknown')
    for (const path of [prefix, lock, manifest]) assert.equal(existsSync(path), false)
  })
}
