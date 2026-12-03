// Intake's capture contract (intake-107). This file is the only builder of the capture path, the
// bearer header, and the JSON. Only the iris server calls it (hub.ts, on the relay socket); the
// extension asks the background, and the key never leaves the server's environment.

const UNCONFIGURED = 'intake capture is not configured'
const CAPTURE_PATH = '/api/capture'

export interface CaptureInput {
  url: string
  title?: string
  selection?: string
  note?: string
  kind?: 'link' | 'selection' | 'page'
  capturedAt?: string
}

export interface IntakeCaptureRecord {
  id: string
  url: string
  title?: string
  selection?: string
  note?: string
  kind?: string
  source?: string
  capturedAt?: string
}

export type CaptureResult = { ok: true; created: boolean; id?: string } | { ok: false; error: string }

export type ListResult =
  | { ok: true; captures: IntakeCaptureRecord[] }
  | { ok: false; error: string }

function origin(url: string): string {
  return url.trim().replace(/\/+$/, '')
}

/** The capture body, with blank optional fields omitted and without the source (callers add iris). */
export function captureBody(capture: CaptureInput, now: Date): Record<string, unknown> {
  const selection = capture.selection?.trim()
  const payload: Record<string, unknown> = {
    url: capture.url,
    source: 'iris',
    kind: capture.kind ?? (selection ? 'selection' : 'link'),
    capturedAt: capture.capturedAt ?? now.toISOString(),
  }
  if (capture.title?.trim()) payload.title = capture.title.trim()
  if (selection) payload.selection = selection
  if (capture.note?.trim()) payload.note = capture.note.trim()
  return payload
}

async function errorText(res: Response, fallback: string): Promise<string> {
  const json = (await res.json().catch(() => null)) as { error?: unknown } | null
  const error = json?.error
  if (typeof error === 'string' && error) return error
  if (error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string') {
    return (error as { message: string }).message
  }
  return `${fallback} answered ${res.status}`
}

async function postCapture(baseUrl: string, key: string, capture: CaptureInput, now: Date): Promise<CaptureResult> {
  try {
    const res = await fetch(`${origin(baseUrl)}${CAPTURE_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(captureBody(capture, now)),
    })
    if (res.status !== 200 && res.status !== 201) return { ok: false, error: await errorText(res, 'intake') }
    const json = (await res.json().catch(() => ({}))) as { created?: boolean; id?: string }
    return { ok: true, created: json.created === true, ...(json.id ? { id: json.id } : {}) }
  } catch (err) {
    return { ok: false, error: (err as Error).message || 'intake capture failed' }
  }
}

async function getCaptures(baseUrl: string, key: string, source: string, limit: number): Promise<ListResult> {
  const query = `source=${encodeURIComponent(source)}&limit=${limit}`
  try {
    const res = await fetch(`${origin(baseUrl)}${CAPTURE_PATH}?${query}`, {
      headers: { authorization: `Bearer ${key}` },
    })
    if (!res.ok) return { ok: false, error: await errorText(res, 'intake') }
    const json = (await res.json()) as IntakeCaptureRecord[] | { captures?: IntakeCaptureRecord[] }
    return { ok: true, captures: (Array.isArray(json) ? json : (json.captures ?? [])).slice(0, limit) }
  } catch (err) {
    return { ok: false, error: (err as Error).message || 'intake list failed' }
  }
}

/** The iris server posts one capture to intake. Iris keeps nothing. */
export async function captureToIntake(opts: {
  baseUrl: string
  key: string
  capture: CaptureInput
  now?: Date
}): Promise<CaptureResult> {
  if (!opts.baseUrl.trim() || !opts.key) return { ok: false, error: UNCONFIGURED }
  return postCapture(opts.baseUrl, opts.key, opts.capture, opts.now ?? new Date())
}

/** The iris server lists intake's recent captures, newest first. */
export async function listCaptures(opts: {
  baseUrl: string
  key: string
  source: string
  limit: number
}): Promise<ListResult> {
  if (!opts.baseUrl.trim() || !opts.key) return { ok: false, error: UNCONFIGURED }
  return getCaptures(opts.baseUrl, opts.key, opts.source, opts.limit)
}
