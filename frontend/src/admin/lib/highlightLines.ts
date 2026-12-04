/**
 * Split highlight.js output into one HTML fragment per source line.
 *
 * highlight.js returns a single HTML string in which a token may span several
 * lines (a block comment, a multi-line string). The text view renders each line
 * as its own element — that is what gives it line numbers and a hanging indent
 * when wrapping — so every line must be well-formed on its own: spans still
 * open at a line break are closed there and re-opened on the next line.
 *
 * The input is trusted to be highlight.js output: text is already escaped and
 * the only tags are `<span …>` / `</span>`.
 */
export function splitHighlightedLines(html: string): string[] {
  const lines: string[] = []
  const open: string[] = [] // opening tags currently in effect
  let cur = ''
  let i = 0
  while (i < html.length) {
    const ch = html[i]
    if (ch === '<') {
      const end = html.indexOf('>', i)
      if (end < 0) { cur += html.slice(i); break }
      const tag = html.slice(i, end + 1)
      if (tag.startsWith('</')) open.pop()
      else open.push(tag)
      cur += tag
      i = end + 1
    } else if (ch === '\n') {
      lines.push(cur + '</span>'.repeat(open.length))
      cur = open.join('')
      i++
    } else {
      const next = nextSpecial(html, i)
      cur += html.slice(i, next)
      i = next
    }
  }
  lines.push(cur + '</span>'.repeat(open.length))
  return lines
}

function nextSpecial(s: string, from: number): number {
  for (let i = from; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c === 60 /* < */ || c === 10 /* \n */) return i
  }
  return s.length
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}
