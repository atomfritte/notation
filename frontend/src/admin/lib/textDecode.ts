/**
 * textDecode — decide from the BYTES whether a file is text, and decode it.
 *
 * A file's extension is only a hint: `settings.conf`, `LICENSE`, `notes.foo`
 * and a Windows-exported `.ini` are all text, and no extension list will ever
 * be complete. The viewer therefore falls back to the content itself for any
 * name it doesn't recognise, and uses the same check to notice when a file that
 * is *named* like text isn't UTF-8.
 *
 * Encodings handled:
 *   - UTF-8, with or without BOM (the overwhelming majority)
 *   - UTF-16 LE/BE with a BOM (Windows `.reg`, some exported `.ini`/`.csv`)
 *   - Windows-1252 as the last resort for single-byte Western text — the usual
 *     encoding of legacy `.ini`/`.txt` files with umlauts
 *
 * Only UTF-8 round-trips through the editor (which always saves UTF-8), so
 * callers must treat every other encoding as read-only — see {@link DecodedText.utf8}.
 */

export type TextEncoding = 'utf-8' | 'utf-16le' | 'utf-16be' | 'windows-1252'

export type DecodedText = {
  text: string
  encoding: TextEncoding
  /** True when the file is UTF-8, i.e. saving the edited text back as UTF-8
   *  does not change how the rest of the file is encoded. */
  utf8: boolean
}

/** How much of a file we inspect for the binary/text decision. */
const SNIFF_BYTES = 8192

/**
 * What a host learned while loading a file it expected to be text: the encoding
 * it was decoded from, or `binary` when the bytes weren't text after all (a
 * mis-named file). Only `utf-8` is safe to hand to the editor.
 */
export type LoadedEncoding = TextEncoding | 'binary'

/** Human label for an encoding badge. */
export function encodingLabel(e: LoadedEncoding): string {
  switch (e) {
    case 'utf-8': return 'UTF-8'
    case 'utf-16le': return 'UTF-16 LE'
    case 'utf-16be': return 'UTF-16 BE'
    case 'windows-1252': return 'Windows-1252'
    case 'binary': return 'Not text'
  }
}

// C0 control characters that legitimately occur in text files: tab, LF, VT, FF,
// CR, and ESC (ANSI colour codes in captured logs).
function isTextControl(b: number): boolean {
  return b === 0x09 || b === 0x0a || b === 0x0b || b === 0x0c || b === 0x0d || b === 0x1b
}

/** Share of bytes in the sample that are control characters no text file uses. */
function badControlRatio(sample: Uint8Array): number {
  if (sample.length === 0) return 0
  let bad = 0
  for (let i = 0; i < sample.length; i++) {
    const b = sample[i]
    if ((b < 0x20 && !isTextControl(b)) || b === 0x7f) bad++
  }
  return bad / sample.length
}

/**
 * Drop an incomplete UTF-8 sequence from the end of a buffer that was cut at an
 * arbitrary byte (a size-capped read), so a strict decode doesn't reject an
 * otherwise valid file because of where the cut happened to land.
 */
function trimPartialUtf8Tail(bytes: Uint8Array): Uint8Array {
  const n = bytes.length
  for (let back = 1; back <= 3 && back <= n; back++) {
    const b = bytes[n - back]
    if ((b & 0xc0) === 0x80) continue // continuation byte — keep looking for the lead
    const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : b >= 0xc0 ? 2 : 1
    return need > back ? bytes.subarray(0, n - back) : bytes
  }
  return bytes
}

function strictDecode(label: string, bytes: Uint8Array): string | null {
  try {
    return new TextDecoder(label, { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

/**
 * Decode `bytes` as text, or return null when they look binary.
 *
 * Pass `truncated: true` when `bytes` is only the head of a larger file.
 */
export function decodeText(bytes: Uint8Array, opts: { truncated?: boolean } = {}): DecodedText | null {
  if (bytes.length === 0) return { text: '', encoding: 'utf-8', utf8: true }

  // UTF-16 announces itself with a BOM. (FF FE 00 00 would be UTF-32 LE, which
  // browsers can't decode — treat it as binary.)
  if (bytes.length >= 2) {
    const le = bytes[0] === 0xff && bytes[1] === 0xfe
    const be = bytes[0] === 0xfe && bytes[1] === 0xff
    if (le && bytes.length >= 4 && bytes[2] === 0 && bytes[3] === 0) return null
    if (le || be) {
      const even = bytes.length % 2 === 0 ? bytes : bytes.subarray(0, bytes.length - 1)
      const text = strictDecode(le ? 'utf-16le' : 'utf-16be', even)
      if (text === null || /[\u0000-\u0008\u000e-\u001a\u001c-\u001f]/.test(text.slice(0, SNIFF_BYTES))) return null
      return { text, encoding: le ? 'utf-16le' : 'utf-16be', utf8: false }
    }
  }

  const sample = bytes.subarray(0, SNIFF_BYTES)
  // A NUL byte never appears in single-byte or UTF-8 text.
  if (sample.includes(0)) return null
  // A handful of stray control bytes is tolerated (a form feed, a bell in a
  // log); a file made of them is not text.
  if (badControlRatio(sample) > 0.02) return null

  const utf8 = strictDecode('utf-8', opts.truncated ? trimPartialUtf8Tail(bytes) : bytes)
  if (utf8 !== null) return { text: utf8, encoding: 'utf-8', utf8: true }

  // Not UTF-8. Accept it as Windows-1252 only when it plausibly is Western
  // single-byte text: no control bytes at all, none of the five code points
  // Windows-1252 leaves undefined, and mostly ASCII.
  let high = 0
  for (let i = 0; i < sample.length; i++) {
    const b = sample[i]
    if ((b < 0x20 && !isTextControl(b)) || b === 0x7f) return null
    if (b === 0x81 || b === 0x8d || b === 0x8f || b === 0x90 || b === 0x9d) return null
    if (b >= 0x80) high++
  }
  if (high / sample.length > 0.3) return null
  return { text: new TextDecoder('windows-1252').decode(bytes), encoding: 'windows-1252', utf8: false }
}

/**
 * Decode a file the host loads as text because of its NAME. Never fails: bytes
 * that aren't text come back as a best-effort UTF-8 rendering flagged `binary`,
 * so the caller can still show something but knows not to offer editing.
 */
export function decodeFileText(bytes: Uint8Array): { text: string; encoding: LoadedEncoding } {
  const decoded = decodeText(bytes)
  if (decoded) return { text: decoded.text, encoding: decoded.encoding }
  return { text: new TextDecoder().decode(bytes), encoding: 'binary' }
}
