import { describe, expect, it } from 'vitest'
import { decodeFileText, decodeText } from './textDecode'

const utf8 = (s: string) => new TextEncoder().encode(s)
const bytes = (...b: number[]) => new Uint8Array(b)

function utf16(s: string, le: boolean): Uint8Array {
  const out = new Uint8Array(2 + s.length * 2)
  out.set(le ? [0xff, 0xfe] : [0xfe, 0xff])
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    out[2 + i * 2 + (le ? 0 : 1)] = c & 0xff
    out[2 + i * 2 + (le ? 1 : 0)] = c >> 8
  }
  return out
}

describe('decodeText', () => {
  it('reads UTF-8, with and without a BOM', () => {
    expect(decodeText(utf8('[server]\nname = Grüße €\n'))).toEqual({
      text: '[server]\nname = Grüße €\n', encoding: 'utf-8', utf8: true,
    })
    const withBom = new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('key=value')])
    expect(decodeText(withBom)).toEqual({ text: 'key=value', encoding: 'utf-8', utf8: true })
  })

  it('treats an empty file as (editable) text', () => {
    expect(decodeText(new Uint8Array())).toEqual({ text: '', encoding: 'utf-8', utf8: true })
  })

  it('reads UTF-16 with a BOM and flags it as not UTF-8', () => {
    const text = 'Windows Registry Editor\r\n"Name"="Wärt"\r\n'
    expect(decodeText(utf16(text, true))).toEqual({ text, encoding: 'utf-16le', utf8: false })
    expect(decodeText(utf16(text, false))).toEqual({ text, encoding: 'utf-16be', utf8: false })
  })

  it('falls back to Windows-1252 for legacy single-byte text', () => {
    // "Name=Müller\nStraße=5\n" in Windows-1252
    const cp1252 = bytes(0x4e, 0x61, 0x6d, 0x65, 0x3d, 0x4d, 0xfc, 0x6c, 0x6c, 0x65, 0x72, 0x0a,
      0x53, 0x74, 0x72, 0x61, 0xdf, 0x65, 0x3d, 0x35, 0x0a)
    expect(decodeText(cp1252)).toEqual({ text: 'Name=Müller\nStraße=5\n', encoding: 'windows-1252', utf8: false })
  })

  it('rejects binary data', () => {
    expect(decodeText(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d))).toBeNull() // PNG header
    expect(decodeText(bytes(0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0))).toBeNull() // ELF
    expect(decodeText(bytes(0xff, 0xfe, 0, 0, 0x41, 0, 0, 0))).toBeNull() // UTF-32 LE
    const noise = new Uint8Array(4096)
    for (let i = 0; i < noise.length; i++) noise[i] = (i * 197 + 13) % 256 || 1
    expect(decodeText(noise)).toBeNull()
  })

  it('rejects non-UTF-8 bytes that are not plausible Western text', () => {
    // Mostly high bytes: not UTF-8, and far too dense to be prose.
    const dense = new Uint8Array(512).fill(0xe9)
    expect(decodeText(dense)).toBeNull()
    // 0x81 is undefined in Windows-1252.
    expect(decodeText(bytes(0x41, 0x81, 0x42, 0xe4))).toBeNull()
  })

  it('tolerates the control characters real text files contain', () => {
    const log = utf8('\u001b[32mok\u001b[0m build\tdone\r\n\fpage two\n')
    expect(decodeText(log)?.encoding).toBe('utf-8')
  })

  it('does not reject a size-capped read cut inside a multi-byte character', () => {
    const full = utf8('aaaa€') // € = E2 82 AC
    const cut = full.subarray(0, full.length - 1)
    expect(decodeText(cut, { truncated: true })).toEqual({ text: 'aaaa', encoding: 'utf-8', utf8: true })
    // Without the hint the same bytes are simply not valid UTF-8.
    expect(decodeText(cut)?.utf8).not.toBe(true)
  })
})

describe('decodeFileText', () => {
  it('passes text through with its encoding', () => {
    expect(decodeFileText(utf8('hello'))).toEqual({ text: 'hello', encoding: 'utf-8' })
  })

  it('never fails: binary comes back flagged, so the host can refuse to edit it', () => {
    const r = decodeFileText(bytes(0x00, 0x01, 0x02, 0x41))
    expect(r.encoding).toBe('binary')
    expect(typeof r.text).toBe('string')
  })
})
