import { loadAllConversations } from '../agent/history'
import { IRIS_ROUTE_KEY, parseIrisRoute } from '../lib/irisRoute'
import { getAllEntries } from '../lib/knowledge'
import { loadSettings } from '../lib/sidepanelSettings'
import { loadAllEvents } from '../lib/tracing'
import { firstAnsweringTab, orderPlatformTabs, type TabAttempt } from '../lib/platformTabs'
import type { ChatExportPlatform } from '../lib/types'
import { RelayError, registerRelayMethod, listRelaySchemas, type RelayChunk } from './relayRegistry'

interface PlatformSpec {
  id: ChatExportPlatform
  label: string
  origin: string
  match: (url: string) => boolean
}

const PLATFORMS: PlatformSpec[] = [
  {
    id: 'chatgpt',
    label: 'ChatGPT',
    origin: 'https://chatgpt.com/',
    match: (url) => /^https?:\/\/(chatgpt\.com|chat\.openai\.com)\//.test(url),
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    origin: 'https://chat.deepseek.com/',
    match: (url) => /^https?:\/\/chat\.deepseek\.com\//.test(url),
  },
  {
    id: 'gemini',
    label: 'Gemini',
    origin: 'https://gemini.google.com/app',
    match: (url) => /^https?:\/\/gemini\.google\.com\//.test(url),
  },
]

function requirePlatform(params: Record<string, unknown>): PlatformSpec {
  const id = params.platform
  const spec = PLATFORMS.find(p => p.id === id)
  if (!spec) throw new RelayError('invalid_params', 'platform must be chatgpt, deepseek, or gemini')
  return spec
}

function asStringList(value: unknown): string[] | undefined {
  if (value == null) return undefined
  if (!Array.isArray(value) || value.some(v => typeof v !== 'string')) {
    throw new RelayError('invalid_params', 'ids must be a list of strings')
  }
  return value
}

async function openPlatformTab(spec: PlatformSpec): Promise<number> {
  const tab = await chrome.tabs.create({ url: spec.origin, active: false })
  if (tab.id == null) throw new RelayError('platform_unavailable', 'failed to open platform tab')
  await waitForTabLoad(tab.id)
  return tab.id
}

function waitForTabLoad(tabId: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener)
      resolve()
    }, 30000)

    function listener(updatedTabId: number, changeInfo: { status?: string }) {
      if (updatedTabId === tabId && changeInfo.status === 'complete') {
        clearTimeout(timeout)
        chrome.tabs.onUpdated.removeListener(listener)
        resolve()
      }
    }
    chrome.tabs.onUpdated.addListener(listener)

    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError) {
        clearTimeout(timeout)
        chrome.tabs.onUpdated.removeListener(listener)
        reject(new RelayError('platform_unavailable', chrome.runtime.lastError.message || 'tab disappeared'))
        return
      }
      if (tab.status === 'complete') {
        clearTimeout(timeout)
        chrome.tabs.onUpdated.removeListener(listener)
        resolve()
      }
    })
  })
}

const MISSING_RECEIVER = /Receiving end does not exist|Could not establish connection/i
const NOT_LOGGED_IN = /logged in|token|auth/i

/** A tab opened before Iris was installed or reloaded has no content script; inject the built one. */
async function injectContentScript(tabId: number): Promise<void> {
  const cs = chrome.runtime.getManifest().content_scripts?.[0]
  if (!cs?.js?.length) throw new Error('no content script in manifest')
  if (cs.css?.length) await chrome.scripting.insertCSS({ target: { tabId }, files: cs.css }).catch(() => {})
  await chrome.scripting.executeScript({ target: { tabId }, files: cs.js })
}

async function callPlatformTab(tabId: number, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  let last = 'content script did not respond'
  let injected = false
  for (let i = 0; i < 8; i++) {
    try {
      const res = await chrome.tabs.sendMessage(tabId, { type: 'iris_chat_api', ...payload }) as Record<string, unknown> | undefined
      if (res) return res
    } catch (e) {
      last = (e as Error).message || last
      if (!MISSING_RECEIVER.test(last)) break
      if (!injected) {
        injected = true
        try {
          await injectContentScript(tabId)
        } catch (err) {
          throw new RelayError('platform_unavailable', (err as Error).message || last)
        }
        continue
      }
    }
    await new Promise(resolve => setTimeout(resolve, 400))
  }
  throw new RelayError('platform_unavailable', last)
}

async function attemptTab(tabId: number, payload: Record<string, unknown>): Promise<TabAttempt<Record<string, unknown>>> {
  try {
    const res = await callPlatformTab(tabId, payload)
    if (res.ok !== true && typeof res.error === 'string' && NOT_LOGGED_IN.test(res.error)) {
      return { kind: 'not_logged_in', message: res.error }
    }
    return { kind: 'ok', value: res }
  } catch (e) {
    return { kind: 'unreachable', message: (e as Error).message }
  }
}

/**
 * Send one chat request to the first open tab of the site that answers it: unscriptable or
 * discarded tabs are skipped, a logged-out tab gives way to the next one. A background tab
 * is opened only when the site has no usable tab at all.
 */
async function callAnsweringTab(spec: PlatformSpec, payload: Record<string, unknown>) {
  const ids = orderPlatformTabs(await chrome.tabs.query({}), spec.match)
  const choice = await firstAnsweringTab(ids, id => attemptTab(id, payload))
  if (choice.kind === 'ok') return { tabId: choice.tabId, opened: false, res: choice.value }
  if (choice.kind === 'not_logged_in') throw new RelayError('not_logged_in', choice.message)
  if (choice.kind === 'unreachable') throw new RelayError('platform_unavailable', choice.message)
  const tabId = await openPlatformTab(spec)
  return { tabId, opened: true, res: await callPlatformTab(tabId, payload) }
}

function raiseChatError(error: unknown): never {
  const message = typeof error === 'string' ? error : 'chat request failed'
  if (NOT_LOGGED_IN.test(message)) throw new RelayError('not_logged_in', message)
  throw new RelayError('platform_unavailable', message)
}

function toConversation(spec: PlatformSpec, id: string, res: Record<string, unknown>) {
  if (res.ok !== true) raiseChatError(res.error)
  const conversation = res.conversation as {
    title?: string
    createTime?: number
    updatedAt?: number
    raw?: unknown
  }
  return {
    platform: spec.id,
    id,
    title: conversation?.title || 'Untitled',
    createTime: conversation?.createTime,
    updatedAt: conversation?.updatedAt,
    raw: conversation?.raw,
  }
}

const platformParam = {
  name: 'platform',
  type: 'string' as const,
  required: true,
  description: 'chatgpt, deepseek, or gemini',
}

registerRelayMethod('iris.capabilities', async () => ({ methods: listRelaySchemas() }), {
  description: 'List every relay method with its description and parameters. Call this before other iris.* methods.',
  params: [],
})

registerRelayMethod('iris.chat.platforms', async () => {
  const tabs = await chrome.tabs.query({})
  return {
    platforms: PLATFORMS.map(spec => {
      const tabId = orderPlatformTabs(tabs, spec.match)[0]
      return { id: spec.id, label: spec.label, origin: spec.origin, open: tabId != null, tabId }
    }),
  }
}, {
  description: 'Which chat sites already have an open tab. Does not open a new tab.',
  params: [],
})

registerRelayMethod('iris.chat.list', async (params) => {
  const spec = requirePlatform(params)
  const { tabId, opened, res } = await callAnsweringTab(spec, { platform: spec.id, op: 'list' })
  if (res.ok !== true) raiseChatError(res.error)
  return { platform: spec.id, tabId, opened, sessions: res.sessions }
}, {
  description: 'List conversations for a logged-in chat site. Uses the first open tab that is signed in, or opens a background tab when none is open.',
  params: [platformParam],
})

registerRelayMethod('iris.chat.export', async (params) => {
  const spec = requirePlatform(params)
  const id = params.id
  if (typeof id !== 'string' || !id) throw new RelayError('invalid_params', 'id is required')
  const { tabId, opened, res } = await callAnsweringTab(spec, { platform: spec.id, op: 'fetch', id })
  return { ...toConversation(spec, id, res), tabId, opened }
}, {
  description: 'Fetch one conversation as raw platform JSON. Does not write a local directory.',
  params: [
    platformParam,
    { name: 'id', type: 'string', required: true, description: 'Conversation id from iris.chat.list' },
  ],
})

registerRelayMethod('iris.chat.export_all', async (params, chunk: RelayChunk) => {
  const spec = requirePlatform(params)
  const only = asStringList(params.ids)
  const since = params.since
  if (since != null && typeof since !== 'number') throw new RelayError('invalid_params', 'since must be a number (unix seconds)')

  let tabId: number
  let opened: boolean
  let ids = only
  let first: Record<string, unknown> | undefined
  if (!ids) {
    const listed = await callAnsweringTab(spec, { platform: spec.id, op: 'list' })
    ;({ tabId, opened } = listed)
    if (listed.res.ok !== true) raiseChatError(listed.res.error)
    const sessions = (listed.res.sessions as { id: string; updatedAt?: number }[]) || []
    ids = sessions
      .filter(s => since == null || s.updatedAt == null || s.updatedAt >= since)
      .map(s => s.id)
  } else {
    if (!ids.length) return { platform: spec.id, count: 0, tabId: null, opened: false }
    const probe = await callAnsweringTab(spec, { platform: spec.id, op: 'fetch', id: ids[0] })
    ;({ tabId, opened } = probe)
    first = probe.res
  }

  for (const [i, id] of ids.entries()) {
    const res = i === 0 && first ? first : await callPlatformTab(tabId, { platform: spec.id, op: 'fetch', id })
    chunk(toConversation(spec, id, res))
  }
  return { platform: spec.id, count: ids.length, tabId, opened }
}, {
  description: 'Fetch many conversations. Each one is a chunk; the final result is the count. Omit ids to export every session.',
  streams: true,
  params: [
    platformParam,
    { name: 'ids', type: 'string[]', description: 'Conversation ids to export. Omit to export all.' },
    { name: 'since', type: 'number', description: 'Unix seconds. Skip sessions last updated before this.' },
  ],
})

registerRelayMethod('iris.knowledge.export', async () => ({ entries: await getAllEntries() }), {
  description: 'Export Iris notes and highlights stored in the extension.',
  params: [],
})

registerRelayMethod('iris.conversations.export', async () => loadAllConversations(), {
  description: 'Export Iris agent transcripts stored in the extension.',
  params: [],
})

registerRelayMethod('iris.navigate', async (params) => {
  if (typeof params.path !== 'string' || !params.path.trim()) {
    throw new RelayError('invalid_params', 'path is required')
  }
  const route = parseIrisRoute(params.path)
  if (!route) throw new RelayError('invalid_params', 'path must be iris://history or iris://history/<id>')
  await chrome.storage.session.set({ [IRIS_ROUTE_KEY]: params.path.trim() })
  return { path: params.path.trim(), page: route.page, id: route.id ?? null }
}, {
  description: 'Open an Iris side-panel route. iris://history/<id> selects that stored conversation when the panel is open.',
  params: [
    { name: 'path', type: 'string', description: 'iris://history or iris://history/<conversation id>' },
  ],
})

registerRelayMethod('iris.tracing.export', async () => ({ days: await loadAllEvents() }), {
  description: 'Export browsing traces stored in the extension, keyed by day.',
  params: [],
})

registerRelayMethod('iris.settings.get', async () => {
  const { apiKey: _apiKey, browserRelayToken: _relayToken, remoteRelayToken: _remoteToken, exaApiKey: _exaKey, ...rest } = await loadSettings()
  return rest
}, {
  description: 'Read Iris settings. API keys and relay tokens are never returned.',
  params: [],
})
