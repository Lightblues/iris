import assert from 'node:assert/strict'
import { test } from 'node:test'
import { firstAnsweringTab, orderPlatformTabs, type TabAttempt } from './platformTabs'

const isChat = (url: string) => url.startsWith('https://chatgpt.com/')

test('order skips other sites and discarded tabs, puts the active tab first, then recent', () => {
  const tabs = [
    { id: 1, url: 'https://chatgpt.com/', lastAccessed: 10 },
    { id: 2, url: 'https://example.com/', active: true },
    { id: 3, url: 'https://chatgpt.com/c/x', discarded: true },
    { id: 4, url: 'https://chatgpt.com/', lastAccessed: 30 },
    { id: 5, url: 'https://chatgpt.com/', active: true, lastAccessed: 5 },
  ]
  assert.deepEqual(orderPlatformTabs(tabs, isChat), [5, 4, 1])
})

const script = (answers: Record<number, TabAttempt<string>>) => {
  const tried: number[] = []
  return { tried, attempt: async (id: number) => { tried.push(id); return answers[id] } }
}

test('an unreachable first tab is skipped for a signed-in one', async () => {
  const s = script({ 1: { kind: 'unreachable', message: 'Cannot access contents of the page' }, 2: { kind: 'ok', value: 'sessions' } })
  assert.deepEqual(await firstAnsweringTab([1, 2], s.attempt), { kind: 'ok', tabId: 2, value: 'sessions' })
})

test('a logged-out tab does not stop the search', async () => {
  const s = script({ 1: { kind: 'not_logged_in', message: 'no token' }, 2: { kind: 'ok', value: 'sessions' } })
  assert.deepEqual(await firstAnsweringTab([1, 2], s.attempt), { kind: 'ok', tabId: 2, value: 'sessions' })
})

test('not_logged_in wins over unreachable when nothing answers; empty means none', async () => {
  const s = script({ 1: { kind: 'unreachable', message: 'gone' }, 2: { kind: 'not_logged_in', message: 'no token' } })
  assert.deepEqual(await firstAnsweringTab([1, 2], s.attempt), { kind: 'not_logged_in', message: 'no token' })
  assert.deepEqual(await firstAnsweringTab([1], s.attempt), { kind: 'unreachable', message: 'gone' })
  assert.deepEqual(await firstAnsweringTab([], s.attempt), { kind: 'none' })
})
