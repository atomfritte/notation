import { describe, expect, it } from 'vitest'
import { escapeHtml, splitHighlightedLines } from './highlightLines'

describe('splitHighlightedLines', () => {
  it('splits plain escaped text on newlines', () => {
    expect(splitHighlightedLines('a\nb &lt; c\n')).toEqual(['a', 'b &lt; c', ''])
  })

  it('keeps single-line tokens intact', () => {
    expect(splitHighlightedLines('<span class="hljs-keyword">int</span> x;\nreturn;')).toEqual([
      '<span class="hljs-keyword">int</span> x;',
      'return;',
    ])
  })

  it('closes and re-opens a token that spans lines', () => {
    expect(splitHighlightedLines('<span class="hljs-comment">/* a\n   b */</span>\nx')).toEqual([
      '<span class="hljs-comment">/* a</span>',
      '<span class="hljs-comment">   b */</span>',
      'x',
    ])
  })

  it('re-opens nested tokens in order', () => {
    const html = '<span class="a">1<span class="b">2\n3</span>4\n5</span>'
    expect(splitHighlightedLines(html)).toEqual([
      '<span class="a">1<span class="b">2</span></span>',
      '<span class="a"><span class="b">3</span>4</span>',
      '<span class="a">5</span>',
    ])
  })

  it('preserves blank lines inside a multi-line token', () => {
    expect(splitHighlightedLines('<span class="s">a\n\nb</span>')).toEqual([
      '<span class="s">a</span>',
      '<span class="s"></span>',
      '<span class="s">b</span>',
    ])
  })

  it('round-trips the text of real highlight.js output', async () => {
    const { default: hljs } = await import('highlight.js')
    const src = '#ifndef A_H\n#define A_H\n/* multi\n   line */\nint f(const char *s); // "x"\n#endif\n'
    const lines = splitHighlightedLines(hljs.highlight(src, { language: 'c' }).value)
    const text = lines.map(l => l.replace(/<[^>]+>/g, '')).join('\n')
    expect(text).toBe(escapeHtml(src))
    for (const l of lines) {
      expect((l.match(/<span/g) ?? []).length).toBe((l.match(/<\/span>/g) ?? []).length)
    }
  })
})
