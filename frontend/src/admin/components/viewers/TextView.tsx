import { useEffect, useMemo, useState } from 'react'
import { Check, Copy, Download, WrapText } from 'lucide-react'
import { baseName, highlightLang, languageLabel } from '../../lib/fileTypes'
import { escapeHtml, splitHighlightedLines } from '../../lib/highlightLines'
import { encodingLabel, type LoadedEncoding } from '../../lib/textDecode'

type Props = {
  path: string
  content: string
  /** Where "Download" gets the original file from. Absent when there is no
   *  URL that serves it (an encrypted space) — the text itself is saved then. */
  url?: string
  /** Set when the file is not UTF-8: shown as a badge, and the reason it can't
   *  be edited (the editor always saves UTF-8). */
  encoding?: LoadedEncoding
  /** Only the head of the file was loaded (size-capped read). */
  truncated?: boolean
}

/** Above this, colouring costs more than it helps — the text still shows. */
const HIGHLIGHT_MAX_CHARS = 200_000
/** Lines rendered up front; the rest is one click away. Keeps a 50k-line log
 *  from building 50k DOM rows before the reader has seen the first screen. */
const INITIAL_LINES = 5000

const WRAP_KEY = 'notation.textview.wrap'

function initialWrap(): boolean {
  try {
    const saved = localStorage.getItem(WRAP_KEY)
    if (saved !== null) return saved === '1'
  } catch { /* storage unavailable */ }
  // No preference yet: wrap on a phone, scroll sideways on a desktop.
  return typeof window !== 'undefined' && window.innerWidth < 640
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`
  return `${(n / (1024 * 1024)).toFixed(1)} MB`
}

/**
 * Read-only view for any text file that isn't markdown: source code, config,
 * logs, plain text. Fills the pane in the app's own colours, with line numbers,
 * optional wrapping, copy and download.
 *
 * The text paints immediately; syntax colours follow once highlight.js has
 * loaded, so opening a file never waits on the highlighter.
 */
export function TextView({ path, content, url, encoding, truncated }: Props) {
  const [wrap, setWrap] = useState(initialWrap)
  const [showAll, setShowAll] = useState(false)
  const [copied, setCopied] = useState(false)
  const [highlighted, setHighlighted] = useState<{ for: string; lines: string[] } | null>(null)

  // One entry per line, without a phantom last line for a trailing newline.
  const plainLines = useMemo(() => {
    const lines = content.split('\n')
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
    return lines
  }, [content])
  const byteSize = useMemo(() => new Blob([content]).size, [content])

  useEffect(() => { setShowAll(false) }, [path, content])

  useEffect(() => {
    if (content.length === 0 || content.length > HIGHLIGHT_MAX_CHARS) return
    let cancelled = false
    const lang = highlightLang(path)
    void import('highlight.js').then(({ default: hljs }) => {
      if (cancelled || !hljs.getLanguage(lang) || lang === 'plaintext') return
      try {
        const html = hljs.highlight(content, { language: lang, ignoreIllegals: true }).value
        const lines = splitHighlightedLines(html)
        if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop()
        if (!cancelled) setHighlighted({ for: content, lines })
      } catch {
        // A grammar that throws must not cost the reader their file.
      }
    })
    return () => { cancelled = true }
  }, [content, path])

  const lineCount = plainLines.length
  const shown = showAll ? lineCount : Math.min(lineCount, INITIAL_LINES)
  // Highlighted lines apply only while they belong to the content on screen.
  const colour = highlighted && highlighted.for === content && highlighted.lines.length === lineCount
    ? highlighted.lines
    : null

  // Setting innerHTML is deliberate and safe: every line is either escaped here
  // or produced by highlight.js, which escapes the text it wraps in spans.
  const html = useMemo(() => {
    let out = ''
    for (let i = 0; i < shown; i++) {
      out += `<span class="tl">${colour ? colour[i] : escapeHtml(plainLines[i])}\n</span>`
    }
    return out
  }, [plainLines, colour, shown])

  function toggleWrap() {
    setWrap(w => {
      try { localStorage.setItem(WRAP_KEY, w ? '0' : '1') } catch { /* ignore */ }
      return !w
    })
  }

  function copy() {
    void navigator.clipboard?.writeText(content).then(() => {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1200)
    })
  }

  // No file URL: save what is on screen. Only offered for UTF-8, where the
  // text re-encodes to the same bytes the file has.
  function downloadText() {
    const href = URL.createObjectURL(new Blob([content], { type: 'text/plain;charset=utf-8' }))
    const a = document.createElement('a')
    a.href = href
    a.download = baseName(path)
    a.click()
    window.setTimeout(() => URL.revokeObjectURL(href), 1000)
  }

  const filename = baseName(path)
  const digits = String(Math.max(lineCount, 1)).length
  const btn = 'p-1.5 rounded-md transition-colors text-[var(--notation-fg-muted)] hover:text-[var(--notation-fg)] hover:bg-[var(--notation-bg-alt)]'
  const meta = [
    languageLabel(path),
    `${lineCount.toLocaleString()} ${lineCount === 1 ? 'line' : 'lines'}`,
    formatBytes(byteSize),
  ]

  return (
    <div className="flex-1 flex flex-col min-h-0 bg-[var(--notation-bg)]">
      <div className="flex items-center gap-3 pl-4 pr-2 py-1 border-b border-[var(--notation-border)] flex-shrink-0 min-w-0">
        <span className="font-mono text-xs text-[var(--notation-fg)] truncate min-w-0">{filename}</span>
        <span className="text-xs text-[var(--notation-fg-muted)] whitespace-nowrap hidden sm:inline">{meta.join(' · ')}</span>
        {encoding && encoding !== 'utf-8' && (
          <span
            className="text-[11px] px-1.5 py-0.5 rounded border border-[var(--notation-border)] text-[var(--notation-fg-muted)] whitespace-nowrap"
            title="This file is not UTF-8. It is shown decoded, but can't be edited here because saving would re-encode it."
          >
            {encodingLabel(encoding)} · read-only
          </span>
        )}
        <div className="ml-auto flex items-center gap-1 flex-shrink-0">
          <button onClick={toggleWrap} className={`${btn} ${wrap ? 'bg-[var(--notation-bg-alt)] text-[var(--notation-fg)]' : ''}`} title="Wrap long lines" aria-label="Wrap long lines" aria-pressed={wrap}>
            <WrapText size={16} />
          </button>
          <button onClick={copy} className={btn} title="Copy contents" aria-label="Copy contents">
            {copied ? <Check size={16} /> : <Copy size={16} />}
          </button>
          {url ? (
            <a href={url} download={filename} className={btn} title="Download" aria-label="Download">
              <Download size={16} />
            </a>
          ) : (!encoding || encoding === 'utf-8') && (
            <button onClick={downloadText} className={btn} title="Download" aria-label="Download">
              <Download size={16} />
            </button>
          )}
        </div>
      </div>
      {truncated && (
        <div className="px-4 py-1.5 text-xs text-[var(--notation-fg-muted)] border-b border-[var(--notation-border)] bg-[var(--notation-bg-alt)] flex-shrink-0">
          Large file — showing the beginning only. Download it to see everything.
        </div>
      )}
      <div className="flex-1 overflow-auto min-h-0" tabIndex={0}>
        {lineCount === 0 ? (
          <p className="p-6 text-sm text-[var(--notation-fg-muted)]">This file is empty.</p>
        ) : (
          <pre
            className={`hljs file-text${wrap ? ' is-wrapped' : ''}`}
            style={{ ['--tl-gutter' as string]: `${digits + 3}ch` }}
          >
            <code dangerouslySetInnerHTML={{ __html: html }} />
          </pre>
        )}
        {shown < lineCount && (
          <div className="px-4 pb-10">
            <button
              onClick={() => setShowAll(true)}
              className="text-xs px-3 py-1.5 rounded-md border border-[var(--notation-border)] text-[var(--notation-fg)] hover:bg-[var(--notation-bg-alt)] transition-colors"
            >
              Show the remaining {(lineCount - shown).toLocaleString()} lines
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
