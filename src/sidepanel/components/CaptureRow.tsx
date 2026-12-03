import { useCallback, useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { CaptureResult, IntakeCaptureRecord, ListResult } from '@/lib/intakeCapture'
import type { CaptureSelectionResponse } from '@/lib/types'

const RECENT_LIMIT = 20

interface PageInfo {
  title: string
  url: string
}

/**
 * One click saves the page or the selected passage to intake. The background sends it over the
 * relay socket, which is already authenticated, and the server holds the intake key. Iris keeps
 * no copy beyond this row's status line and Recent.
 */
export function CaptureRow({ tabId }: { tabId: number }) {
  const [page, setPage] = useState<PageInfo>({ title: '', url: '' })
  const [hasSelection, setHasSelection] = useState(false)
  const [note, setNote] = useState('')
  const [status, setStatus] = useState<{ text: string; error: boolean } | null>(null)
  const [recent, setRecent] = useState<IntakeCaptureRecord[]>([])
  const busyRef = useRef(false)
  const [busy, setBusy] = useState(false)

  const readSelection = useCallback(async (): Promise<string> => {
    try {
      const res = (await chrome.tabs.sendMessage(tabId, { type: 'capture-selection' })) as CaptureSelectionResponse | undefined
      return res?.selection ?? ''
    } catch {
      return ''
    }
  }, [tabId])

  const loadRecent = useCallback(async () => {
    const res = (await chrome.runtime.sendMessage({
      type: 'capture_list',
      params: { source: 'iris', limit: RECENT_LIMIT },
    })) as ListResult | undefined
    if (res?.ok) setRecent(res.captures.slice(0, RECENT_LIMIT))
  }, [])

  const refresh = useCallback(async () => {
    try {
      const tab = await chrome.tabs.get(tabId)
      setPage({ title: tab.title ?? '', url: tab.url ?? '' })
    } catch {
      setPage({ title: '', url: '' })
    }
    setHasSelection(Boolean(await readSelection()))
  }, [tabId, readSelection])

  useEffect(() => {
    void refresh()
    void loadRecent()
  }, [refresh, loadRecent])

  // The selection lives on the page, so re-read it when the panel gets focus or a pointer back.
  useEffect(() => {
    const onFocus = () => { void refresh() }
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [refresh])

  const save = useCallback(async (kind: 'page' | 'passage') => {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(true)
    try {
      let selection = ''
      if (kind === 'passage') {
        selection = await readSelection()
        if (!selection) {
          setStatus({ text: 'Select some text on the page first.', error: true })
          return
        }
      }
      const result = (await chrome.runtime.sendMessage({
        type: 'capture_save',
        params: { url: page.url, title: page.title, selection, note, kind: kind === 'page' ? 'page' : 'selection' },
      })) as CaptureResult | undefined
      if (!result?.ok) {
        setStatus({ text: result?.error ?? 'capture failed', error: true })
        return
      }
      setStatus({ text: result.created ? 'Saved.' : 'Already saved.', error: false })
      setNote('')
      void loadRecent()
    } finally {
      busyRef.current = false
      setBusy(false)
    }
  }, [page, note, readSelection, loadRecent])

  return (
    <div
      className="border-t px-3 py-1.5 space-y-1 bg-muted/20"
      onPointerEnter={() => { void refresh() }}
    >
      <div className="flex items-baseline gap-1.5 text-[11px] min-w-0">
        <span className="truncate text-foreground" title={page.title}>{page.title || 'Untitled page'}</span>
        <span className="truncate text-muted-foreground" title={page.url}>{page.url}</span>
      </div>
      <div className="flex items-center gap-1">
        <Button
          variant="outline"
          size="sm"
          className="h-7 px-2 text-xs shrink-0"
          disabled={busy}
          onClick={() => { void save('page') }}
        >
          Save page
        </Button>
        <Button
          variant="outline"
          size="sm"
          className="h-7 px-2 text-xs shrink-0"
          disabled={busy || !hasSelection}
          title={hasSelection ? 'Save the selected passage' : 'Select text on the page first'}
          onClick={() => { void save('passage') }}
        >
          Save passage
        </Button>
        <Input
          value={note}
          onChange={e => setNote(e.target.value)}
          placeholder="note…"
          className="h-7 min-w-0 flex-1 px-2 text-xs"
        />
      </div>
      {status && (
        <p className={`text-[11px] ${status.error ? 'text-destructive' : 'text-muted-foreground'}`}>{status.text}</p>
      )}
      {recent.length > 0 && (
        <div className="space-y-0.5">
          <p className="text-[10px] uppercase tracking-wide text-muted-foreground">Recent</p>
          <div className="max-h-24 overflow-y-auto space-y-0.5">
            {recent.map(item => (
              <div key={item.id} className="flex items-baseline gap-1.5 text-[11px] min-w-0">
                <span className="truncate text-foreground" title={item.title}>{item.title || 'Untitled page'}</span>
                <span className="truncate text-muted-foreground" title={item.url}>{item.url}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  )
}
