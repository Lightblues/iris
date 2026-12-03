import assert from 'node:assert/strict'
import { test } from 'node:test'
import { captureToIntake, listCaptures } from './intakeCapture.ts'

const baseUrl = 'http://127.0.0.1:33025'
const key = 'test-key'
const now = new Date('2026-12-01T00:00:00.000Z')

interface Call { url: string; init: RequestInit }

function mockFetch(status = 201, body: unknown = { id: 'c_1', created: true }) {
  const calls: Call[] = []
  const fn = (async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init })
    return new Response(JSON.stringify(body), { status })
  }) as unknown as typeof fetch
  return { fn, calls }
}

function bodyOf(init: RequestInit): Record<string, unknown> {
  return JSON.parse(init.body as string) as Record<string, unknown>
}

function headersOf(init: RequestInit): Record<string, string> {
  return init.headers as Record<string, string>
}

async function withFetch<T>(fn: typeof fetch, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch
  globalThis.fetch = fn
  try {
    return await run()
  } finally {
    globalThis.fetch = original
  }
}

test('an unconfigured adapter does not fetch, for capture or list', async () => {
  let called = false
  const fn = (async () => { called = true; return new Response('') }) as unknown as typeof fetch
  await withFetch(fn, async () => {
    assert.deepEqual(
      await captureToIntake({ baseUrl: '', key, capture: { url: 'https://example.com/a' } }),
      { ok: false, error: 'intake capture is not configured' },
    )
    assert.deepEqual(
      await captureToIntake({ baseUrl, key: '', capture: { url: 'https://example.com/a' } }),
      { ok: false, error: 'intake capture is not configured' },
    )
    assert.deepEqual(
      await listCaptures({ baseUrl, key: '', source: 'iris', limit: 20 }),
      { ok: false, error: 'intake capture is not configured' },
    )
  })
  assert.equal(called, false)
})

test('a page capture posts url, title, kind page and source iris, and nothing else', async () => {
  const { fn, calls } = mockFetch()
  const res = await withFetch(fn, () => captureToIntake({
    baseUrl,
    key,
    capture: { url: 'https://example.com/a', title: 'A page', kind: 'page' },
    now,
  }))
  assert.deepEqual(res, { ok: true, created: true, id: 'c_1' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'http://127.0.0.1:33025/api/capture')
  assert.equal(calls[0].init.method, 'POST')
  assert.deepEqual(headersOf(calls[0].init), {
    'content-type': 'application/json',
    authorization: 'Bearer test-key',
  })
  const body = bodyOf(calls[0].init)
  assert.deepEqual(Object.keys(body).sort(), ['capturedAt', 'kind', 'source', 'title', 'url'])
  assert.deepEqual(body, {
    url: 'https://example.com/a',
    title: 'A page',
    kind: 'page',
    source: 'iris',
    capturedAt: '2026-12-01T00:00:00.000Z',
  })
})

test('a passage capture posts the selection as markdown with kind selection and the same url', async () => {
  const { fn, calls } = mockFetch(201, { id: 'c_2', created: true })
  const res = await withFetch(fn, () => captureToIntake({
    baseUrl,
    key,
    capture: {
      url: 'https://example.com/a',
      title: 'A page',
      selection: '**the quoted** line',
      note: '  worth keeping  ',
      kind: 'selection',
    },
    now,
  }))
  assert.deepEqual(res, { ok: true, created: true, id: 'c_2' })
  assert.deepEqual(bodyOf(calls[0].init), {
    url: 'https://example.com/a',
    title: 'A page',
    selection: '**the quoted** line',
    note: 'worth keeping',
    kind: 'selection',
    source: 'iris',
    capturedAt: '2026-12-01T00:00:00.000Z',
  })
})

test('blank optional fields are omitted and kind falls back to selection, else link', async () => {
  const { fn, calls } = mockFetch()
  await withFetch(fn, () => captureToIntake({
    baseUrl,
    key,
    capture: { url: 'https://example.com/a', title: '  ', selection: '  ', note: ' ' },
    now,
  }))
  await withFetch(fn, () => captureToIntake({
    baseUrl,
    key,
    capture: { url: 'https://example.com/b', selection: 'kept' },
    now,
  }))
  assert.deepEqual(Object.keys(bodyOf(calls[0].init)).sort(), ['capturedAt', 'kind', 'source', 'url'])
  assert.equal(bodyOf(calls[0].init).kind, 'link')
  assert.equal(bodyOf(calls[1].init).kind, 'selection')
  assert.equal(bodyOf(calls[1].init).selection, 'kept')
})

test('200 with created false is success and reports already saved', async () => {
  const { fn } = mockFetch(200, { id: 'c_1', created: false })
  const res = await withFetch(fn, () => captureToIntake({
    baseUrl,
    key,
    capture: { url: 'https://example.com/a', kind: 'page' },
    now,
  }))
  assert.deepEqual(res, { ok: true, created: false, id: 'c_1' })
})

test('other statuses and network errors come back as the error text', async () => {
  const { fn } = mockFetch(503, {})
  const failed = await withFetch(fn, () => captureToIntake({
    baseUrl, key, capture: { url: 'https://example.com/a' }, now,
  }))
  assert.deepEqual(failed, { ok: false, error: 'intake answered 503' })

  const rejected = (async () => { throw new Error('offline') }) as unknown as typeof fetch
  const network = await withFetch(rejected, () => captureToIntake({
    baseUrl, key, capture: { url: 'https://example.com/a' }, now,
  }))
  assert.deepEqual(network, { ok: false, error: 'offline' })
})

test('recent captures come from the GET with source iris and limit 20', async () => {
  const { fn, calls } = mockFetch(200, {
    captures: [
      { id: 'c_1', url: 'https://example.com/a', title: 'A', source: 'iris' },
      { id: 'c_2', url: 'https://example.com/b', title: 'B', source: 'iris' },
    ],
  })
  const res = await withFetch(fn, () => listCaptures({ baseUrl, key, source: 'iris', limit: 20 }))
  assert.deepEqual(res, {
    ok: true,
    captures: [
      { id: 'c_1', url: 'https://example.com/a', title: 'A', source: 'iris' },
      { id: 'c_2', url: 'https://example.com/b', title: 'B', source: 'iris' },
    ],
  })
  assert.equal(calls[0].url, 'http://127.0.0.1:33025/api/capture?source=iris&limit=20')
  assert.equal(calls[0].init.method, undefined)
  assert.equal(headersOf(calls[0].init).authorization, 'Bearer test-key')
})

test('a plain array from the GET is accepted and a failure returns its error', async () => {
  const { fn } = mockFetch(200, [{ id: 'c_1', url: 'https://example.com/a' }])
  const list = await withFetch(fn, () => listCaptures({ baseUrl, key, source: 'iris', limit: 20 }))
  assert.deepEqual(list, { ok: true, captures: [{ id: 'c_1', url: 'https://example.com/a' }] })

  const { fn: failing } = mockFetch(401, {})
  const failed = await withFetch(failing, () => listCaptures({ baseUrl, key, source: 'iris', limit: 20 }))
  assert.deepEqual(failed, { ok: false, error: 'intake answered 401' })
})
