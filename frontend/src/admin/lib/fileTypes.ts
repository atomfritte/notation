/**
 * File-type helpers.
 *
 * The file NAME decides how a file is opened whenever it can ({@link fileKind}):
 * that keeps the check synchronous and lets the host know up front whether to
 * load a text body. Names it can't place are `unknown` — the viewer then looks
 * at the bytes (see `textDecode.ts`) instead of guessing, so any text file opens
 * as text no matter what it is called.
 *
 * Dispatch precedence (highest first) in FileViewer:
 *   markdown → image → pdf → audio → video → word → spreadsheet → text →
 *   binary (download) → unknown (sniff the content)
 */

const MARKDOWN_EXTS = new Set(['md', 'markdown', 'mdx'])
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'avif', 'bmp', 'ico'])

const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv'])
const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'oga', 'm4a', 'aac', 'flac', 'opus'])
const WORD_EXTS = new Set(['docx']) // mammoth supports .docx only (no legacy .doc)
const SPREADSHEET_EXTS = new Set(['xlsx', 'xlsm', 'xlsb', 'xls', 'ods', 'csv', 'tsv'])
const PDF_EXTS = new Set(['pdf'])

// Extension → MIME type, used to tag a decrypted Blob so URL-based viewers
// (<img>/<iframe>/<video>/<audio>) and downloads get the right content type.
// The server sets these from the extension too; here we do it client-side
// because an encrypted space's bytes never round-trip through the server.
const MIME_BY_EXT: Record<string, string> = {
  // images
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon',
  svg: 'image/svg+xml',
  // documents
  pdf: 'application/pdf',
  // video
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  ogv: 'video/ogg',
  // audio
  mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
  m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', opus: 'audio/ogg',
  // office / tabular
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  csv: 'text/csv', tsv: 'text/tab-separated-values',
}

// Extensions we know to be text. Deliberately broad — but it does not have to
// be complete: anything missing is classified from its content instead.
// (Includes csv/tsv/svg so they stay *editable*; the table / image viewers are
// checked first in dispatch, so those remain the default view.)
const TEXT_EXTS = new Set([
  // Data / config
  'json', 'jsonc', 'json5', 'jsonl', 'ndjson', 'geojson', 'webmanifest',
  'yaml', 'yml', 'toml', 'xml', 'xsd', 'xsl', 'xslt', 'plist', 'rss', 'atom',
  'csv', 'tsv', 'env', 'ini', 'cfg', 'cnf', 'conf', 'config', 'properties', 'prefs',
  'desktop', 'service', 'timer', 'socket', 'mount', 'target', 'reg', 'inf',
  'lock', 'mod', 'sum', 'ics', 'vcf', 'ldif', 'http', 'rest',
  // Web
  'html', 'htm', 'xhtml', 'css', 'scss', 'sass', 'less', 'styl', 'svg',
  'vue', 'svelte', 'astro', 'hbs', 'mustache', 'ejs', 'pug', 'twig', 'liquid',
  // Code
  'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts',
  'py', 'pyi', 'go', 'rs', 'c', 'h', 'cpp', 'hpp', 'cc', 'hh', 'cxx', 'hxx', 'inl',
  'm', 'mm', 'java', 'kt', 'kts', 'scala', 'groovy', 'gradle', 'rb', 'erb', 'php',
  'cs', 'fs', 'fsx', 'vb', 'swift', 'dart', 'lua', 'pl', 'pm', 'r', 'jl',
  'hs', 'ml', 'mli', 'ex', 'exs', 'erl', 'hrl', 'clj', 'cljs', 'edn', 'lisp', 'el',
  'scm', 'rkt', 'nim', 'zig', 'd', 'pas', 'f', 'f90', 'f95', 'asm', 's',
  'v', 'sv', 'vhd', 'vhdl', 'tcl', 'sol', 'glsl', 'vert', 'frag', 'wgsl',
  'sh', 'bash', 'zsh', 'fish', 'ksh', 'ps1', 'psm1', 'bat', 'cmd', 'awk', 'sed', 'vim',
  'sql', 'graphql', 'gql', 'proto', 'thrift', 'tf', 'tfvars', 'hcl', 'nix',
  'cmake', 'mk', 'mak', 'make', 'dockerfile', 'diff', 'patch',
  // Prose / plain
  'txt', 'text', 'log', 'out', 'err', 'nfo', 'rst', 'adoc', 'asciidoc', 'org',
  'tex', 'sty', 'cls', 'bib', 'srt', 'vtt', 'sub', 'lrc', 'cue', 'm3u', 'm3u8',
  'pem', 'crt', 'cer', 'csr', 'pub', 'asc',
  'gitignore', 'gitattributes', 'gitmodules', 'gitconfig', 'editorconfig',
  'dockerignore', 'npmignore', 'npmrc', 'nvmrc', 'htaccess', 'mailmap',
])

// Well-known text files that carry no extension, by lower-cased name.
const TEXT_NAMES = new Set([
  'makefile', 'gnumakefile', 'dockerfile', 'containerfile', 'justfile', 'caddyfile',
  'jenkinsfile', 'vagrantfile', 'procfile', 'gemfile', 'rakefile', 'brewfile',
  'podfile', 'guardfile', 'berksfile', 'fastfile', 'appfile', 'pipfile',
  'snakefile', 'tiltfile', 'earthfile',
  'license', 'licence', 'copying', 'notice', 'patents', 'readme', 'changelog',
  'changes', 'history', 'news', 'authors', 'contributors', 'maintainers',
  'codeowners', 'todo', 'install', 'version', 'cname',
])

// Formats we know we cannot show: straight to the download view, no sniffing.
const BINARY_EXTS = new Set([
  // archives
  'zip', 'tar', 'gz', 'tgz', 'bz2', 'tbz2', 'xz', 'txz', 'zst', '7z', 'rar', 'jar', 'war', 'cab',
  // executables / object code / images of disks
  'exe', 'dll', 'so', 'dylib', 'bin', 'o', 'a', 'lib', 'obj', 'class', 'pyc', 'pyo', 'wasm',
  'msi', 'deb', 'rpm', 'apk', 'ipa', 'dmg', 'iso', 'img', 'appimage',
  // fonts
  'ttf', 'otf', 'woff', 'woff2', 'eot',
  // documents without an in-browser viewer
  'doc', 'dot', 'ppt', 'pptx', 'pps', 'odt', 'odp', 'rtf', 'epub', 'mobi', 'pages', 'numbers',
  // images / media the browser can't decode
  'tif', 'tiff', 'heic', 'heif', 'psd', 'ai', 'eps', 'xcf', 'raw', 'cr2', 'nef', 'dng',
  'mkv', 'avi', 'wmv', 'flv', 'mid', 'midi', 'wma', 'aiff', 'aif',
  // databases / model + data dumps
  'sqlite', 'sqlite3', 'db', 'mdb', 'parquet', 'npy', 'npz', 'pkl', 'pt', 'onnx',
  'safetensors', 'gguf',
])

/** Last path segment. */
export function baseName(path: string): string {
  const i = path.lastIndexOf('/')
  return i < 0 ? path : path.slice(i + 1)
}

/**
 * Lower-cased extension of the file NAME (a dot in a directory name is not an
 * extension). A dotfile such as `.gitignore` yields `gitignore`.
 */
function ext(path: string): string {
  const name = baseName(path)
  const i = name.lastIndexOf('.')
  if (i < 0) return ''
  return name.slice(i + 1).toLowerCase()
}

/** True when the extension names a format with its own viewer, or a binary. */
function hasByteFormatExt(path: string): boolean {
  const e = ext(path)
  return IMAGE_EXTS.has(e) || PDF_EXTS.has(e) || AUDIO_EXTS.has(e) || VIDEO_EXTS.has(e) ||
    WORD_EXTS.has(e) || SPREADSHEET_EXTS.has(e) || BINARY_EXTS.has(e)
}

/** True when the name alone tells us this is a text file. */
function isTextName(path: string): boolean {
  if (TEXT_EXTS.has(ext(path))) return true
  const name = baseName(path).toLowerCase()
  if (TEXT_NAMES.has(name)) return true
  // `Dockerfile.dev`, `Makefile.am`, `LICENSE.de`-style suffixes — unless the
  // suffix is a format of its own (`readme.png`, `changelog.pdf`).
  const stem = name.split('.')[0]
  if (stem && TEXT_NAMES.has(stem) && !hasByteFormatExt(path)) return true
  // Dotfiles: `.env`, `.env.local`, `.bashrc`, `.eslintignore`, …
  if (name.startsWith('.')) {
    return name.startsWith('.env') || /(rc|ignore|profile)$/.test(name)
  }
  return false
}

export type FileKind =
  | 'markdown' | 'image' | 'pdf' | 'audio' | 'video' | 'word' | 'spreadsheet'
  /** Text by its name: loaded as a string by the host, shown in the text view. */
  | 'text'
  /** A format we know we can't preview: offered as a download. */
  | 'binary'
  /** The name doesn't say — the viewer decides from the content. */
  | 'unknown'

/** How FileViewer opens `path`. The single source of truth for dispatch. */
export function fileKind(path: string): FileKind {
  const e = ext(path)
  if (MARKDOWN_EXTS.has(e)) return 'markdown'
  if (IMAGE_EXTS.has(e)) return 'image'
  if (PDF_EXTS.has(e)) return 'pdf'
  if (AUDIO_EXTS.has(e)) return 'audio'
  if (VIDEO_EXTS.has(e)) return 'video'
  if (WORD_EXTS.has(e)) return 'word'
  if (SPREADSHEET_EXTS.has(e)) return 'spreadsheet'
  if (isTextName(path)) return 'text'
  if (BINARY_EXTS.has(e)) return 'binary'
  return 'unknown'
}

export function isMarkdownFile(path: string): boolean { return MARKDOWN_EXTS.has(ext(path)) }

/**
 * Hunt for the file that should open by default when the user lands on a
 * Space with no explicit `?file=` param. Tries a layered match:
 *
 *   1. Readme-style names at root, in priority order
 *   2. Same names anywhere in the subtree (depth ≤ 3)
 *   3. Any markdown file we can find
 *   4. Any file at all (so binary-only Spaces still land on content)
 *
 * Returns null only if the Space is completely empty.
 */
type EntryLike = { name: string; path: string; is_dir: boolean; children?: EntryLike[] }
const README_PATTERNS = [
  /^readme(\.(md|markdown|txt))?$/i,
  /^index\.(md|markdown)$/i,
  /^_index\.(md|markdown)$/i,
  /^home\.(md|markdown)$/i,
  /^start(\.(md|markdown))?$/i,
]
export function findDefaultFile(tree: EntryLike[]): EntryLike | null {
  for (const pattern of README_PATTERNS) {
    const hit = tree.find(e => !e.is_dir && pattern.test(e.name))
    if (hit) return hit
  }
  function scan(entries: EntryLike[], depth: number): EntryLike | null {
    if (depth > 3) return null
    for (const pattern of README_PATTERNS) {
      for (const e of entries) {
        if (!e.is_dir && pattern.test(e.name)) return e
      }
    }
    for (const e of entries) {
      if (e.is_dir && e.children) {
        const hit = scan(e.children, depth + 1)
        if (hit) return hit
      }
    }
    return null
  }
  const nested = scan(tree, 1)
  if (nested) return nested
  function firstMatch(entries: EntryLike[], pred: (e: EntryLike) => boolean): EntryLike | null {
    for (const e of entries) {
      if (!e.is_dir && pred(e)) return e
    }
    for (const e of entries) {
      if (e.is_dir && e.children) {
        const m = firstMatch(e.children, pred)
        if (m) return m
      }
    }
    return null
  }
  // Prefer the first markdown page; if the Space has none (e.g. a share that's
  // purely PDFs/images), fall back to the first file of any type so the visitor
  // lands on content instead of an empty "select a file" screen.
  return firstMatch(tree, e => isMarkdownFile(e.name)) ?? firstMatch(tree, () => true)
}

export function isImageFile(path: string): boolean    { return IMAGE_EXTS.has(ext(path)) }
export function isPDFFile(path: string): boolean      { return PDF_EXTS.has(ext(path)) }
export function isVideoFile(path: string): boolean    { return VIDEO_EXTS.has(ext(path)) }
export function isAudioFile(path: string): boolean    { return AUDIO_EXTS.has(ext(path)) }
export function isWordFile(path: string): boolean     { return WORD_EXTS.has(ext(path)) }
export function isSpreadsheetFile(path: string): boolean { return SPREADSHEET_EXTS.has(ext(path)) }

/**
 * True when the NAME identifies a text file — markdown, code, config, or a
 * format with a richer default view that is still editable as text (csv, svg).
 * Hosts load these as a string and offer the editor.
 */
export function isTextFile(path: string): boolean {
  return MARKDOWN_EXTS.has(ext(path)) || isTextName(path)
}

/**
 * {@link isTextFile}, plus extension-less names we can't place. For bulk
 * listings (search index, the assistant's file list) where reading each file to
 * check is not an option and an unnamed file is far more often notes than a
 * binary.
 */
export function isProbablyTextFile(path: string): boolean {
  return isTextFile(path) || (fileKind(path) === 'unknown' && ext(path) === '')
}

/** MIME type for a path's extension, defaulting to a generic binary stream. */
export function mimeForPath(path: string): string {
  return MIME_BY_EXT[ext(path)] ?? 'application/octet-stream'
}

/**
 * True when {@link FileViewer} renders this path from RAW BYTES — a
 * URL-fed <img>/<iframe>/<video>/<audio>/download, an ArrayBuffer parsed by the
 * Word/Spreadsheet viewers, or an unrecognised name whose content it sniffs —
 * rather than from a text string the host already decoded (markdown / text).
 * Mirrors FileViewer's dispatch precedence: the byte viewers come before text,
 * so csv (spreadsheet + text) and svg (image + text) count as byte-rendered.
 *
 * For an encrypted, unlocked space these are exactly the files whose bytes must
 * be sourced from the client EncryptedFS instead of the server file URL (which
 * 409s for ciphertext).
 */
export function rendersFromBytes(path: string): boolean {
  const kind = fileKind(path)
  return kind !== 'markdown' && kind !== 'text'
}

// Extension → [highlight.js id, Monaco id]. Either side falls back to plain
// text when the library doesn't ship that grammar, so a miss is harmless.
const LANG_BY_EXT: Record<string, readonly [hljs: string, monaco?: string]> = {
  md: ['markdown', 'markdown'], markdown: ['markdown', 'markdown'], mdx: ['markdown', 'markdown'],
  js: ['javascript', 'javascript'], mjs: ['javascript', 'javascript'], cjs: ['javascript', 'javascript'],
  jsx: ['javascript', 'javascript'],
  ts: ['typescript', 'typescript'], tsx: ['typescript', 'typescript'],
  mts: ['typescript', 'typescript'], cts: ['typescript', 'typescript'],
  json: ['json', 'json'], jsonc: ['json', 'json'], json5: ['json', 'json'], jsonl: ['json', 'json'],
  ndjson: ['json', 'json'], geojson: ['json', 'json'], webmanifest: ['json', 'json'],
  yaml: ['yaml', 'yaml'], yml: ['yaml', 'yaml'],
  toml: ['ini', 'ini'], ini: ['ini', 'ini'], cfg: ['ini', 'ini'], cnf: ['ini', 'ini'],
  conf: ['ini', 'ini'], config: ['ini', 'ini'], prefs: ['ini', 'ini'], inf: ['ini', 'ini'],
  reg: ['ini', 'ini'], desktop: ['ini', 'ini'], service: ['ini', 'ini'], timer: ['ini', 'ini'],
  socket: ['ini', 'ini'], mount: ['ini', 'ini'], target: ['ini', 'ini'],
  editorconfig: ['ini', 'ini'], gitconfig: ['ini', 'ini'], gitmodules: ['ini', 'ini'], npmrc: ['ini', 'ini'],
  properties: ['properties', 'ini'],
  env: ['bash', 'shell'],
  xml: ['xml', 'xml'], xsd: ['xml', 'xml'], xsl: ['xml', 'xml'], xslt: ['xml', 'xml'],
  plist: ['xml', 'xml'], rss: ['xml', 'xml'], atom: ['xml', 'xml'], svg: ['xml', 'xml'],
  html: ['xml', 'html'], htm: ['xml', 'html'], xhtml: ['xml', 'html'],
  vue: ['xml', 'html'], svelte: ['xml', 'html'], astro: ['xml', 'html'],
  hbs: ['handlebars', 'handlebars'], mustache: ['handlebars', 'handlebars'],
  twig: ['twig', 'twig'], liquid: ['xml', 'liquid'], pug: ['plaintext', 'pug'], ejs: ['xml', 'html'],
  css: ['css', 'css'], scss: ['scss', 'scss'], sass: ['scss', 'scss'], less: ['less', 'less'],
  styl: ['stylus'],
  py: ['python', 'python'], pyi: ['python', 'python'],
  go: ['go', 'go'], mod: ['go', 'go'], rs: ['rust', 'rust'],
  c: ['c', 'c'], h: ['c', 'c'],
  cpp: ['cpp', 'cpp'], hpp: ['cpp', 'cpp'], cc: ['cpp', 'cpp'], hh: ['cpp', 'cpp'],
  cxx: ['cpp', 'cpp'], hxx: ['cpp', 'cpp'], inl: ['cpp', 'cpp'],
  m: ['objectivec', 'objective-c'], mm: ['objectivec', 'objective-c'],
  java: ['java', 'java'], kt: ['kotlin', 'kotlin'], kts: ['kotlin', 'kotlin'],
  scala: ['scala', 'scala'], groovy: ['groovy'], gradle: ['gradle'],
  rb: ['ruby', 'ruby'], erb: ['erb', 'html'], php: ['php', 'php'],
  cs: ['csharp', 'csharp'], fs: ['fsharp', 'fsharp'], fsx: ['fsharp', 'fsharp'], vb: ['vbnet', 'vb'],
  swift: ['swift', 'swift'], dart: ['dart', 'dart'], lua: ['lua', 'lua'],
  pl: ['perl', 'perl'], pm: ['perl', 'perl'], r: ['r', 'r'], jl: ['julia', 'julia'],
  hs: ['haskell'], ml: ['ocaml'], mli: ['ocaml'],
  ex: ['elixir', 'elixir'], exs: ['elixir', 'elixir'], erl: ['erlang'], hrl: ['erlang'],
  clj: ['clojure', 'clojure'], cljs: ['clojure', 'clojure'], edn: ['clojure', 'clojure'],
  lisp: ['lisp'], el: ['lisp'], scm: ['scheme', 'scheme'], rkt: ['scheme', 'scheme'],
  nim: ['nim'], d: ['d'], pas: ['delphi', 'pascal'],
  f: ['fortran'], f90: ['fortran'], f95: ['fortran'], asm: ['x86asm'], s: ['armasm'],
  v: ['verilog', 'systemverilog'], sv: ['verilog', 'systemverilog'],
  vhd: ['vhdl'], vhdl: ['vhdl'], tcl: ['tcl', 'tcl'], sol: ['plaintext', 'solidity'],
  glsl: ['glsl'], vert: ['glsl'], frag: ['glsl'], wgsl: ['plaintext', 'wgsl'],
  sh: ['bash', 'shell'], bash: ['bash', 'shell'], zsh: ['bash', 'shell'],
  fish: ['bash', 'shell'], ksh: ['bash', 'shell'],
  ps1: ['powershell', 'powershell'], psm1: ['powershell', 'powershell'],
  bat: ['dos', 'bat'], cmd: ['dos', 'bat'], awk: ['awk'], vim: ['vim'],
  sql: ['sql', 'sql'], graphql: ['graphql', 'graphql'], gql: ['graphql', 'graphql'],
  proto: ['protobuf', 'proto'], thrift: ['thrift'],
  tf: ['plaintext', 'hcl'], tfvars: ['plaintext', 'hcl'], hcl: ['plaintext', 'hcl'], nix: ['nix'],
  cmake: ['cmake'], mk: ['makefile'], mak: ['makefile'], make: ['makefile'],
  dockerfile: ['dockerfile', 'dockerfile'],
  diff: ['diff'], patch: ['diff'],
  rst: ['plaintext', 'restructuredtext'], adoc: ['asciidoc'], asciidoc: ['asciidoc'],
  tex: ['latex'], sty: ['latex'], cls: ['latex'], bib: ['plaintext'],
  ldif: ['ldif'], http: ['http'], rest: ['http'],
}

// Extension-less names → the extension whose grammar fits them.
const LANG_EXT_BY_NAME: Record<string, string> = {
  makefile: 'mk', gnumakefile: 'mk', justfile: 'mk',
  dockerfile: 'dockerfile', containerfile: 'dockerfile',
  'cmakelists.txt': 'cmake',
  gemfile: 'rb', rakefile: 'rb', vagrantfile: 'rb', brewfile: 'rb', podfile: 'rb',
  guardfile: 'rb', berksfile: 'rb', fastfile: 'rb', appfile: 'rb',
  jenkinsfile: 'groovy', pipfile: 'toml', snakefile: 'py', tiltfile: 'py',
}

function langFor(path: string): readonly [string, string?] | undefined {
  const name = baseName(path).toLowerCase()
  const byName = LANG_EXT_BY_NAME[name] ?? LANG_EXT_BY_NAME[name.split('.')[0]]
  if (byName) return LANG_BY_EXT[byName]
  if (name.startsWith('.env')) return LANG_BY_EXT.env
  return LANG_BY_EXT[ext(path)]
}

/** Returns the Monaco editor language id best matching the path. */
export function monacoLang(path: string): string {
  return langFor(path)?.[1] ?? 'plaintext'
}

/**
 * Returns the highlight.js language id best matching the path. An unmapped
 * extension is passed through as-is — highlight.js knows many by alias — and
 * callers fall back to plain text when it doesn't.
 */
export function highlightLang(path: string): string {
  return langFor(path)?.[0] ?? (ext(path) || 'plaintext')
}

// Display names. Extension first (a `.h` is a "C header", not just "C"), then
// the grammar it maps to.
const LABEL_BY_EXT: Record<string, string> = {
  h: 'C header', hpp: 'C++ header', hh: 'C++ header', hxx: 'C++ header',
  toml: 'TOML', ini: 'INI', cfg: 'Config', cnf: 'Config', conf: 'Config', config: 'Config',
  properties: 'Properties', env: 'Environment', reg: 'Registry', lock: 'Lockfile',
  desktop: 'Desktop entry', service: 'systemd unit', timer: 'systemd unit',
  txt: 'Plain text', text: 'Plain text', log: 'Log', out: 'Log', err: 'Log',
  html: 'HTML', htm: 'HTML', svg: 'SVG', vue: 'Vue', svelte: 'Svelte', astro: 'Astro',
  csv: 'CSV', tsv: 'TSV', jsonl: 'JSON Lines', ndjson: 'JSON Lines',
  rst: 'reStructuredText', bib: 'BibTeX', srt: 'Subtitles', vtt: 'Subtitles',
  pem: 'PEM', crt: 'Certificate', cer: 'Certificate', csr: 'Certificate request',
  pub: 'Public key', asc: 'PGP armor', tf: 'Terraform', tfvars: 'Terraform', hcl: 'HCL',
  sol: 'Solidity', wgsl: 'WGSL', zig: 'Zig', pug: 'Pug', ics: 'iCalendar', vcf: 'vCard',
}
const LABEL_BY_LANG: Record<string, string> = {
  markdown: 'Markdown', javascript: 'JavaScript', typescript: 'TypeScript', json: 'JSON',
  yaml: 'YAML', xml: 'XML', css: 'CSS', scss: 'SCSS', less: 'Less', stylus: 'Stylus',
  python: 'Python', go: 'Go', rust: 'Rust', c: 'C', cpp: 'C++', csharp: 'C#',
  fsharp: 'F#', vbnet: 'Visual Basic', objectivec: 'Objective-C', java: 'Java',
  kotlin: 'Kotlin', scala: 'Scala', groovy: 'Groovy', gradle: 'Gradle', swift: 'Swift',
  dart: 'Dart', ruby: 'Ruby', erb: 'ERB', php: 'PHP', lua: 'Lua', perl: 'Perl', r: 'R',
  julia: 'Julia', haskell: 'Haskell', ocaml: 'OCaml', elixir: 'Elixir', erlang: 'Erlang',
  clojure: 'Clojure', lisp: 'Lisp', scheme: 'Scheme', nim: 'Nim', d: 'D', delphi: 'Pascal',
  fortran: 'Fortran', x86asm: 'Assembly', armasm: 'Assembly', verilog: 'Verilog',
  vhdl: 'VHDL', tcl: 'Tcl', glsl: 'GLSL', bash: 'Shell', powershell: 'PowerShell',
  dos: 'Batch', awk: 'AWK', vim: 'Vim script', sql: 'SQL', graphql: 'GraphQL',
  protobuf: 'Protocol Buffers', thrift: 'Thrift', nix: 'Nix', cmake: 'CMake',
  makefile: 'Makefile', dockerfile: 'Dockerfile', diff: 'Diff', ini: 'INI',
  asciidoc: 'AsciiDoc', latex: 'LaTeX', ldif: 'LDIF', http: 'HTTP',
  handlebars: 'Handlebars', twig: 'Twig',
}

/** Short human name for the file's format, for toolbars. */
export function languageLabel(path: string): string {
  const name = baseName(path).toLowerCase()
  const namedGrammar = LANG_EXT_BY_NAME[name] ?? LANG_EXT_BY_NAME[name.split('.')[0]]
  if (!namedGrammar) {
    const byExt = LABEL_BY_EXT[ext(path)]
    if (byExt) return byExt
  }
  return LABEL_BY_LANG[highlightLang(path)] ?? 'Plain text'
}
