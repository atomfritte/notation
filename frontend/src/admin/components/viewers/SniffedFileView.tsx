import { useEffect, useRef, useState } from 'react'
import { decodeText, type DecodedText } from '../../lib/textDecode'
import { DownloadView } from './DownloadView'
import { TextView } from './TextView'

/** What the viewer learned about a file whose name didn't say what it is. */
export type DetectedText = {
  path: string
  content: string
  etag: string | null
}

type Props = {
  path: string
  url: string
  /** Already-decrypted bytes (encrypted space) — used instead of fetching. */
  bytes?: Uint8Array
  /**
   * Called with the text when the file turned out to be UTF-8 that was read in
   * full — i.e. the host may offer its editor for it — and with `null` whenever
   * that is not (or no longer) known: while (re)loading, for another encoding,
   * for a size-capped read. The host therefore never edits from a stale read.
   */
  onTextDetected?: (t: DetectedText | null) => void
}

/** Enough to tell text from binary before committing to the full read. */
const SNIFF_BYTES = 8192
/** Text beyond this is shown truncated rather than loaded whole. */
const MAX_TEXT_BYTES = 2 * 1024 * 1024

type State =
  | { status: 'loading' }
  | { status: 'text'; decoded: DecodedText; truncated: boolean }
  | { status: 'binary' }
  | { status: 'error'; message: string }

function concat(chunks: Uint8Array[], total: number): Uint8Array {
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) { out.set(c, off); off += c.length }
  return out
}

/**
 * Read up to MAX_TEXT_BYTES from `url`, giving up as soon as the head looks
 * binary — a multi-gigabyte disk image costs one 8 KB read, not a download.
 */
async function readHead(url: string, signal: AbortSignal): Promise<{ bytes: Uint8Array; truncated: boolean; etag: string | null } | 'binary'> {
  const res = await fetch(url, { signal })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const etag = res.headers.get('ETag')
  const reader = res.body?.getReader()
  if (!reader) {
    const bytes = new Uint8Array(await res.arrayBuffer())
    return { bytes: bytes.subarray(0, MAX_TEXT_BYTES), truncated: bytes.length > MAX_TEXT_BYTES, etag }
  }
  const chunks: Uint8Array[] = []
  let total = 0
  let sniffed = false
  for (;;) {
    const { done, value } = await reader.read()
    if (value) { chunks.push(value); total += value.length }
    if (!sniffed && (total >= SNIFF_BYTES || done)) {
      sniffed = true
      const head = concat(chunks, total).subarray(0, SNIFF_BYTES)
      if (decodeText(head, { truncated: !done || total > SNIFF_BYTES }) === null) {
        void reader.cancel()
        return 'binary'
      }
    }
    if (done) return { bytes: concat(chunks, total), truncated: false, etag }
    if (total > MAX_TEXT_BYTES) {
      void reader.cancel()
      return { bytes: concat(chunks, total).subarray(0, MAX_TEXT_BYTES), truncated: true, etag }
    }
  }
}

/**
 * Viewer for a file whose NAME doesn't identify it. Looks at the content: text
 * opens in the text view like any other source file, anything else is offered
 * as a download. This is what makes `notes.foo`, an extension-less script or a
 * config format we've never heard of readable without a list entry for each.
 */
export function SniffedFileView({ path, url, bytes, onTextDetected }: Props) {
  const [state, setState] = useState<State>({ status: 'loading' })
  const onTextRef = useRef(onTextDetected)
  useEffect(() => { onTextRef.current = onTextDetected }, [onTextDetected])

  useEffect(() => {
    const ac = new AbortController()
    setState({ status: 'loading' })
    onTextRef.current?.(null)
    const settle = (data: Uint8Array, truncated: boolean, etag: string | null) => {
      const decoded = decodeText(data, { truncated })
      if (!decoded) { setState({ status: 'binary' }); return }
      setState({ status: 'text', decoded, truncated })
      if (decoded.utf8 && !truncated) onTextRef.current?.({ path, content: decoded.text, etag })
    }
    if (bytes) {
      const truncated = bytes.length > MAX_TEXT_BYTES
      settle(truncated ? bytes.subarray(0, MAX_TEXT_BYTES) : bytes, truncated, null)
      return
    }
    readHead(url, ac.signal)
      .then(r => {
        if (ac.signal.aborted) return
        if (r === 'binary') setState({ status: 'binary' })
        else settle(r.bytes, r.truncated, r.etag)
      })
      .catch(e => { if (!ac.signal.aborted) setState({ status: 'error', message: String(e) }) })
    return () => ac.abort()
  }, [path, url, bytes])

  if (state.status === 'loading') {
    return (
      <div className="flex-1 flex items-center justify-center text-[var(--notation-fg-muted)] text-sm">
        Loading…
      </div>
    )
  }
  if (state.status === 'text') {
    return (
      <TextView
        path={path}
        content={state.decoded.text}
        url={url}
        encoding={state.decoded.encoding}
        truncated={state.truncated}
      />
    )
  }
  return (
    <DownloadView
      url={url}
      path={path}
      note={state.status === 'error' ? `Could not load a preview (${state.message}).` : undefined}
    />
  )
}
