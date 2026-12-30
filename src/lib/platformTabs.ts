/** Choosing which open tab of a chat site answers a relay call (iris-041). Pure, so it is testable without Chrome. */

export interface TabLike { id?: number; url?: string; active?: boolean; discarded?: boolean; lastAccessed?: number }

export type TabAttempt<T> =
  | { kind: 'ok'; value: T }
  | { kind: 'not_logged_in'; message: string }
  | { kind: 'unreachable'; message: string }

export type TabChoice<T> =
  | { kind: 'ok'; tabId: number; value: T }
  | { kind: 'not_logged_in'; message: string }
  | { kind: 'unreachable'; message: string }
  | { kind: 'none' }

/** Matching tabs that can run a content script: not discarded, active first, then most recently used. */
export function orderPlatformTabs(tabs: TabLike[], match: (url: string) => boolean): number[] {
  return tabs
    .filter(t => t.id != null && t.url && match(t.url) && !t.discarded)
    .sort((a, b) => Number(!!b.active) - Number(!!a.active) || (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))
    .map(t => t.id!)
}

/** Try each tab in order; the first that answers wins. `not_logged_in` only when every reachable tab said so. */
export async function firstAnsweringTab<T>(tabIds: number[], attempt: (tabId: number) => Promise<TabAttempt<T>>): Promise<TabChoice<T>> {
  let notLoggedIn: string | undefined
  let unreachable: string | undefined
  for (const tabId of tabIds) {
    const r = await attempt(tabId)
    if (r.kind === 'ok') return { kind: 'ok', tabId, value: r.value }
    if (r.kind === 'not_logged_in') notLoggedIn ??= r.message
    else unreachable ??= r.message
  }
  if (notLoggedIn) return { kind: 'not_logged_in', message: notLoggedIn }
  if (unreachable) return { kind: 'unreachable', message: unreachable }
  return { kind: 'none' }
}
