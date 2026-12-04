import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { Download, Maximize2, Minimize2 } from 'lucide-react'
import * as api from '../lib/api'
import { fileKind } from '../lib/fileTypes'
import type { LoadedEncoding } from '../lib/textDecode'
import { MarkdownView } from './MarkdownView'
import { AudioView } from './viewers/AudioView'
import { DownloadView } from './viewers/DownloadView'
import { SniffedFileView, type DetectedText } from './viewers/SniffedFileView'
import { TextView } from './viewers/TextView'
import { VideoView } from './viewers/VideoView'

// Heavy viewers go in their own lazy chunks: SheetJS ~700KB, Mammoth ~1MB.
// Loaded only when the user opens a spreadsheet / DOCX.
const SpreadsheetView = lazy(() => import('./viewers/SpreadsheetView'))
const WordView = lazy(() => import('./viewers/WordView'))

type Props = {
  spaceID: string
  path: string
  content: string
  theme: 'light' | 'dark'
  /** Override the URL builder. Admin defaults to api.fileURL; share SPA can
   * pass a share-token aware variant so the same component renders for both. */
  urlFor?: (path: string) => string
  /** Already-decrypted bytes for byte-parsing viewers (docx / xlsx) in an
   * encrypted space. When present those viewers parse these directly instead of
   * fetching the URL (whose server endpoint 409s for ciphertext). URL-based
   * viewers (image / pdf / video / audio) read `urlFor`, which the encrypted
   * adapter points at a blob: object URL for the same decrypted bytes. */
  bytes?: Uint8Array
  /** Encoding the host decoded `content` from, when it isn't UTF-8 (badge +
   *  "read-only" note in the text view). */
  encoding?: LoadedEncoding
  /** A file with an unrecognised name turned out to be editable UTF-8 text. */
  onTextDetected?: (t: DetectedText | null) => void
}

/**
 * FileViewer is the read-only dispatcher for any file in the Space. The file
 * name picks the viewer (see `fileKind`):
 *
 *   markdown      .md .markdown        → MarkdownView (rehype pipeline + comments)
 *   image         .png .jpg .svg …     → ImageView (direct backend URL)
 *   pdf           .pdf                 → PDFView (iframe)
 *   audio / video .mp3 … / .mp4 …      → native <audio> / <video> with Range support
 *   word          .docx                → WordView (mammoth + DOMPurify, lazy)
 *   spreadsheet   .xlsx .ods .csv …    → SpreadsheetView (SheetJS + DOMPurify, lazy)
 *   text          code, config, logs,  → TextView (themed, line numbers, highlight.js)
 *                 plain text, Makefile
 *   binary        .zip .exe .ttf …     → DownloadView
 *   unknown       anything else        → SniffedFileView: text if the bytes are
 *                                        text, otherwise a download
 *
 * For byte-rendered kinds the caller can pass an empty `content` — the viewer
 * reads the file URL (or `bytes`) directly.
 */
export function FileViewer({ spaceID, path, content, theme, urlFor, bytes, encoding, onTextDetected }: Props) {
  const resolveURL = urlFor ?? ((p: string) => api.fileURL(spaceID, p))
  const url = resolveURL(path)

  switch (fileKind(path)) {
    case 'markdown':
      return <MarkdownView content={content} theme={theme} />
    case 'image':
      return <ImageView url={url} path={path} />
    case 'pdf':
      return <PDFView url={url} path={path} />
    case 'audio':
      return <AudioView url={url} path={path} />
    case 'video':
      return <VideoView url={url} path={path} />
    case 'word':
      return (
        <Suspense fallback={<LazyLoading />}>
          <WordView url={url} bytes={bytes} path={path} />
        </Suspense>
      )
    case 'spreadsheet':
      return (
        <Suspense fallback={<LazyLoading />}>
          <SpreadsheetView url={url} bytes={bytes} path={path} />
        </Suspense>
      )
    case 'text':
      return <TextView content={content} path={path} url={url || undefined} encoding={encoding} />
    case 'binary':
      return <DownloadView url={url} path={path} />
    case 'unknown':
      return <SniffedFileView path={path} url={url} bytes={bytes} onTextDetected={onTextDetected} />
  }
}

function LazyLoading() {
  return (
    <div className="flex-1 flex items-center justify-center text-[var(--notation-fg-muted)] text-sm">
      Loading viewer…
    </div>
  )
}

function ImageView({ url, path }: { url: string; path: string }) {
  return (
    <div className="flex-1 flex items-center justify-center bg-[var(--notation-bg-elevated)]/50 bg-[var(--notation-bg-elevated)]/30 p-8 overflow-auto">
      <img
        src={url}
        alt={path}
        className="max-w-full max-h-full object-contain rounded-md shadow-md"
      />
    </div>
  )
}

function PDFView({ url, path }: { url: string; path: string }) {
  // Fullscreen toggles the wrapper (toolbar + iframe), so the controls stay
  // reachable while the PDF fills the screen. We track the actual fullscreen
  // element rather than a local boolean so the Esc-key exit (browser-driven)
  // keeps the button icon in sync.
  const wrapRef = useRef<HTMLDivElement>(null)
  const [isFull, setIsFull] = useState(false)
  useEffect(() => {
    const onChange = () => setIsFull(document.fullscreenElement === wrapRef.current)
    document.addEventListener('fullscreenchange', onChange)
    return () => document.removeEventListener('fullscreenchange', onChange)
  }, [])

  function toggleFullscreen() {
    if (document.fullscreenElement) void document.exitFullscreen()
    else void wrapRef.current?.requestFullscreen()
  }

  const filename = path.split('/').pop() ?? path
  const btn = 'p-1.5 rounded-md transition-colors text-[var(--notation-fg-muted)] hover:text-[var(--notation-fg)] hover:bg-[var(--notation-bg-alt)]'

  return (
    <div ref={wrapRef} className="flex-1 flex flex-col min-h-0 bg-[var(--notation-bg-elevated)]">
      <div className="flex items-center justify-end gap-1 px-2 py-1 border-b border-[var(--notation-border)] bg-[var(--notation-bg-elevated)] flex-shrink-0">
        <a href={url} download={filename} className={btn} title="Download PDF">
          <Download size={16} />
        </a>
        <button onClick={toggleFullscreen} className={btn} title={isFull ? 'Exit fullscreen (Esc)' : 'Fullscreen'}>
          {isFull ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
        </button>
      </div>
      <iframe
        src={url}
        title={path}
        className="flex-1 w-full border-0 bg-[var(--notation-bg-alt)] bg-[var(--notation-bg-elevated)]"
      />
    </div>
  )
}
