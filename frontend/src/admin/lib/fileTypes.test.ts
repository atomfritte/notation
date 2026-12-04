import { describe, expect, it } from 'vitest'
import {
  baseName,
  fileKind,
  findDefaultFile,
  highlightLang,
  isImageFile,
  isMarkdownFile,
  isProbablyTextFile,
  isSpreadsheetFile,
  isTextFile,
  languageLabel,
  mimeForPath,
  monacoLang,
  rendersFromBytes,
} from './fileTypes'

describe('file-extension classifiers', () => {
  it('detects markdown variants', () => {
    expect(isMarkdownFile('a.md')).toBe(true)
    expect(isMarkdownFile('NESTED/FOLDER/notes.MARKDOWN')).toBe(true)
    expect(isMarkdownFile('readme.mdx')).toBe(true)
    expect(isMarkdownFile('image.png')).toBe(false)
    expect(isMarkdownFile('no-extension')).toBe(false)
  })

  it('recognises well-known extension-less text files by name', () => {
    for (const p of ['LICENSE', 'Makefile', 'docker/Dockerfile', 'Dockerfile.dev', 'CHANGELOG', 'Gemfile']) {
      expect(isTextFile(p)).toBe(true)
      expect(fileKind(p)).toBe('text')
    }
  })

  it('does not guess for names it cannot place', () => {
    expect(isTextFile('mystery')).toBe(false)
    expect(isTextFile('notes.foo')).toBe(false)
    expect(fileKind('mystery')).toBe('unknown')
    expect(fileKind('notes.foo')).toBe('unknown')
    // Bulk listings still include extension-less names, as before.
    expect(isProbablyTextFile('mystery')).toBe(true)
    expect(isProbablyTextFile('notes.foo')).toBe(false)
    expect(isProbablyTextFile('archive.zip')).toBe(false)
  })

  it('takes the extension from the file name, not from a dotted directory', () => {
    expect(baseName('a/b.d/c.txt')).toBe('c.txt')
    expect(fileKind('conf.d/mystery')).toBe('unknown')
    expect(fileKind('v1.2/README')).toBe('text')
    expect(isMarkdownFile('notes.md/raw')).toBe(false)
  })

  it('handles dotfiles', () => {
    for (const p of ['.gitignore', '.env', '.env.local', '.bashrc', 'cfg/.eslintignore', '.npmrc']) {
      expect(isTextFile(p)).toBe(true)
    }
  })

  it('does not mistake a format with its own viewer for text because of its stem', () => {
    expect(isTextFile('readme.png')).toBe(false)
    expect(isTextFile('changelog.pdf')).toBe(false)
    expect(isTextFile('license.zip')).toBe(false)
    expect(fileKind('readme.png')).toBe('image')
  })

  it('routes spreadsheet formats correctly', () => {
    expect(isSpreadsheetFile('data.xlsx')).toBe(true)
    expect(isSpreadsheetFile('data.csv')).toBe(true)
    expect(isImageFile('chart.csv')).toBe(false)
  })
})

describe('fileKind', () => {
  it('classifies config and source files the old list missed as text', () => {
    for (const p of [
      'config.ini', 'app.cfg', 'nginx.conf', 'app.properties', 'unit.service', 'Cargo.lock',
      'go.mod', 'src/util.h', 'src/util.hpp', 'main.lua', 'script.pl', 'notes.rst',
      'paper.tex', 'fix.patch', 'cert.pem', 'run.log', 'data.jsonl', 'App.vue',
    ]) {
      expect(fileKind(p), p).toBe('text')
    }
  })

  it('keeps the richer viewer as the default for dual-natured formats', () => {
    expect(fileKind('data.csv')).toBe('spreadsheet')
    expect(fileKind('logo.svg')).toBe('image')
    // …while they stay editable as text.
    expect(isTextFile('data.csv')).toBe(true)
    expect(isTextFile('logo.svg')).toBe(true)
  })

  it('sends known binaries straight to download and sniffs the rest', () => {
    for (const p of ['a.zip', 'setup.exe', 'font.woff2', 'old.doc', 'scan.tiff', 'db.sqlite']) {
      expect(fileKind(p), p).toBe('binary')
    }
    for (const p of ['data.xyz', 'backup.bak', 'mystery', 'file.dat']) {
      expect(fileKind(p), p).toBe('unknown')
    }
  })

  it('covers every byte viewer', () => {
    expect(fileKind('a.md')).toBe('markdown')
    expect(fileKind('a.PNG')).toBe('image')
    expect(fileKind('a.pdf')).toBe('pdf')
    expect(fileKind('a.mp3')).toBe('audio')
    expect(fileKind('a.mp4')).toBe('video')
    expect(fileKind('a.docx')).toBe('word')
    expect(fileKind('a.xlsx')).toBe('spreadsheet')
  })
})

describe('language id maps', () => {
  it('maps common extensions to monaco language ids', () => {
    expect(monacoLang('foo.ts')).toBe('typescript')
    expect(monacoLang('foo.tsx')).toBe('typescript')
    expect(monacoLang('foo.go')).toBe('go')
    expect(monacoLang('foo.unknown')).toBe('plaintext')
  })

  it('falls through to extension as hljs language when unmapped', () => {
    expect(highlightLang('foo.ts')).toBe('typescript')
    expect(highlightLang('foo.kotlin')).toBe('kotlin')
    expect(highlightLang('mystery')).toBe('plaintext')
  })

  it('maps config files, headers and well-known names', () => {
    expect(highlightLang('config.ini')).toBe('ini')
    expect(monacoLang('config.ini')).toBe('ini')
    expect(highlightLang('app.properties')).toBe('properties')
    expect(highlightLang('src/util.h')).toBe('c')
    expect(monacoLang('src/util.h')).toBe('c')
    expect(highlightLang('util.hpp')).toBe('cpp')
    expect(highlightLang('Makefile')).toBe('makefile')
    expect(highlightLang('Dockerfile.dev')).toBe('dockerfile')
    expect(monacoLang('Dockerfile')).toBe('dockerfile')
    expect(highlightLang('CMakeLists.txt')).toBe('cmake')
    expect(highlightLang('.env.local')).toBe('bash')
  })

  it('labels formats for toolbars', () => {
    expect(languageLabel('config.ini')).toBe('INI')
    expect(languageLabel('src/util.h')).toBe('C header')
    expect(languageLabel('main.c')).toBe('C')
    expect(languageLabel('Makefile')).toBe('Makefile')
    expect(languageLabel('CMakeLists.txt')).toBe('CMake')
    expect(languageLabel('notes.txt')).toBe('Plain text')
    expect(languageLabel('mystery')).toBe('Plain text')
  })
})

describe('mimeForPath', () => {
  it('maps the common preview extensions to their MIME type', () => {
    expect(mimeForPath('a/b/pic.png')).toBe('image/png')
    expect(mimeForPath('PHOTO.JPG')).toBe('image/jpeg')
    expect(mimeForPath('x.jpeg')).toBe('image/jpeg')
    expect(mimeForPath('anim.gif')).toBe('image/gif')
    expect(mimeForPath('m.webp')).toBe('image/webp')
    expect(mimeForPath('m.avif')).toBe('image/avif')
    expect(mimeForPath('logo.svg')).toBe('image/svg+xml')
    expect(mimeForPath('doc.pdf')).toBe('application/pdf')
    expect(mimeForPath('clip.mp4')).toBe('video/mp4')
    expect(mimeForPath('clip.webm')).toBe('video/webm')
    expect(mimeForPath('clip.mov')).toBe('video/quicktime')
    expect(mimeForPath('song.mp3')).toBe('audio/mpeg')
    expect(mimeForPath('song.ogg')).toBe('audio/ogg')
    expect(mimeForPath('song.wav')).toBe('audio/wav')
    expect(mimeForPath('song.m4a')).toBe('audio/mp4')
    expect(mimeForPath('sheet.xlsx')).toBe(
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    )
    expect(mimeForPath('letter.docx')).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    )
  })

  it('defaults unknown / extension-less files to a generic binary stream', () => {
    expect(mimeForPath('mystery.bin')).toBe('application/octet-stream')
    expect(mimeForPath('LICENSE')).toBe('application/octet-stream')
  })
})

describe('rendersFromBytes (encrypted-preview branch selection)', () => {
  it('is true for URL/byte viewers', () => {
    for (const p of ['pic.png', 'logo.svg', 'doc.pdf', 'clip.mp4', 'song.mp3', 'a.docx', 'a.xlsx', 'data.csv']) {
      expect(rendersFromBytes(p)).toBe(true)
    }
  })

  it('is true for binaries and for names the viewer has to sniff', () => {
    expect(rendersFromBytes('archive.zip')).toBe(true)
    expect(rendersFromBytes('mystery.bin')).toBe(true)
    expect(rendersFromBytes('mystery')).toBe(true)
    expect(rendersFromBytes('notes.foo')).toBe(true)
  })

  it('is false for text rendered from a decoded string (markdown / text)', () => {
    for (const p of ['readme.md', 'notes.markdown', 'main.ts', 'app.py', 'config.yml', 'config.ini', 'LICENSE']) {
      expect(rendersFromBytes(p)).toBe(false)
    }
  })
})

describe('findDefaultFile', () => {
  const f = (name: string, path = name) => ({ name, path, is_dir: false })
  const d = (name: string, children: ReturnType<typeof f>[], path = name) => ({
    name,
    path,
    is_dir: true,
    children,
  })

  it('prefers README at root over deeper files', () => {
    const tree = [
      f('other.md'),
      f('README.md'),
      d('sub', [f('index.md', 'sub/index.md')]),
    ]
    expect(findDefaultFile(tree)?.name).toBe('README.md')
  })

  it('descends to find readme-pattern names when root has none', () => {
    const tree = [d('docs', [f('home.md', 'docs/home.md')])]
    expect(findDefaultFile(tree)?.path).toBe('docs/home.md')
  })

  it('falls back to first markdown file when no readme-like name exists', () => {
    const tree = [f('notes.md'), f('image.png')]
    expect(findDefaultFile(tree)?.name).toBe('notes.md')
  })

  it('falls back to the first file of any type when the tree has no markdown', () => {
    // A purely-binary Space (e.g. a PDF/image share) should still land the
    // visitor on content rather than an empty "select a file" screen.
    expect(findDefaultFile([f('image.png'), f('data.csv')])?.name).toBe('image.png')
  })

  it('returns null only when the tree is completely empty', () => {
    expect(findDefaultFile([])).toBeNull()
  })
})
