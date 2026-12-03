import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { WebSocket } from 'ws'
import type { Liveness } from './hub.ts'
import { addToken, addUser, listTokens, revokeToken, seedEnv } from './users.ts'
import { startServer } from './index.ts'
import { DEFAULT_USER, MAX_RECORD_BYTES, migrate, openStore, type Db } from './store.ts'

const DEVICE = 'device-token'
const READ = 'read-key'
const CONTROL = 'control-key'
const WEB = mkdtempSync(join(tmpdir(), 'iris-web-'))
mkdirSync(join(WEB, 'assets'))
writeFileSync(join(WEB, 'index.html'), '<!doctype html><title>Iris</title>')
writeFileSync(join(WEB, 'assets', 'app-x1.js'), 'export {}')

function pgliteDb(): Db {
  const pg = new PGlite()
  const wrap = (q: { query: PGlite['query']; exec: PGlite['exec'] }) => async (text: string, params?: unknown[]) => {
    if (params?.length) return await q.query(text, params) as never
    const results = await q.exec(text)
    return { rows: results.at(-1)?.rows ?? [] } as never
  }
  return {
    query: wrap(pg),
    tx: fn => pg.transaction(tx => fn(wrap(tx as never))),
    close: () => pg.close(),
  }
}

async function boot(controlKey = CONTROL, liveness?: Liveness, db = pgliteDb(), webDir = WEB, gate?: { publicKey: ReturnType<typeof generateKeyPairSync>['publicKey']; host: string; owners: string[] }, intake?: { baseUrl: string; key: string }) {
  const server = await startServer({ deviceToken: DEVICE, readKey: READ, controlKey, host: '127.0.0.1', port: 0, db, liveness, webDir, gate, intake })
  const base = `http://127.0.0.1:${server.port}`
  return {
    port: server.port,
    db,
    get: (path: string, key = READ) => fetch(`${base}${path}`, { headers: headers(key) }),
    post: (path: string, body: unknown, key = READ) => fetch(`${base}${path}`, { method: 'POST', headers: headers(key), body: JSON.stringify(body) }),
    call: (body: unknown, key = READ) => fetch(`${base}/call`, { method: 'POST', headers: headers(key), body: JSON.stringify(body) }),
    stop: () => server.close(),
  }
}

function headers(key: string): Record<string, string> {
  return { authorization: `Bearer ${key}`, 'content-type': 'application/json' }
}

type Call = { id: number; method?: string; params?: unknown }

function connectDevice(port: number, deviceId: string, level: string, onCall?: (msg: Call, ws: WebSocket) => void, label = deviceId, autoPong = true, token = DEVICE) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/extension`, { autoPong })
  return new Promise<WebSocket>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('connect timeout')), 3000)
    ws.on('error', reject)
    ws.on('message', data => {
      const msg = JSON.parse(String(data)) as Call & { result?: { ok?: boolean } }
      if (msg.method === 'auth' && msg.result?.ok) {
        ws.send(JSON.stringify({ v: 1, method: 'hello', params: { methods: [], level } }))
        clearTimeout(timer)
        setTimeout(() => resolve(ws), 20)
        return
      }
      if (typeof msg.id === 'number' && msg.id > 0) onCall?.(msg, ws)
    })
    ws.on('open', () => {
      ws.send(JSON.stringify({ v: 1, method: 'auth', params: { token, deviceId, label, level } }))
    })
  })
}

let rpcId = 0
function rpc<T = Record<string, unknown>>(ws: WebSocket, method: string, params: unknown) {
  const id = --rpcId
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${method} timed out`)), 3000)
    const onMessage = (data: unknown) => {
      const msg = JSON.parse(String(data)) as { id?: number; result?: T }
      if (msg.id !== id) return
      clearTimeout(timer)
      ws.off('message', onMessage)
      resolve(msg.result as T)
    }
    ws.on('message', onMessage)
    ws.send(JSON.stringify({ v: 1, id, method, params }))
  })
}

const echo = (at: string) => (msg: Call, ws: WebSocket) => ws.send(JSON.stringify({ v: 1, id: msg.id, result: { at, method: msg.method } }))

test('each credential opens only its own door', async () => {
  const server = await boot()
  try {
    assert.equal((await fetch(`http://127.0.0.1:${server.port}/health`)).status, 200)
    assert.equal((await server.get('/status', 'nope')).status, 401)
    assert.equal((await server.get('/status', DEVICE)).status, 401)
    assert.equal((await server.get('/status')).status, 200)
    assert.equal((await server.get('/mcp')).status, 404)
    const open = (path: string) => fetch(`http://127.0.0.1:${server.port}${path}`)
    for (const path of ['/', '/login', '/app', '/app/devices']) {
      const page = await open(path)
      assert.equal(page.status, 200, path)
      assert.match(await page.text(), /<title>Iris/)
    }
    assert.match((await open('/assets/app-x1.js')).headers.get('content-type')!, /javascript/)
    for (const path of ['/assets/missing.js', '/assets/../../src/index.ts', '/devices', '/export/kinds', '/applet']) {
      assert.equal((await open(path)).status, 401, path)
    }
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/extension`)
    const code = await new Promise<number>(resolve => {
      ws.on('open', () => ws.send(JSON.stringify({ v: 1, method: 'auth', params: { token: READ, deviceId: 'x' } })))
      ws.on('close', closeCode => resolve(closeCode))
    })
    assert.equal(code, 4001)
  } finally {
    await server.stop()
  }
})

test('read calls go to read devices; control calls need the control key and a control device', async () => {
  const server = await boot()
  try {
    const mbp = await connectDevice(server.port, 'mbp', 'read', echo('mbp'))
    const mini = await connectDevice(server.port, 'mini', 'control', (msg, ws) => {
      if (msg.method === 'iris.chat.export_all') {
        ws.send(JSON.stringify({ v: 1, id: msg.id, event: 'chunk', result: { part: 1 } }))
        ws.send(JSON.stringify({ v: 1, id: msg.id, result: { count: 1 } }))
        return
      }
      echo('mini')(msg, ws)
    }, 'agent-mini')
    const off = await connectDevice(server.port, 'quiet', 'off', echo('quiet'))

    const listed = await (await server.get('/devices')).json() as { devices: { id: string; level: string }[] }
    assert.deepEqual(listed.devices.map(d => `${d.id}:${d.level}`).sort(), ['mbp:read', 'mini:control', 'quiet:off'])

    const read = await server.call({ method: 'browser.fetch', params: { url: 'https://example.com' } })
    assert.equal(read.status, 200)
    assert.equal(read.headers.get('x-iris-device'), 'mini')

    const readByLabel = await server.call({ method: 'browser.fetch', device: 'agent-mini' })
    assert.equal(readByLabel.headers.get('x-iris-device'), 'mini')

    assert.equal((await server.call({ method: 'browser.list_tabs' })).status, 403)
    const control = await server.call({ method: 'browser.list_tabs' }, CONTROL)
    assert.equal(control.headers.get('x-iris-device'), 'mini')
    assert.equal((await control.json() as { at: string }).at, 'mini')

    const pinned = await server.call({ method: 'browser.list_tabs', device: 'mbp' }, CONTROL)
    assert.equal(pinned.status, 403)
    assert.equal((await server.call({ method: 'browser.fetch', device: 'quiet' })).status, 403)

    const streamed = await (await server.call({ method: 'iris.chat.export_all', device: 'mini', params: { platform: 'chatgpt' } })).json() as { chunks: unknown[]; result: { count: number } }
    assert.equal(streamed.chunks.length, 1)
    assert.equal(streamed.result.count, 1)

    mini.close()
    await new Promise(resolve => setTimeout(resolve, 50))
    const none = await server.call({ method: 'browser.list_tabs' }, CONTROL)
    assert.equal(none.status, 503)
    assert.equal((await server.call({ method: 'browser.fetch', device: 'missing' })).status, 503)
    mbp.close()
    off.close()
  } finally {
    await server.stop()
  }
})

test('control calls are off when no control key is set', async () => {
  const server = await boot('')
  try {
    await connectDevice(server.port, 'mini', 'control', echo('mini'))
    assert.equal((await server.call({ method: 'browser.list_tabs' }, '')).status, 401)
    assert.equal((await server.call({ method: 'browser.list_tabs' })).status, 403)
  } finally {
    await server.stop()
  }
})

test('a device that stops answering is dropped, and calls then fail fast', async () => {
  const server = await boot(CONTROL, { pingMs: 50, deadMs: 200 })
  try {
    const live = await connectDevice(server.port, 'live', 'read', echo('live'))
    const silent = await connectDevice(server.port, 'silent', 'read', undefined, 'silent', false)
    const hung = server.call({ method: 'browser.fetch', device: 'silent' })
    await new Promise(resolve => setTimeout(resolve, 400))

    const listed = await (await server.get('/devices')).json() as { devices: { id: string; lastSeen: number }[] }
    assert.deepEqual(listed.devices.map(d => d.id), ['live'])
    assert.ok(Date.now() - listed.devices[0].lastSeen < 200)
    const failed = await hung
    assert.equal(failed.status, 502)
    assert.equal(((await failed.json()) as { error: { code: string } }).error.code, 'disconnected')
    const none = await server.call({ method: 'browser.fetch', device: 'silent' })
    assert.equal(none.status, 503)
    assert.equal(((await none.json()) as { error: { code: string } }).error.code, 'no_device')
    live.close()
    silent.close()
  } finally {
    await server.stop()
  }
})

test('a reconnect of the same device fails calls pending on the old socket at once', async () => {
  const server = await boot()
  try {
    const old = await connectDevice(server.port, 'mini', 'read')
    const started = Date.now()
    const hung = server.call({ method: 'browser.fetch', device: 'mini', timeout: 30 })
    await new Promise(resolve => setTimeout(resolve, 50))
    const fresh = await connectDevice(server.port, 'mini', 'read', echo('fresh'))
    const failed = await hung
    assert.equal(failed.status, 502)
    assert.ok(Date.now() - started < 2000)
    const ok = await server.call({ method: 'browser.fetch', device: 'mini' })
    assert.equal(((await ok.json()) as { at: string }).at, 'fresh')
    old.close()
    fresh.close()
  } finally {
    await server.stop()
  }
})

type Results = { results: { kind: string; id: string; rev?: number; error?: string; unchanged?: boolean; record?: { body: { messages: { id: string }[]; title?: string } | null; deleted: boolean } }[] }
type Pulled = { records: { kind: string; id: string; rev: number; deleted: boolean; body: unknown }[]; cursor: number; more: boolean }

const conv = (id: string, updatedAt: number, messages: string[], title = id) => ({
  kind: 'conversation', id, updatedAt, body: { id, title, lastUpdated: updatedAt, messages: messages.map(m => ({ id: m, role: 'user', parts: [{ type: 'text', text: m }] })) },
})

test('sync: fast-forward replaces, a stale base merges conversations by message and keeps the newer other record', async () => {
  const server = await boot()
  try {
    const mbp = await connectDevice(server.port, 'mbp', 'read')
    const mini = await connectDevice(server.port, 'mini', 'control')

    const first = await rpc<Results>(mbp, 'sync.push', { records: [{ ...conv('c1', 1, ['a', 'b']), baseRev: 0 }] })
    const rev1 = first.results[0].rev!
    assert.ok(rev1 > 0)
    assert.equal(first.results[0].record, undefined)

    const ff = await rpc<Results>(mbp, 'sync.push', { records: [{ ...conv('c1', 2, ['a', 'b2']), baseRev: rev1 }] })
    assert.equal(ff.results[0].record, undefined)
    const rev2 = ff.results[0].rev!

    const stale = await rpc<Results>(mini, 'sync.push', { records: [{ ...conv('c1', 3, ['a', 'b', 'c'], 'mini title'), baseRev: rev1 }] })
    const merged = stale.results[0].record!
    assert.deepEqual(merged.body!.messages.map(m => m.id), ['a', 'b2', 'b', 'c'])
    assert.equal(merged.body!.title, 'mini title')
    assert.ok(stale.results[0].rev! > rev2)

    await rpc(mbp, 'sync.push', { records: [{ kind: 'setting', id: 'model', updatedAt: 10, body: { value: 'x' }, baseRev: 0 }] })
    const lost = await rpc<Results>(mini, 'sync.push', { records: [{ kind: 'setting', id: 'model', updatedAt: 5, body: { value: 'y' }, baseRev: 0 }] })
    assert.deepEqual(lost.results[0].record!.body, { value: 'x' })

    const deleted = await rpc<Results>(mbp, 'sync.push', { records: [{ kind: 'skill', id: 's1', updatedAt: 4, body: { name: 's1', files: { a: 1 } }, baseRev: 0 }] })
    const same = await rpc<Results>(mini, 'sync.push', { records: [{ kind: 'skill', id: 's1', updatedAt: 99, body: { files: { a: 1 }, name: 's1' }, baseRev: 0 }] })
    assert.equal(same.results[0].unchanged, true)
    assert.equal(same.results[0].rev, deleted.results[0].rev)
    await rpc(mbp, 'sync.push', { records: [{ kind: 'skill', id: 's1', updatedAt: 6, deleted: true, baseRev: deleted.results[0].rev }] })

    const bad = await rpc<Results>(mbp, 'sync.push', { records: [
      { kind: 'nope', id: 'x', updatedAt: 1, body: {}, baseRev: 0 },
      { kind: 'report', id: 'big', updatedAt: 1, body: { content: 'x'.repeat(MAX_RECORD_BYTES) }, baseRev: 0 },
    ] })
    assert.deepEqual(bad.results.map(r => r.error), ['unknown_kind', 'too_large'])

    const page1 = await rpc<Pulled>(mini, 'sync.pull', { since: 0, limit: 2 })
    assert.equal(page1.records.length, 2)
    assert.equal(page1.more, true)
    const page2 = await rpc<Pulled>(mini, 'sync.pull', { since: page1.cursor, limit: 50 })
    assert.equal(page2.more, false)
    const all = [...page1.records, ...page2.records]
    assert.deepEqual(all.map(r => `${r.kind}/${r.id}`).sort(), ['conversation/c1', 'setting/model', 'skill/s1'])
    assert.equal(all.find(r => r.id === 's1')!.deleted, true)
    const revs = all.map(r => r.rev)
    assert.deepEqual(revs, [...revs].sort((a, b) => a - b))
    mbp.close()
    mini.close()
  } finally {
    await server.stop()
  }
})

test('export serves conversations only, with a cursor, and drops inline images', async () => {
  const server = await boot()
  try {
    const mbp = await connectDevice(server.port, 'mbp', 'read')
    const image = `data:image/png;base64,${'A'.repeat(400)}`
    const withImage = conv('c1', 1, ['a'])
    ;(withImage.body.messages[0].parts as unknown[]).push({ type: 'file', url: image })
    await rpc(mbp, 'sync.push', { records: [
      { ...withImage, baseRev: 0 },
      { kind: 'setting', id: 'apiKey', updatedAt: 1, body: { value: 'secret' }, baseRev: 0 },
      { ...conv('c2', 2, ['b']), baseRev: 0 },
    ] })

    const kinds = await (await server.get('/export/kinds')).json() as { app: string; kinds: { kind: string }[] }
    assert.equal(kinds.app, 'iris')
    assert.deepEqual(kinds.kinds.map(k => k.kind), ['conversation'])

    const first = await (await server.get('/export/changes?limit=1')).json() as { items: { id: string; data: unknown }[]; cursor: string; more: boolean }
    assert.deepEqual(first.items.map(i => i.id), ['c1'])
    assert.equal(first.more, true)
    assert.equal(JSON.stringify(first.items[0].data).includes('base64'), false)
    const rest = await (await server.get(`/export/changes?since=${first.cursor}&kinds=conversation,setting`)).json() as { items: { id: string }[]; cursor: string; more: boolean }
    assert.deepEqual(rest.items.map(i => i.id), ['c2'])
    assert.equal(rest.more, false)
    const empty = await (await server.get(`/export/changes?since=${rest.cursor}`)).json() as { items: unknown[]; cursor: string }
    assert.deepEqual(empty.items, [])
    assert.equal(empty.cursor, rest.cursor)
    assert.equal((await server.get('/export/changes?since=x')).status, 400)
    mbp.close()
  } finally {
    await server.stop()
  }
})

test('a pull page stops at the byte cap but always carries one record', async () => {
  const db = pgliteDb()
  await migrate(db)
  const store = openStore(db)
  const big = 'x'.repeat(100_000)
  await store.push(DEFAULT_USER, ['a', 'b', 'c'].map(id => ({ kind: 'report', id, baseRev: 0, updatedAt: 1, body: { id, text: big } })))
  const first = await store.pull(DEFAULT_USER, 0, 50, 150_000)
  assert.deepEqual(first.records.map(r => r.id), ['a'])
  assert.equal(first.more, true)
  const second = await store.pull(DEFAULT_USER, first.cursor, 50, 250_000)
  assert.deepEqual(second.records.map(r => r.id), ['b', 'c'])
  assert.equal(second.more, false)
  const tiny = await store.pull(DEFAULT_USER, 0, 50, 10)
  assert.deepEqual(tiny.records.map(r => r.id), ['a'])
  await db.close()
})

test('two users never see each other\'s records, devices, or export', async () => {
  const server = await boot()
  try {
    await addUser(server.db, 'bob', 'Bob')
    const bobDevice = await addToken(server.db, 'bob', 'device')
    const bobRead = await addToken(server.db, 'bob', 'read')
    const bobControl = await addToken(server.db, 'bob', 'control')
    await assert.rejects(addUser(server.db, 'bob'))
    await assert.rejects(addToken(server.db, 'nobody', 'read'))

    const mine = await connectDevice(server.port, 'shared-id', 'control', echo('me'))
    const bobs = await connectDevice(server.port, 'shared-id', 'control', echo('bob'), 'bob-laptop', true, bobDevice)
    let woken = false
    mine.on('message', data => { if (String(data).includes('sync.changed')) woken = true })

    await rpc(mine, 'sync.push', { records: [{ ...conv('mine', 1, ['a']), baseRev: 0 }] })
    await rpc(bobs, 'sync.push', { records: [{ ...conv('bobs', 1, ['b']), baseRev: 0 }] })
    await new Promise(resolve => setTimeout(resolve, 50))
    assert.equal(woken, false)

    const pulledMine = await rpc<Pulled>(mine, 'sync.pull', { since: 0 })
    const pulledBob = await rpc<Pulled>(bobs, 'sync.pull', { since: 0 })
    assert.deepEqual(pulledMine.records.map(r => r.id), ['mine'])
    assert.deepEqual(pulledBob.records.map(r => r.id), ['bobs'])

    const exportOf = async (key: string) => ((await (await server.get('/export/changes', key)).json()) as { items: { id: string }[] }).items.map(i => i.id)
    assert.deepEqual(await exportOf(READ), ['mine'])
    assert.deepEqual(await exportOf(bobRead), ['bobs'])

    const devicesOf = async (key: string) => ((await (await server.get('/devices', key)).json()) as { devices: { label: string }[] }).devices.map(d => d.label)
    assert.deepEqual(await devicesOf(READ), ['shared-id'])
    assert.deepEqual(await devicesOf(bobRead), ['bob-laptop'])

    const call = async (key: string, device?: string) => {
      const res = await server.call({ method: 'browser.list_tabs', device }, key)
      return res.status === 200 ? (await res.json() as { at: string }).at : res.status
    }
    assert.equal(await call(CONTROL), 'me')
    assert.equal(await call(bobControl), 'bob')
    assert.equal(await call(bobControl, 'shared-id'), 'bob')
    assert.equal(await call(CONTROL, 'bob-laptop'), 503)
    assert.equal((await server.call({ method: 'browser.list_tabs' }, bobRead)).status, 403)
    mine.close()
    bobs.close()
  } finally {
    await server.stop()
  }
})

test('env credentials follow the env on every start', async () => {
  const db = pgliteDb()
  await migrate(db)
  await seedEnv(db, { device: 'd1', read: 'r1', control: 'c1' })
  await seedEnv(db, { device: 'd1', read: 'r1', control: 'c1' })
  await seedEnv(db, { device: 'd1', read: 'r2' })
  const live = (await listTokens(db, DEFAULT_USER)).filter(c => !c.revokedAt).map(c => c.kind).sort()
  assert.deepEqual(live, ['device', 'read'])
  assert.equal((await listTokens(db)).length, 4)
  await db.close()
})

test('the web app logs in with a read key and gets a session cookie for that user', async () => {
  const server = await boot()
  const base = `http://127.0.0.1:${server.port}`
  const login = (key: string, origin?: string) => fetch(`${base}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', ...(origin ? { origin } : {}) }, body: JSON.stringify({ key }) })
  const withCookie = (path: string, cookie: string, init: RequestInit = {}) => fetch(`${base}${path}`, { ...init, headers: { cookie, ...(init.headers as Record<string, string> | undefined) } })
  try {
    assert.equal((await login('nope')).status, 401)
    assert.equal((await login(DEVICE)).status, 401)
    assert.equal((await login('')).status, 400)
    assert.equal((await login(READ, 'https://evil.example')).status, 403)

    const ok = await login(READ)
    assert.deepEqual(await ok.json(), { loggedIn: true, user: 'me', level: 'read' })
    const setCookie = ok.headers.get('set-cookie')!
    assert.match(setCookie, /HttpOnly/)
    assert.match(setCookie, /SameSite=Strict/)
    const cookie = setCookie.split(';')[0]

    assert.deepEqual(await (await withCookie('/auth/me', cookie)).json(), { loggedIn: true, user: 'me', level: 'read' })
    assert.equal((await withCookie('/devices?history=1', cookie)).status, 200)
    const crossSite = await withCookie('/call', cookie, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: JSON.stringify({ method: 'iris.capabilities' }) })
    assert.equal(crossSite.status, 401)

    await addUser(server.db, 'bob')
    const bobRead = await addToken(server.db, 'bob', 'read')
    const bobCookie = (await login(bobRead)).headers.get('set-cookie')!.split(';')[0]
    assert.equal(((await (await withCookie('/auth/me', bobCookie)).json()) as { user: string }).user, 'bob')
    const bobCred = (await listTokens(server.db, 'bob'))[0]
    await revokeToken(server.db, bobCred.id)
    assert.deepEqual(await (await withCookie('/auth/me', bobCookie)).json(), { loggedIn: false })

    const out = await withCookie('/auth/logout', cookie, { method: 'POST' })
    assert.match(out.headers.get('set-cookie')!, /Max-Age=0/)
    assert.deepEqual(await (await withCookie('/auth/me', cookie)).json(), { loggedIn: false })
  } finally {
    await server.stop()
  }
})

test('/devices?history=1 keeps connects and disconnects, offline browsers included', async () => {
  const server = await boot()
  try {
    const first = await connectDevice(server.port, 'mini', 'read')
    first.close()
    await new Promise(resolve => setTimeout(resolve, 50))
    const again = await connectDevice(server.port, 'mini', 'read')
    const gone = await connectDevice(server.port, 'mbp', 'read')
    gone.close()
    await new Promise(resolve => setTimeout(resolve, 50))

    type History = { startedAt: number; devices: { id: string; online: boolean; connectedAt: number | null; reconnectsLastHour: number; events: { type: string; reason?: string }[] }[] }
    const body = await (await server.get('/devices?history=1')).json() as History
    assert.ok(body.startedAt > 0)
    assert.deepEqual(body.devices.map(d => `${d.id}:${d.online}`), ['mini:true', 'mbp:false'])
    const mini = body.devices[0]
    assert.ok(mini.connectedAt)
    assert.equal(mini.reconnectsLastHour, 1)
    assert.deepEqual(mini.events.map(e => e.type), ['connect', 'disconnect', 'connect'])
    assert.match(mini.events[1].reason!, /^closed /)
    assert.equal(body.devices[1].connectedAt, null)
    const plain = await (await server.get('/devices')).json() as { devices: { id: string }[] }
    assert.deepEqual(plain.devices.map(d => d.id), ['mini'])
    again.close()
  } finally {
    await server.stop()
  }
})

test('a signed gate assertion for the owner is a read login; a forged, expired, wrong-host or bare owner header is not', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const server = await boot(CONTROL, undefined, pgliteDb(), WEB, { publicKey, host: 'iris.easonsi.site', owners: ['eason'] })
  const base = `http://127.0.0.1:${server.port}`
  const assertion = (over: Record<string, unknown> = {}, key = privateKey) => {
    const now = Math.floor(Date.now() / 1000)
    const payload = Buffer.from(JSON.stringify({ v: 1, kid: 'k', host: 'iris.easonsi.site', owner: 'eason', device: 'iphone', iat: now, exp: now + 60, ...over })).toString('base64url')
    return `${payload}.${sign(null, Buffer.from(payload), key).toString('base64url')}`
  }
  const get = (path: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { headers })
  try {
    const me = await (await get('/auth/me', { 'x-gate-assertion': assertion() })).json() as { loggedIn: boolean; user: string; level: string }
    assert.deepEqual(me, { loggedIn: true, user: 'me', level: 'read' })
    assert.equal((await get('/devices', { 'x-gate-assertion': assertion() })).status, 200)
    assert.equal((await get('/export/kinds', { 'x-gate-assertion': assertion() })).status, 401, 'export stays key-only')
    const control = await fetch(`${base}/call`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-gate-assertion': assertion() }, body: JSON.stringify({ method: 'browser.list_tabs' }) })
    assert.equal(control.status, 403, 'control stays key-only')
    assert.equal((await get('/devices', { 'x-gate-assertion': assertion({ owner: 'bei' }) })).status, 401)
    assert.equal((await get('/devices', { 'x-gate-assertion': assertion({ host: 'other.example' }) })).status, 401)
    assert.equal((await get('/devices', { 'x-gate-assertion': assertion({ iat: 0, exp: 1 }) })).status, 401)
    assert.equal((await get('/devices', { 'x-gate-assertion': assertion({}, generateKeyPairSync('ed25519').privateKey) })).status, 401)
    assert.equal((await get('/devices', { 'x-gate-assertion': 'not-an-assertion' })).status, 401)
    assert.equal((await get('/devices', { 'x-gate-owner': 'eason' })).status, 401)
    assert.equal((await get('/devices')).status, 401)
    assert.equal((await server.get('/devices')).status, 200, 'the read key still works')
  } finally {
    await server.stop()
  }
})

test('capture.save and capture.list ride the device socket and the server alone calls intake', async () => {
  const calls: { method?: string; url: string; auth: string; body: Record<string, unknown> | null }[] = []
  const saved = new Set<string>()
  const intake = createServer((req, res) => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url || '', auth: req.headers.authorization || '', body: raw ? JSON.parse(raw) as Record<string, unknown> : null })
      res.setHeader('content-type', 'application/json')
      if (req.method === 'POST') {
        const body = raw ? JSON.parse(raw) as { url?: string } : {}
        const first = !saved.has(String(body.url))
        saved.add(String(body.url))
        res.writeHead(first ? 201 : 200)
        res.end(JSON.stringify({ id: 'c_1', created: first, capture: {} }))
        return
      }
      res.writeHead(200)
      res.end(JSON.stringify({ captures: [{ id: 'c_1', url: 'https://example.com/iris-038-check', title: 'Check', source: 'iris' }] }))
    })
  })
  await new Promise<void>(resolve => intake.listen(0, '127.0.0.1', resolve))
  const address = intake.address()
  const baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
  const server = await boot(CONTROL, undefined, pgliteDb(), WEB, undefined, { baseUrl, key: 'intake-key' })
  try {
    const ws = await connectDevice(server.port, 'mini', 'read')

    const page = await rpc<{ ok: boolean; created?: boolean; id?: string }>(ws, 'capture.save', {
      url: 'https://example.com/a', title: 'A page', kind: 'page',
    })
    assert.deepEqual(page, { ok: true, created: true, id: 'c_1' })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].method, 'POST')
    assert.equal(calls[0].url, '/api/capture')
    assert.equal(calls[0].auth, 'Bearer intake-key')
    assert.equal(calls[0].body?.url, 'https://example.com/a')
    assert.equal(calls[0].body?.title, 'A page')
    assert.equal(calls[0].body?.kind, 'page')
    assert.equal(calls[0].body?.source, 'iris')
    assert.equal(calls[0].body?.selection, undefined)
    assert.equal(typeof calls[0].body?.capturedAt, 'string')

    const replay = await rpc<{ ok: boolean; created?: boolean; id?: string }>(ws, 'capture.save', {
      url: 'https://example.com/a', title: 'A page', kind: 'page',
    })
    assert.deepEqual(replay, { ok: true, created: false, id: 'c_1' }, 'the same capture comes back as already saved')

    const recent = await rpc<{ ok: boolean; captures?: unknown[] }>(ws, 'capture.list', { source: 'iris', limit: 20 })
    assert.deepEqual(recent, { ok: true, captures: [{ id: 'c_1', url: 'https://example.com/iris-038-check', title: 'Check', source: 'iris' }] })
    const listCall = calls.find(call => call.method === 'GET')
    assert.equal(listCall?.url, '/api/capture?source=iris&limit=20')

    const empty = await rpc<{ ok: boolean; error?: string }>(ws, 'capture.save', { title: 'no url' })
    assert.deepEqual(empty, { ok: false, error: 'url is required' })
    assert.equal(calls.filter(call => call.method === 'POST').length, 2, 'a body without a url never reaches intake')
    ws.close()
  } finally {
    await server.stop()
    await new Promise<void>(resolve => intake.close(() => resolve()))
  }
})

test('capture without an intake key answers unconfigured over the socket and never fetches', async () => {
  let called = false
  const intake = createServer((_req, res) => { called = true; res.end() })
  await new Promise<void>(resolve => intake.listen(0, '127.0.0.1', resolve))
  const address = intake.address()
  const baseUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`
  const server = await boot(CONTROL, undefined, pgliteDb(), WEB, undefined, { baseUrl, key: '' })
  try {
    const ws = await connectDevice(server.port, 'mini', 'read')
    const save = await rpc<{ ok: boolean; error?: string }>(ws, 'capture.save', { url: 'https://example.com/a' })
    assert.deepEqual(save, { ok: false, error: 'intake capture is not configured' })
    const list = await rpc<{ ok: boolean; error?: string }>(ws, 'capture.list', { source: 'iris', limit: 20 })
    assert.deepEqual(list, { ok: false, error: 'intake capture is not configured' })
    assert.equal(called, false)
    ws.close()
  } finally {
    await server.stop()
    await new Promise<void>(resolve => intake.close(() => resolve()))
  }
})
