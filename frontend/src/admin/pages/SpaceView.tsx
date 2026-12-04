import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { FolderPlus, FolderMinus, Bookmark, Plus, MessageSquare, Edit3, Eye, FileText, FilePlus, PanelLeft, Moon, Sun, Edit2, Trash, BookmarkMinus, List, Search, Upload, History, Printer, ChevronLeft, Copy, ExternalLink, Files, Palette, HelpCircle, Download, Archive, Headphones, Lock, Unlock, X as XIcon, BookOpen, FolderSync, Sparkles, MoreHorizontal, LayoutGrid } from 'lucide-react'
import * as api from '../lib/api'
import * as keyStore from '../lib/keyStore'
import { openEncryptedFS, fsToEntries } from '../lib/encSpace'
import { fileComments, allComments as encAllComments, migrateLegacyComments, reattachComments } from '../lib/encComments'
import { findCommentTargets, type Candidate, type OrphanGroup } from '../lib/commentTargets'
import { fetchState } from '../lib/auth'
import { fileParams, fileSearchString, resolveFileParam } from '../lib/fileParam'
import { downloadDecryptedSpaceZip } from '../lib/spaceZip'
import { collectPages, collectFormFolders } from '../lib/pageOrder'
import { createEncryptedSearchIndex, type EncryptedSearchIndex } from '../lib/encSearch'
import type { EncryptedFS } from '../../shared/vfs/encfs'
import { utf8Decode, utf8Encode } from '../../shared/crypto/bytes'
import { UnlockScreen } from '../components/UnlockScreen'
import { getCachedFile, setCachedFile, prefetchFile, clearCachedFile } from '../lib/contentCache'
import { isTextFile, isMarkdownFile, findDefaultFile, mimeForPath, rendersFromBytes } from '../lib/fileTypes'
import { downloadDecryptedFile } from '../lib/decryptedFile'
import { useNewPages, type NodeIdCodec } from '../lib/newPages'
import { FileTree } from '../components/FileTree'
import { MarkdownView, stripMdExt } from '../components/MarkdownView'
import { FormView } from '../components/FormView'
import { ReadAloudBar } from '../components/ReadAloudBar'
import { PrepareAudioPanel } from '../components/PrepareAudioPanel'
import { HeaderActionBtn, useHeaderWidth, headerIsCompact } from '../components/HeaderActions'
import { ActionMenu, type MenuAction, type MenuSection } from '../components/ui/ActionMenu'
// Monaco is heavy (~3MB). Load it only when the user actually starts editing.
const Editor = lazy(() => import('../components/Editor'))
// The Claude assistant (and the SDK it pulls in) loads only when first opened.
const ChatPanel = lazy(() => import('../components/chat/ChatPanel'))
import { SharePanel } from '../components/SharePanel'
import { MCPPanel } from '../components/MCPPanel'
import { CommentThread } from '../components/CommentThread'
import { ContextMenu, type MenuItem } from '../components/ui/ContextMenu'
import { CommandPalette } from '../components/CommandPalette'
import { SearchPanel } from '../components/SearchPanel'
import { Outline } from '../components/Outline'
import { HistoryPanel } from '../components/HistoryPanel'
import { AuditPanel } from '../components/AuditPanel'
import { FileViewer } from '../components/FileViewer'
import type { DetectedText } from '../components/viewers/SniffedFileView'
import { decodeFileText, encodingLabel, type LoadedEncoding } from '../lib/textDecode'
import { EncryptedFileView } from '../components/EncryptedFileView'
import { BacklinksPanel } from '../components/BacklinksPanel'
import { HistoryView } from '../components/HistoryView'
import { ThemePalette } from '../components/ThemePalette'
import { HelpPanel, isMac } from '../components/HelpPanel'
import { useCommentFilter, applyCommentFilter } from '../lib/commentView'
import { getHeaderStyle, HEADER_STYLE_EVENT, type HeaderStyle } from '../lib/theme'
import { SidebarTabs, MANAGE_TABS, type SidebarTabKey } from '../components/SidebarTabs'
import { AllCommentsPanel } from '../components/AllCommentsPanel'
import { ConvertDialog } from '../components/ConvertDialog'
import { FolderSyncPanel } from '../components/FolderSyncPanel'
import { folderSyncSupported } from '../lib/fsAccess'
import { encryptedSyncSpace, plaintextSyncSpace, httpPlaintextTransport, type SyncSpace } from '../lib/syncSpace'
import { aiPlaintextTransport } from '../lib/ai/aiTransport'
import { aiAvailable } from '../lib/ai/settings'

// Returns true when the keydown target is an element where the user is
// composing text — keeps single-key shortcuts like "?" from intercepting
// real keystrokes inside the editor / a comment textarea / a search box.
function isTypingTarget(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false
  const tag = t.tagName
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (t.isContentEditable) return true
  // Monaco renders its caret inside .monaco-editor; treat any descendant as
  // a typing context so editor shortcuts win the conflict.
  if (t.closest('.monaco-editor')) return true
  return false
}

// Cache key for a file's text body. NUL-separated so it can't collide with a
// path that happens to contain the separator, and `a`-prefixed so the admin
// SPA never reads the share SPA's entries in the same browser.
const contentKey = (spaceID: string, path: string) => `a\u0000${spaceID}\u0000${path}`

export function SpaceView() {
  const { spaceID = '' } = useParams<{ spaceID: string }>()
  const [searchParams, setSearchParams] = useSearchParams()
  const navigate = useNavigate()

  // ---------- Zero-knowledge encryption ----------
  // spaceMeta tells us whether this space is encrypted. When it is and the key
  // is in the session keyStore, all file ops route through an EncryptedFS
  // instead of the plaintext api.ts. Plaintext spaces never touch any of this.
  const [spaceMeta, setSpaceMeta] = useState<api.Meta | null>(null)
  const encrypted = !!spaceMeta?.encrypted
  const ksVersion = keyStore.useKeyStoreVersion()
  const unlocked = !encrypted || keyStore.isUnlocked(spaceID)
  const fsRef = useRef<EncryptedFS | null>(null)
  // Client-side full-text search index over the decrypted corpus (encrypted
  // spaces only — plaintext spaces use the server /search endpoint). Rebuilt
  // alongside the FS; its text cache is dropped on any mutation (see below).
  const searchIndexRef = useRef<EncryptedSearchIndex | null>(null)
  const [fsReady, setFsReady] = useState(false)
  // Refs the stable useCallback CRUD helpers read at call time so they branch to
  // the FS without being recreated (and without churning their identities).
  const encryptedRef = useRef(false)
  useEffect(() => { encryptedRef.current = encrypted }, [encrypted])

  const [tree, setTree] = useState<api.Entry[]>([])

  // ---------- Open-file URL param ----------
  // Plaintext spaces carry the file PATH in the query (?file=notes/x.md). For a
  // zero-knowledge space that path is a secret the server must not see, yet a
  // full document load (open-in-new-tab, reload, bookmark) puts the query into
  // the server's / a proxy's access logs. So encrypted spaces route by the
  // OPAQUE nodeId instead (?n=<hex>): the server already knows every nodeId from
  // the op-log, so it leaks no name. We resolve it to a path once the FS has
  // materialized (re-resolving when the tree changes, e.g. after a rename/move).
  const file = useMemo(
    () => resolveFileParam(encrypted, searchParams, (n) => fsRef.current?.pathOf(n)),
    // fsReady + tree are the re-resolution triggers; fsRef itself is a ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [searchParams, encrypted, fsReady, tree],
  )

  // Central setter for the open-file URL param, branching plaintext (?file=path)
  // vs encrypted (?n=nodeId) so no call site has to know the difference.
  const setFileParam = useCallback(
    (path: string, opts?: { replace?: boolean }) => {
      setSearchParams(fileParams(encryptedRef.current, path, (p) => fsRef.current?.idAt(p)), opts)
    },
    [setSearchParams],
  )

  const [content, setContent] = useState<string>('')
  const [etag, setEtag] = useState<string | null>(null)
  // Encoding the open file's text was decoded from. Anything but UTF-8 is
  // read-only: the editor saves UTF-8, which would silently re-encode the file.
  const [fileEncoding, setFileEncoding] = useState<LoadedEncoding>('utf-8')
  // A file whose name doesn't say "text" but whose content is — reported by the
  // viewer once it has looked. Kept with its own text + etag (not in `content`)
  // because the load effect below clears `content` for such files.
  const [detected, setDetected] = useState<DetectedText | null>(null)
  const [editing, setEditing] = useState(false)
  // Mirrors Editor's internal dirty flag (it's an uncontrolled Monaco buffer,
  // see editor-must-stay-uncontrolled note there) so navigation that would
  // otherwise silently blow away unsaved text — leaving edit mode, switching
  // files, closing the tab — can confirm first instead.
  const [editorDirty, setEditorDirty] = useState(false)
  const [err, setErr] = useState<string | null>(null)

  // Ask before discarding unsaved editor text. Returns true when it's safe to
  // proceed (nothing unsaved, or the user confirmed discarding it).
  const confirmDiscardEdits = useCallback(() => {
    if (!editing || !editorDirty) return true
    return window.confirm('Discard unsaved changes?')
  }, [editing, editorDirty])

  // Warn on tab close/refresh while there's unsaved editor text — mirrors the
  // in-app guards below (leaving edit mode, switching files).
  useEffect(() => {
    if (!editing || !editorDirty) return
    const handler = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = '' }
    window.addEventListener('beforeunload', handler)
    return () => window.removeEventListener('beforeunload', handler)
  }, [editing, editorDirty])

  // "New since last visit" badges in the tree — pages that appeared while
  // this client wasn't looking (MCP agents, share guests, form entries).
  // Encrypted spaces persist the seen-registry by opaque nodeId (never a
  // cleartext path in localStorage); the codec resolves via the FS, so the
  // storage key is withheld until the FS is ready.
  const encPathCodec = useMemo<NodeIdCodec | undefined>(
    () => (encrypted
      ? { encode: (p) => fsRef.current?.idAt(p), decode: (id) => fsRef.current?.pathOf(id) }
      : undefined),
    // fsReady re-creates the codec once the FS can resolve nodeIds.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [encrypted, fsReady],
  )
  const { newPaths, markAllSeen } = useNewPages(
    spaceID && (!encrypted || fsReady) ? `notation_new_pages_${spaceID}` : null,
    tree, file, encPathCodec,
  )
  
  // Mobile detection drives the sidebar UX: on mobile the aside slides in
  // as a drawer (off-screen by default) instead of taking up document
  // width. matchMedia + listener keeps state in sync with viewport resize.
  const [isMobile, setIsMobile] = useState<boolean>(() => {
    if (typeof window === 'undefined') return false
    return window.matchMedia('(max-width: 767px)').matches
  })
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)')
    const handler = (e: MediaQueryListEvent) => setIsMobile(e.matches)
    mq.addEventListener('change', handler)
    return () => mq.removeEventListener('change', handler)
  }, [])

  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => {
    // Default closed on phones — give the user the content first. On desktop
    // the sidebar is the workspace navigator, default-open is the right call.
    if (typeof window === 'undefined') return true
    return !window.matchMedia('(max-width: 767px)').matches
  })
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const v = parseInt(localStorage.getItem('notation_sidebar_width') || '', 10)
    return Number.isFinite(v) && v >= 180 && v <= 600 ? v : 256
  })
  const [resizing, setResizing] = useState(false)
  useEffect(() => {
    localStorage.setItem('notation_sidebar_width', String(sidebarWidth))
  }, [sidebarWidth])
  const mainScrollRef = useRef<HTMLDivElement>(null)
  const sidebarScrollRef = useRef<HTMLDivElement>(null)
  const location = useLocation()
  const [sidebarTab, setSidebarTab] = useState<SidebarTabKey>('files')
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [searchOpen, setSearchOpen] = useState(false)
  const [showOutline, setShowOutline] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [uploadStatus, setUploadStatus] = useState<string | null>(null)
  const [historyMode, setHistoryMode] = useState(false)
  const [themeOpen, setThemeOpen] = useState(false)
  const [helpOpen, setHelpOpen] = useState(false)
  // Mirror the header-style preference into local state so the header
  // re-renders when ThemePalette toggles it. The dispatched custom event
  // carries the new value as detail.
  const [headerStyle, setHeaderStyle] = useState<HeaderStyle>(() => getHeaderStyle())
  useEffect(() => {
    const onChange = (e: Event) => setHeaderStyle((e as CustomEvent).detail as HeaderStyle)
    window.addEventListener(HEADER_STYLE_EVENT, onChange)
    return () => window.removeEventListener(HEADER_STYLE_EVENT, onChange)
  }, [])
  
  const [comments, setComments] = useState<api.CommentItem[]>([])
  const [allComments, setAllComments] = useState<api.AllCommentItem[]>([])
  // Emoji reactions ride the comment list but are pure inline markers — exclude
  // them from the thread panel + badges (they still render as marks in the body).
  // Reactions are annotations too, so they can be listed alongside comments —
  // behind a switcher, since by default written comments shouldn't be buried.
  const [commentFilter, setCommentFilterPref] = useCommentFilter()
  const visibleComments = useMemo(() => applyCommentFilter(comments, commentFilter), [comments, commentFilter])
  const visibleAllComments = useMemo(() => applyCommentFilter(allComments, commentFilter), [allComments, commentFilter])
  // Bumping this triggers re-fetch in AllCommentsPanel (after add/delete).
  const [allCommentsRefresh, setAllCommentsRefresh] = useState(0)
  const [showComments, setShowComments] = useState(false)
  const [pendingComment, setPendingComment] = useState<string>('')
  const [pendingAnchor, setPendingAnchor] = useState<api.CommentAnchor | null>(null)
  // Two levels of "current comment": hovering a row / a passage merely
  // highlights its counterpart, while CLICKING one selects it — only a
  // selection scrolls the document to the anchor and stays put afterwards.
  const [hoveredCommentId, setHoveredCommentId] = useState<string | null>(null)
  const [selectedCommentId, setSelectedCommentId] = useState<string | null>(null)
  const activeCommentId = selectedCommentId ?? hoveredCommentId
  const [bookmarks, setBookmarks] = useState<string[]>([])
  // Author for comments written into an encrypted space's op-log. The server
  // can't see the plaintext (so it can't stamp the author itself); mirror its
  // "admin:<name>" format from the signed-in user. Resolved once on mount.
  const [commentAuthor, setCommentAuthor] = useState('admin')
  useEffect(() => {
    let cancelled = false
    fetchState()
      .then(s => { if (!cancelled && s.user) setCommentAuthor(`admin:${s.user}`) })
      .catch(() => { /* fall back to the generic "admin" */ })
    return () => { cancelled = true }
  }, [])
  
  const [ctxMenu, setCtxMenu] = useState<{ x: number, y: number, items: MenuItem[] } | null>(null)
  // Non-null while the encrypt/decrypt conversion dialog is open.
  const [convertDir, setConvertDir] = useState<api.ConvertDirection | null>(null)
  // Local-folder-sync panel (any space): mirror the space into a real folder for
  // a local agent, then apply the reviewed changes back. The SyncSpace port
  // below is what makes it mode-agnostic — an unlocked EncryptedFS for a
  // zero-knowledge space, the plaintext file API otherwise.
  const [folderSyncOpen, setFolderSyncOpen] = useState(false)
  // Bumped after a push so the open file re-reads instead of showing pre-push text.
  const [contentNonce, setContentNonce] = useState(0)
  const syncSpace = useMemo<SyncSpace | null>(
    () => {
      // `encrypted` is false until spaceMeta arrives, so withhold the port
      // entirely until we KNOW which kind of space this is — never hand the
      // plaintext transport to what may turn out to be a zero-knowledge space.
      if (!spaceID || !spaceMeta) return null
      if (!encrypted) return plaintextSyncSpace(httpPlaintextTransport(spaceID))
      return fsReady && fsRef.current ? encryptedSyncSpace(fsRef.current) : null
    },
    // fsReady flips once the encrypted FS has replayed its op-log; fsRef is a ref.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [spaceID, spaceMeta, encrypted, fsReady],
  )

  // ---------- Claude assistant ----------
  // The assistant works on the Space through the same SyncSpace port as the
  // folder sync, so it is mode-agnostic too. Its plaintext transport tags each
  // write so the git history credits the change to "ai:" rather than the admin.
  const [aiEnabled, setAiEnabled] = useState(false)
  useEffect(() => { let c = false; aiAvailable().then(v => { if (!c) setAiEnabled(v) }); return () => { c = true } }, [])
  // Remembered across reloads on desktop (on a phone it is a full-screen sheet,
  // so it always starts closed).
  const [showChat, setShowChat] = useState(() => {
    try { return localStorage.getItem('notation_ai_open') === '1' && window.innerWidth >= 768 } catch { return false }
  })
  useEffect(() => {
    try { if (showChat) localStorage.setItem('notation_ai_open', '1'); else localStorage.removeItem('notation_ai_open') } catch { /* private mode */ }
    // Three side panels don't fit a laptop screen: opening the assistant takes
    // the comments' and outline's place there (either can be reopened).
    if (showChat && window.innerWidth < 1440) { setShowComments(false); setShowOutline(false) }
  }, [showChat])
  const aiEnabledRef = useRef(false)
  useEffect(() => { aiEnabledRef.current = aiEnabled }, [aiEnabled])
  const aiSpace = useMemo<SyncSpace | null>(
    () => {
      if (!spaceID || !spaceMeta) return null
      if (!encrypted) return plaintextSyncSpace(aiPlaintextTransport(spaceID))
      return fsReady && fsRef.current ? encryptedSyncSpace(fsRef.current) : null
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [spaceID, spaceMeta, encrypted, fsReady],
  )

  // Form folders: when the selected path is a folder with a _form.md template,
  // we render the FormView instead of treating it as a file.
  const formEntry = useMemo(() => findTreeEntry(tree, file), [tree, file])
  const isForm = !!formEntry?.form
  const [formData, setFormData] = useState<api.FormData | null>(null)
  const [readAloud, setReadAloud] = useState(false)
  const [prepareAudioOpen, setPrepareAudioOpen] = useState(false)
  // Server studio voices for read-aloud (undefined = still probing).
  const [ttsVoices, setTtsVoices] = useState<api.ServerVoice[] | undefined>(undefined)
  useEffect(() => {
    let cancelled = false
    api.ttsInfo().then(r => { if (!cancelled) setTtsVoices(r.available ? r.voices : []) }).catch(() => { if (!cancelled) setTtsVoices([]) })
    return () => { cancelled = true }
  }, [])
  const ttsURL = useCallback((voiceId: string, text: string, style?: string) => api.ttsURL(spaceID, voiceId, text, style), [spaceID])
  const { ref: headerRef, width: headerWidth } = useHeaderWidth()

  const [theme, setTheme] = useState<'light' | 'dark'>(() => {
    return (localStorage.getItem('notation_theme') as 'light' | 'dark') || 'dark'
  })

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark')
    localStorage.setItem('notation_theme', theme)
  }, [theme])

  // ---------- Default landing file ----------
  // When the user opens a Space without a ?file= query param we try to land
  // on a sensible default: readme.md / index.md / home.md / start.md at the
  // root, then the same names anywhere in the tree, then any markdown file.
  // The condition `!file` stops this from clobbering whatever the user
  // navigates to next.
  useEffect(() => {
    if (file) return
    if (!tree || tree.length === 0) return
    const landing = findDefaultFile(tree)
    if (landing) setFileParam(landing.path, { replace: true })
  }, [file, tree, setSearchParams])

  // ---------- Per-file scroll-position memory ----------
  // We persist the outer scroll's top to localStorage keyed by space+path so
  // returning to a long doc lands you back where you were. Saving is
  // debounced (~250ms) to keep storage churn down during a scroll burst.
  // Restore deliberately waits one rAF + a short timeout so MarkdownView /
  // FileViewer have actually rendered their content before we move the
  // scroll, otherwise the layout shifts the value back to 0.
  // Scroll-position key: keyed by the opaque nodeId for encrypted spaces (never
  // a cleartext path in localStorage), by path for plaintext.
  const scrollKey = useMemo(() => {
    if (!file) return null
    const id = encrypted ? searchParams.get('n') : file
    return id ? `notation_scroll_${spaceID}__${id}` : null
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [spaceID, file, encrypted, searchParams])

  useEffect(() => {
    const el = mainScrollRef.current
    if (!el || !file || !scrollKey) return
    let timer: ReturnType<typeof setTimeout> | null = null
    const key = scrollKey
    function onScroll() {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        if (el && el.scrollTop > 0) localStorage.setItem(key, String(el.scrollTop))
        else localStorage.removeItem(key)
      }, 250)
    }
    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      if (timer) clearTimeout(timer)
      el.removeEventListener('scroll', onScroll)
    }
  }, [file, scrollKey])

  useEffect(() => {
    const el = mainScrollRef.current
    if (!el || !file) return
    // If the URL has a hash (Outline click / wiki-link with #section), let
    // MarkdownView's anchor-scroll do its thing; don't fight it.
    if (location.hash) return
    // Similarly, the user arrived from a search result — MarkdownView will
    // scroll to the first match — don't yank them back to the saved offset.
    if (searchParams.get('q')) return
    // …and the same for arriving via a comment: the viewer is about to scroll
    // to that passage. This effect re-runs when `content` lands, which for a
    // freshly-opened (or decrypted) page is AFTER the jump — so without this it
    // would quietly pull you back to the top of the page you just jumped into.
    if (selectedCommentId) return
    const saved = scrollKey ? localStorage.getItem(scrollKey) : null
    const target = saved ? parseInt(saved, 10) || 0 : 0
    const frame = requestAnimationFrame(() => {
      setTimeout(() => {
        if (mainScrollRef.current) mainScrollRef.current.scrollTop = target
      }, 30)
    })
    return () => cancelAnimationFrame(frame)
  }, [file, scrollKey, content, location.hash, searchParams, selectedCommentId])

  // ---------- Sidebar drag-resize ----------
  // Manual implementation rather than a library — the handle is a vertical
  // strip on the aside's right edge; mousedown registers global mousemove +
  // mouseup so the cursor keeps dragging even if it briefly leaves the
  // handle. The body cursor + select-none make the gesture feel native.
  function startResize(e: React.MouseEvent) {
    e.preventDefault()
    const startX = e.clientX
    const startW = sidebarWidth
    setResizing(true)
    function move(ev: MouseEvent) {
      const dx = ev.clientX - startX
      setSidebarWidth(Math.max(180, Math.min(600, startW + dx)))
    }
    function up() {
      document.removeEventListener('mousemove', move)
      document.removeEventListener('mouseup', up)
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      setResizing(false)
    }
    document.addEventListener('mousemove', move)
    document.addEventListener('mouseup', up)
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
  }

  // ---------- Drag auto-scroll for the file tree ----------
  // HTML5 drag-and-drop never scrolls the container on its own, so a folder
  // below the fold can't be reached as a drop target. We watch the pointer
  // during any drag and, when it nears the top/bottom edge of the sidebar's
  // scroll area, nudge scrollTop via a rAF loop. The loop keeps running while
  // the cursor is held still at the edge — `dragover` alone wouldn't fire
  // then, so plain event-driven scrolling would stall.
  useEffect(() => {
    const EDGE = 48        // px from edge where scrolling kicks in
    const MAX_SPEED = 16   // px per frame at the very edge
    let pointerY = 0
    let dragging = false
    let raf = 0

    function step() {
      const el = sidebarScrollRef.current
      if (!dragging || !el) { raf = 0; return }
      const rect = el.getBoundingClientRect()
      let dy = 0
      if (pointerY < rect.top + EDGE) {
        dy = -MAX_SPEED * Math.min(1, (rect.top + EDGE - pointerY) / EDGE)
      } else if (pointerY > rect.bottom - EDGE) {
        dy = MAX_SPEED * Math.min(1, (pointerY - (rect.bottom - EDGE)) / EDGE)
      }
      if (dy !== 0) el.scrollTop += dy
      raf = requestAnimationFrame(step)
    }
    function onDragOver(e: DragEvent) {
      pointerY = e.clientY
      if (!dragging) {
        dragging = true
        if (!raf) raf = requestAnimationFrame(step)
      }
    }
    function stop() {
      dragging = false
      if (raf) { cancelAnimationFrame(raf); raf = 0 }
    }
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('drop', stop)
    window.addEventListener('dragend', stop)
    return () => {
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('drop', stop)
      window.removeEventListener('dragend', stop)
      if (raf) cancelAnimationFrame(raf)
    }
  }, [])

  // --- Callbacks (Declared first to avoid use-before-declaration) ---

  const refreshTree = useCallback(() => {
    if (!spaceID) return
    const fs = fsRef.current
    if (encryptedRef.current) {
      // Encrypted: pull new ops, then re-project the node set. Until the FS is
      // built (before unlock) there is nothing to show and no server tree to
      // fetch — the plaintext /tree endpoint 409s for an encrypted space.
      if (!fs) return
      fs.sync().then(() => setTree(fsToEntries(fs))).catch(e => setErr(String(e)))
      return
    }
    // A 409 means the space is actually encrypted but meta hasn't loaded yet;
    // swallow it (the encrypted path takes over once meta resolves) rather than
    // flashing an error. Plaintext /tree never 409s, so this is a no-op there.
    api.getTree(spaceID).then(setTree).catch(e => { if ((e as { status?: number })?.status !== 409) setErr(String(e)) })
  }, [spaceID])

  const toggleBookmark = useCallback((path: string) => {
    setBookmarks(prev => {
      const next = prev.includes(path) ? prev.filter(p => p !== path) : [...prev, path]
      // Encrypted spaces persist opaque nodeIds, not cleartext paths, so a
      // stolen browser profile (without the key) can't read the file structure
      // from localStorage. `bookmarks` state stays path-based for the UI.
      const stored = encryptedRef.current
        ? next.map(p => fsRef.current?.idAt(p)).filter((n): n is string => !!n)
        : next
      localStorage.setItem(`notation_bookmarks_${spaceID}`, JSON.stringify(stored))
      return next
    })
  }, [spaceID])

  // ---------- File-tree CRUD helpers ----------
  // Each helper does its bit of API + tree-refresh + navigation; the context
  // menu wires the user-visible labels to these. Keep them stable identities
  // for useCallback so the menu builders below don't recreate every render.

  const createFileIn = useCallback(async (parentDir: string) => {
    const raw = window.prompt(parentDir ? `New page name in ${parentDir}:` : 'New page name:')
    if (!raw) return
    const name = raw.trim()
    if (!name) return
    const withExt = /\.[a-z0-9]+$/i.test(name) ? name : `${name}.md`
    const target = parentDir ? `${parentDir}/${withExt}` : withExt
    try {
      const title = withExt.replace(/\.md$/i, '').split('/').pop()
      const body = `# ${title}\n\n`
      const fs = fsRef.current
      if (fs) { await fs.write(target, utf8Encode(body)); await fs.sync(); setTree(fsToEntries(fs)) }
      else { await api.writeFile(spaceID, target, body); refreshTree() }
      setFileParam(target)
      setEditing(true)
    } catch (err) { setErr(String(err)) }
  }, [spaceID, refreshTree, setFileParam])

  const createFolderIn = useCallback(async (parentDir: string) => {
    const raw = window.prompt(parentDir ? `New folder name in ${parentDir}:` : 'New folder name:')
    if (!raw) return
    const name = raw.trim().replace(/^\/+|\/+$/g, '')
    if (!name) return
    const target = parentDir ? `${parentDir}/${name}` : name
    try {
      const fs = fsRef.current
      if (fs) { await fs.mkdir(target); await fs.sync(); setTree(fsToEntries(fs)) }
      else { await api.mkdir(spaceID, target); refreshTree() }
    } catch (err) { setErr(String(err)) }
  }, [spaceID, refreshTree])

  const renamePath = useCallback(async (oldPath: string) => {
    const newPath = window.prompt('Rename to (full path):', oldPath)
    if (!newPath || newPath === oldPath) return
    try {
      const fs = fsRef.current
      if (fs) { await fs.rename(oldPath, newPath); await fs.sync(); setTree(fsToEntries(fs)) }
      else { await api.renameFile(spaceID, oldPath, newPath); refreshTree() }
      if (file === oldPath) setFileParam(newPath)
    } catch (err) { setErr(String(err)) }
  }, [spaceID, file, refreshTree, setSearchParams])

  const duplicatePath = useCallback(async (path: string) => {
    try {
      const dot = path.lastIndexOf('.')
      const base = dot > 0 ? path.slice(0, dot) : path
      const ext = dot > 0 ? path.slice(dot) : ''
      const target = `${base}-copy${ext}`
      const fs = fsRef.current
      if (fs) {
        const bytes = await fs.read(path)
        await fs.write(target, bytes)
        await fs.sync()
        setTree(fsToEntries(fs))
      } else {
        // Copy the BYTES. Going through the text read would re-encode a
        // non-UTF-8 file and corrupt a binary one.
        const bytes = await api.readFileBytes(spaceID, path)
        await api.writeFileBinary(spaceID, target, new Blob([bytes as Uint8Array<ArrayBuffer>], { type: mimeForPath(path) }))
        refreshTree()
      }
    } catch (err) { setErr(String(err)) }
  }, [spaceID, refreshTree])

  const movePathToDir = useCallback(async (from: string, toDir: string) => {
    // Reject same-dir moves and source-into-self.
    const name = from.split('/').pop() || from
    const target = toDir ? `${toDir}/${name}` : name
    if (target === from) return
    try {
      const fs = fsRef.current
      if (fs) { await fs.rename(from, target); await fs.sync(); setTree(fsToEntries(fs)) }
      else { await api.renameFile(spaceID, from, target); refreshTree() }
      if (file === from) setFileParam(target)
    } catch (err) { setErr(String(err)) }
  }, [spaceID, file, refreshTree, setSearchParams])

  const deletePath = useCallback(async (path: string, isDir: boolean) => {
    const msg = isDir
      ? `Delete folder "${path}" and ALL its contents? This cannot be undone.`
      : `Delete ${path}?`
    if (!window.confirm(msg)) return
    try {
      const fs = fsRef.current
      if (fs) { await fs.remove(path); await fs.sync(); setTree(fsToEntries(fs)) }
      else { await api.deleteFile(spaceID, path); refreshTree() }
      if (file === path) setFileParam('')
    } catch (err) { setErr(String(err)) }
  }, [spaceID, file, refreshTree, setSearchParams])

  const copyPathToClipboard = useCallback(async (path: string) => {
    try { await navigator.clipboard.writeText(path) }
    catch (err) { setErr(String(err)) }
  }, [])

  // Whole-space PDF: hand off to the dedicated print route, which stacks every
  // page and opens the print dialog. In-app navigation keeps the in-memory
  // keyStore alive so an encrypted space can still be decrypted there.
  const printWholeSpace = useCallback(() => {
    navigate(`/admin/spaces/${encodeURIComponent(spaceID)}/print`)
  }, [navigate, spaceID])

  // "Download all": plaintext hits the server ZIP endpoint; an encrypted+unlocked
  // space builds a DECRYPTED zip client-side (the server holds only ciphertext).
  const downloadAllZip = useCallback(async () => {
    if (!encryptedRef.current) { api.downloadSpaceZip(spaceID); return }
    const fs = fsRef.current
    if (!fs) { setErr('space is locked'); return }
    try {
      setUploadStatus('Preparing decrypted ZIP…')
      await downloadDecryptedSpaceZip(fs, spaceID)
      setUploadStatus('ZIP downloaded')
      setTimeout(() => setUploadStatus(null), 3000)
    } catch (e) {
      setUploadStatus(null)
      setErr(String(e))
    }
  }, [spaceID])

  const uploadInto = useCallback(async (fileList: FileList, parentDir: string) => {
    const files = Array.from(fileList)
    if (files.length === 0) return
    setUploadStatus(`Uploading ${files.length}…`)
    let ok = 0
    const fs = fsRef.current
    for (const f of files) {
      const target = parentDir ? `${parentDir}/${f.name}` : f.name
      try {
        if (fs) await fs.write(target, new Uint8Array(await f.arrayBuffer()))
        else await api.writeFileBinary(spaceID, target, f)
        ok++
      } catch (err) {
        console.error('upload failed', target, err)
      }
    }
    if (fs) await fs.sync()
    setUploadStatus(`Uploaded ${ok}/${files.length}${parentDir ? ' to ' + parentDir : ''}`)
    setTimeout(() => setUploadStatus(null), 3000)
    refreshTree()
  }, [spaceID, refreshTree])

  // Hidden input reused by the "Upload here" context-menu action. The target
  // directory is stashed on a ref (not state) so the picker opens against the
  // exact folder that was right-clicked, with no re-render in between.
  const folderUploadInputRef = useRef<HTMLInputElement>(null)
  const folderUploadDirRef = useRef<string>('')
  const promptUploadInto = useCallback((dir: string) => {
    folderUploadDirRef.current = dir
    folderUploadInputRef.current?.click()
  }, [])

  // ---------- Context-menu builders ----------

  const handleFileContextMenu = useCallback((e: React.MouseEvent, path: string, isDir: boolean) => {
    e.preventDefault()
    e.stopPropagation()
    const items: MenuItem[] = isDir
      ? [
          { label: 'New page in here',   icon: <FilePlus size={14} />,   onClick: () => createFileIn(path) },
          { label: 'New folder in here', icon: <FolderPlus size={14} />, onClick: () => createFolderIn(path) },
          { label: 'Upload here',        icon: <Upload size={14} />,     onClick: () => promptUploadInto(path) },
          { label: 'Rename',             icon: <Edit2 size={14} />,      onClick: () => renamePath(path) },
          { label: 'Copy path',          icon: <Copy size={14} />,       onClick: () => copyPathToClipboard(path) },
          { label: 'Delete folder',      icon: <Trash size={14} />, danger: true, onClick: () => deletePath(path, true) },
        ]
      : [
          { label: 'Open',               icon: <FileText size={14} />,   onClick: () => { if (confirmDiscardEdits()) setFileParam(path) } },
          { label: 'Open in new tab',    icon: <ExternalLink size={14} />, onClick: () => {
            // Encrypted: address by opaque nodeId so the new-tab document GET
            // doesn't put a cleartext path into the server's access log.
            const q = fileSearchString(encryptedRef.current, path, (p) => fsRef.current?.idAt(p))
            window.open(`${window.location.pathname}${q}`, '_blank', 'noopener')
          } },
          { label: 'Download',           icon: <Download size={14} />,   onClick: () => {
            // Encrypted spaces have no server bytes to fetch (the /file endpoint
            // 409s) — download the client-decrypted blob instead.
            const fs = fsRef.current
            if (encryptedRef.current && fs) void downloadDecryptedFile(fs, path)
            else api.downloadFile(spaceID, path)
          } },
          { label: 'Rename',             icon: <Edit2 size={14} />,      onClick: () => renamePath(path) },
          { label: 'Duplicate',          icon: <Files size={14} />,      onClick: () => duplicatePath(path) },
          { label: 'Copy path',          icon: <Copy size={14} />,       onClick: () => copyPathToClipboard(path) },
          { label: 'Delete',             icon: <Trash size={14} />, danger: true, onClick: () => deletePath(path, false) },
        ]
    setCtxMenu({ x: e.clientX, y: e.clientY, items })
  }, [spaceID, setSearchParams, createFileIn, createFolderIn, promptUploadInto, renamePath, duplicatePath, copyPathToClipboard, deletePath])

  const handleTreeBackgroundContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setCtxMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: 'New page',   icon: <FilePlus size={14} />,   onClick: () => createFileIn('') },
        { label: 'New folder', icon: <FolderPlus size={14} />, onClick: () => createFolderIn('') },
        { label: 'Upload here', icon: <Upload size={14} />,    onClick: () => promptUploadInto('') },
        // Whole-space PDF: works for any space (plaintext + encrypted alike).
        { label: 'Print whole space (PDF)', icon: <BookOpen size={14} />, onClick: printWholeSpace },
        // Encrypted spaces build the DECRYPTED zip client-side (the server /export
        // endpoint holds only ciphertext and 409s); plaintext uses that endpoint.
        { label: encryptedRef.current ? 'Download all (decrypted ZIP)' : 'Download all (ZIP)', icon: <Archive size={14} />, onClick: () => { void downloadAllZip() } },
        // Space-level conversion: encrypt a plaintext space (or decrypt an
        // unlocked encrypted one) in place. Destructive on finalize — the dialog
        // warns clearly.
        // Any space can mirror to a local folder for a local agent (Claude
        // Code) — encrypted ones decrypt on the way out. Supported browsers
        // only; an encrypted space also has to be unlocked (syncSpace non-null).
        ...(syncSpace && folderSyncSupported()
          ? [{ label: 'Local folder sync…', icon: <FolderSync size={14} />, onClick: () => setFolderSyncOpen(true) }]
          : []),
        encryptedRef.current
          ? { label: 'Decrypt this space…', icon: <Unlock size={14} />, onClick: () => setConvertDir('to-plaintext') }
          : { label: 'Encrypt this space…', icon: <Lock size={14} />, onClick: () => setConvertDir('to-encrypted') },
      ],
    })
  }, [spaceID, createFileIn, createFolderIn, promptUploadInto, printWholeSpace, downloadAllZip, syncSpace])

  const handleBookmarkContextMenu = useCallback((e: React.MouseEvent, path: string) => {
    e.preventDefault()
    e.stopPropagation()
    setCtxMenu({
      x: e.clientX,
      y: e.clientY,
      items: [
        {
          label: 'Remove Bookmark',
          icon: <BookmarkMinus size={14} />,
          danger: true,
          onClick: () => toggleBookmark(path)
        }
      ]
    })
  }, [toggleBookmark])

  const refreshComments = useCallback(() => {
    if (!spaceID || !file) {
      setComments([])
      return
    }
    // Encrypted spaces have no server comments; read them from the op-log by
    // resolving the current file to its nodeId. The plaintext endpoint 409s.
    if (encryptedRef.current) {
      const fs = fsRef.current
      const nodeId = fs?.idAt(file)
      setComments(fs && nodeId ? fileComments(fs, nodeId) : [])
      return
    }
    api.getComments(spaceID, file).then(setComments).catch(console.error)
  }, [spaceID, file])

  // Space-wide listing — drives the badge count on the Comments tab + the
  // grouped view in AllCommentsPanel. Re-fetched whenever a comment is
  // added/deleted via allCommentsRefresh.
  const refreshAllComments = useCallback(() => {
    if (!spaceID) return
    // Encrypted: project the op-log's comments (nodeId → path) client-side.
    if (encryptedRef.current) {
      const fs = fsRef.current
      setAllComments(fs ? encAllComments(fs) : [])
      return
    }
    // Same mount-time race as refreshTree above: spaceMeta (and so `encrypted`)
    // may not have resolved yet, so this can fire once against the plaintext
    // endpoint for a space that actually is encrypted — a 409 the encrypted
    // path above takes back over from as soon as spaceMeta arrives. Swallow
    // it the same way, instead of logging it as a real error.
    api.getAllComments(spaceID).then(setAllComments).catch(e => { if ((e as { status?: number })?.status !== 409) console.error(e) })
  }, [spaceID])
  // fsReady re-runs this once the encrypted FS finishes loading its op-log.
  useEffect(() => { refreshAllComments() }, [refreshAllComments, allCommentsRefresh, fsReady])

  const handleDeleteComment = useCallback(async (commentID: string) => {
    if (!spaceID) return
    try {
      if (encryptedRef.current) await fsRef.current?.deleteComment(commentID)
      else await api.deleteComment(spaceID, commentID)
      refreshComments()
      setAllCommentsRefresh(v => v + 1)
    } catch (e) {
      setErr(String(e))
    }
  }, [spaceID, refreshComments])

  // One-time cleanup for spaces encrypted BEFORE comments joined the crypto
  // system: the plaintext .notation/comments.jsonl + audit.log still linger on
  // disk (a cleartext path/text/IP leak). Migrate the orphaned comments into the
  // encrypted op-log, then purge both sidecars. A cheap no-op (one GET) once a
  // space has been swept; new conversions purge at finalize so nothing lingers.
  const sweepLegacyMetadata = useCallback(async (fs: EncryptedFS) => {
    try {
      const legacy = await api.getLegacyComments(spaceID)
      if (!legacy.has_comments && !legacy.has_other) return
      if (legacy.comments.length > 0) await migrateLegacyComments(fs, legacy.comments)
      await api.purgeLegacyMetadata(spaceID)
      if (fsRef.current === fs) {
        refreshComments()
        setAllCommentsRefresh(v => v + 1)
      }
    } catch (e) {
      console.error('legacy comment sweep failed', e)
    }
  }, [spaceID, refreshComments])

  const selectFile = useCallback(
    (p: string) => {
      // Switching files remounts the editor on the new path — don't let a tap
      // on the tree silently throw away an unsaved edit on the current one.
      if (!confirmDiscardEdits()) return
      // Opening a page directly is not a comment jump; clear any pending focus
      // so the scroll-restore below applies normally. (The comments panel sets
      // the id again right after calling this.)
      setSelectedCommentId(null)
      setFileParam(p)
      // On mobile, after picking a file we want the content full-screen
      // immediately — keep the drawer behaviour explorer-like.
      if (isMobile) setSidebarOpen(false)
    },
    [setFileParam, isMobile, confirmDiscardEdits],
  )

  // Assistant ↔ view wiring. The turn loop holds these for a whole turn, so they
  // read the live view state through refs instead of closing over a snapshot.
  const fileRef = useRef(file)
  useEffect(() => { fileRef.current = file }, [file])
  const editingRef = useRef({ editing: false, dirty: false })
  useEffect(() => { editingRef.current = { editing, dirty: editing && editorDirty } }, [editing, editorDirty])
  const onAIChanged = useCallback((paths: string[]) => {
    if (encryptedRef.current) {
      if (fsRef.current) setTree(fsToEntries(fsRef.current))
    } else {
      for (const p of paths) clearCachedFile(contentKey(spaceID, p))
      refreshTree()
    }
    if (paths.includes(fileRef.current)) setContentNonce(n => n + 1)
  }, [spaceID, refreshTree])
  const onAIMoved = useCallback((from: string, to: string) => {
    // Encrypted routes by nodeId, which a move keeps; a plaintext URL carries
    // the path, so follow the page to its new name.
    if (fileRef.current === from && !encryptedRef.current) setFileParam(to, { replace: true })
  }, [setFileParam])
  const onAIRemoved = useCallback((path: string) => {
    if (fileRef.current === path) setFileParam('', { replace: true })
  }, [setFileParam])
  // The editor is uncontrolled (Monaco keeps its own buffer): a change written
  // under it would be silently overwritten by its next save — so a page open in
  // the editor is off-limits, dirty or not.
  const aiWriteGuard = useCallback((path: string) => {
    const ed = editingRef.current
    if (!ed.editing || fileRef.current !== path) return null
    return `${path} is open in the editor${ed.dirty ? ' with unsaved changes' : ''}. Ask the user to ${ed.dirty ? 'save and ' : ''}close the editor (switch to reading view), then try again.`
  }, [])
  // Claude showing a page (open_page) must not throw away an unsaved edit.
  const aiOpenPage = useCallback((p: string) => {
    if (editingRef.current.dirty) return
    setSelectedCommentId(null)
    setFileParam(p)
  }, [setFileParam])
  const aiNavigate = useCallback((p: string) => {
    selectFile(p)
    // Full-screen on a phone: get out of the way so the page is visible.
    if (isMobile) setShowChat(false)
  }, [selectFile, isMobile])

  // Warm a page's text into the cache on hover (file tree, in-document links,
  // prev/next) so the click that follows paints from cache instead of waiting
  // on the network. Best-effort and deduped — see contentCache.
  const warmFile = useCallback(
    (p: string) => {
      // Encrypted spaces read straight from the FS on open (no server cache
      // path), so there is nothing to prefetch — and the plaintext endpoint 409s.
      if (encryptedRef.current) return
      if (!spaceID || !p || !isTextFile(p)) return
      prefetchFile(contentKey(spaceID, p), () =>
        api.readFile(spaceID, p).then(res => ({ content: res.content, etag: res.etag, encoding: res.encoding })),
      )
    },
    [spaceID],
  )

  async function onNewFile() {
    const path = window.prompt('New page path (e.g. notes/meeting):')?.trim()
    if (!path) return
    const mdPath = path.toLowerCase().endsWith('.md') ? path : path + '.md'
    const title = mdPath.split('/').pop()?.replace(/\.md$/i, '')
    try {
      const body = `# ${title}\n\n`
      const fs = fsRef.current
      if (fs) { await fs.write(mdPath, utf8Encode(body)); await fs.sync(); setTree(fsToEntries(fs)) }
      else { await api.writeFile(spaceID, mdPath, body); refreshTree() }
      setFileParam(mdPath)
      setEditing(true)
    } catch (e) { setErr(String(e)) }
  }

  // Folders that hold nothing are clutter the user never made — they pile up
  // after a folder-sync push or a round of deletions. The server decides what
  // counts as empty (the tree hides dotfiles, so a folder can look empty while
  // holding a real .env); an encrypted space decides it from the op-log.
  const pruneEmptyFolders = useCallback(async () => {
    if (!syncSpace) return
    try {
      const removed = await syncSpace.pruneEmptyDirs()
      setUploadStatus(
        removed.length === 0
          ? 'No empty folders to remove.'
          : `Removed ${removed.length} empty folder${removed.length === 1 ? '' : 's'}.`,
      )
      setTimeout(() => setUploadStatus(null), 4000)
      refreshTree()
    } catch (e) {
      setErr(String(e))
    }
  }, [syncSpace, refreshTree])

  const handleAddComment = async (
    text: string,
    opts?: { parentID?: string; anchor?: api.CommentAnchor },
  ) => {
    if (!spaceID || !file) return
    // pendingAnchor was captured from the viewer's selection toolbar. We only
    // attach it to top-level comments (replies inherit position from parent).
    const anchor = opts?.anchor ?? (opts?.parentID ? undefined : pendingAnchor ?? undefined)
    if (encryptedRef.current) {
      const fs = fsRef.current
      const nodeId = fs?.idAt(file)
      if (!fs || !nodeId) throw new Error('space is locked or file not found')
      await fs.addComment(nodeId, { text, author: commentAuthor, parentId: opts?.parentID, anchor })
    } else {
      await api.postComment(spaceID, file, text, { parentID: opts?.parentID, anchor })
    }
    setPendingAnchor(null)
    refreshComments()
    setAllCommentsRefresh(v => v + 1)
  }

  // An emoji reaction: an anchored comment with an emoji and no text, pinned to
  // the selected passage. Rides the same (encrypted) op-log as comments.
  const handleAddReaction = async (anchor: api.CommentAnchor, emoji: string) => {
    if (!spaceID || !file) return
    try {
      if (encryptedRef.current) {
        const fs = fsRef.current
        const nodeId = fs?.idAt(file)
        if (!fs || !nodeId) throw new Error('space is locked or file not found')
        await fs.addComment(nodeId, { text: '', emoji, author: commentAuthor, anchor })
      } else {
        await api.postComment(spaceID, file, '', { anchor, emoji })
      }
      refreshComments()
      setAllCommentsRefresh(v => v + 1)
    } catch (e) {
      setErr(String(e))
    }
  }

  function onNewAnchorComment(anchor: api.CommentAnchor) {
    setPendingAnchor(anchor)
    setShowComments(true)
    // Don't pre-fill the textarea with the quote — the anchor metadata renders
    // the quote in the CommentRow already, double-display looked wrong.
  }

  // When the viewer asks us to focus a comment (mark click) or hover-blink it
  // (mark hover), make sure the comments panel is visible and scroll to it.
  // requestAnimationFrame gives the panel a tick to mount + finish animating.
  useEffect(() => {
    if (!activeCommentId) return
    const t = window.setTimeout(() => {
      const panel = document.getElementById('comments-panel')
      if (!panel) return
      const el = panel.querySelector(`[data-comment-id="${CSS.escape(activeCommentId)}"]`)
      el?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
    }, 50)
    return () => window.clearTimeout(t)
  }, [activeCommentId])

  // --- Effects ---

  useEffect(() => {
    if (!spaceID) return
    // Encrypted spaces store bookmarks as nodeIds; wait for the FS so we can
    // resolve them back to paths (dropping any that no longer exist).
    if (encrypted && !fsReady) { setBookmarks([]); return }
    try {
      const stored = localStorage.getItem(`notation_bookmarks_${spaceID}`)
      const arr: string[] = stored ? JSON.parse(stored) : []
      const paths = encrypted
        ? arr.map(n => fsRef.current?.pathOf(n)).filter((p): p is string => !!p)
        : arr
      setBookmarks(paths)
    } catch { /* ignore */ }
  }, [spaceID, encrypted, fsReady])

  // Fetch the space's metadata (crucially the `encrypted` flag) so we know
  // whether to drive it through the plaintext API or an EncryptedFS.
  useEffect(() => {
    if (!spaceID) return
    let cancelled = false
    setSpaceMeta(null)
    api.getSpace(spaceID).then(m => { if (!cancelled) setSpaceMeta(m) }).catch(e => { if (!cancelled) setErr(String(e)) })
    return () => { cancelled = true }
  }, [spaceID])

  // Build (and load) the EncryptedFS once the space is unlocked. Rebuilds when
  // the space or its unlocked-state changes; tears down on lock.
  useEffect(() => {
    if (!encrypted || !unlocked) {
      fsRef.current = null
      searchIndexRef.current = null
      setFsReady(false)
      return
    }
    const handle = keyStore.get(spaceID)
    if (!handle) return
    let cancelled = false
    setFsReady(false)
    openEncryptedFS(spaceID, handle)
      .then(fs => {
        if (cancelled) return
        fsRef.current = fs
        // Fresh FS → fresh (empty) search cache; the old index (if any) is
        // discarded so a re-unlock never searches a stale corpus.
        searchIndexRef.current = createEncryptedSearchIndex(fs)
        setFsReady(true)
        setTree(fsToEntries(fs))
      })
      .catch(e => { if (!cancelled) setErr(String(e)) })
    return () => { cancelled = true }
    // ksVersion so a re-unlock after a lock rebuilds the FS with the new handle.
  }, [spaceID, encrypted, unlocked, ksVersion])

  // Once the encrypted FS is ready, run the one-time legacy-metadata sweep — at
  // most once per space (a cheap GET no-op after the space has been cleaned).
  const sweptRef = useRef<string | null>(null)
  useEffect(() => {
    if (!encrypted || !fsReady) return
    const fs = fsRef.current
    if (!fs || sweptRef.current === spaceID) return
    sweptRef.current = spaceID
    void sweepLegacyMetadata(fs)
  }, [encrypted, fsReady, spaceID, sweepLegacyMetadata])

  // Any mutation (create / rename / move / delete / upload / save) replaces the
  // `tree` array with a fresh projection, so keying off it drops the encrypted
  // search index's decrypted-text cache on every structural change — a
  // re-decrypt of a personal-notes corpus is cheap; a stale hit is a bug. It
  // never fires mid-search (typing in the modal doesn't touch the tree).
  useEffect(() => { searchIndexRef.current?.clear() }, [tree])

  useEffect(refreshTree, [refreshTree])

  useEffect(() => {
    // Fresh attempt per navigation — clear any stale error so a one-off 404
    // (e.g. a stale link) doesn't pin itself to the top of every later page.
    setErr(null)
    if (!spaceID || !file) {
      setContent('')
      setEtag(null)
      return
    }
    // Form folders aren't files — the FormView fetch effect handles them; don't
    // try to read the directory as a file (it would 404).
    if (isForm) {
      setContent('')
      setEtag(null)
      setEditing(false)
      setHistoryMode(false)
      return
    }
    // Encrypted space: decrypt the file through the FS (no cache, no server
    // etag). Until the FS is built we simply show nothing.
    if (encrypted) {
      const fs = fsRef.current
      setEditing(false)
      setHistoryMode(false)
      // Load THIS file's comments. The plaintext path below does it at the end
      // of the effect, but this branch returns before ever reaching it — so an
      // encrypted page used to open with the previous file's (or an empty)
      // comment list. No anchor marks were painted, and a comment opened from
      // the comments panel could never be scrolled to, because the mark it
      // wanted to scroll to had never been created. It only "fixed itself" the
      // moment you added a comment or reaction, since that path refreshes.
      refreshComments()
      if (!fs || !isTextFile(file)) {
        setContent('')
        setEtag(null)
        setFileEncoding('utf-8')
        return
      }
      let cancelledEnc = false
      fs.read(file)
        .then(bytes => {
          if (cancelledEnc) return
          const d = decodeFileText(bytes)
          setContent(d.text)
          setFileEncoding(d.encoding)
          setEtag(null)
        })
        .catch(e => { if (!cancelledEnc) setErr(String(e)) })
      return () => { cancelledEnc = true }
    }
    let cancelled = false
    if (isTextFile(file)) {
      // Cache-first (stale-while-revalidate): if we've opened this file before
      // — or it was prefetched on hover — paint its text immediately so the
      // switch feels instant, then revalidate against the server below.
      const ck = contentKey(spaceID, file)
      const cached = getCachedFile(ck)
      if (cached) {
        setContent(cached.content)
        setEtag(cached.etag)
        setFileEncoding(cached.encoding ?? 'utf-8')
      }
      api.readFile(spaceID, file)
        .then(res => {
          if (cancelled) return
          setCachedFile(ck, res.content, res.etag, res.encoding)
          setFileEncoding(res.encoding)
          // Skip the redundant state churn when the server agrees with what we
          // already painted from cache — that no-op would otherwise reset an
          // editor the user may have just opened on the cached text.
          if (!cached || cached.content !== res.content) {
            setContent(res.content)
            setEtag(res.etag)
          }
        })
        // A 400 usually means the path is a directory — e.g. a form folder the
        // tree hasn't classified yet. A 409 means the space is actually
        // encrypted but its meta hasn't loaded yet (the encrypted branch above
        // takes over once it does). Don't flash an error for either.
        .catch(e => { if (!cancelled && ![400, 409].includes((e as { status?: number })?.status ?? 0)) setErr(String(e)) })
    } else {
      // Not text by its name — the viewer reads the file URL itself (and
      // reports back via onTextDetected if the content turns out to be text).
      setContent('')
      setEtag(null)
      setFileEncoding('utf-8')
    }
    setEditing(false)
    setHistoryMode(false)
    refreshComments()
    // A late response from the previous file must not clobber the current one.
    return () => { cancelled = true }
    // contentNonce is bumped by a folder-sync push so the open file re-reads.
  }, [spaceID, file, refreshComments, isForm, encrypted, fsReady, contentNonce])

  // Load a form folder's schema + entries when one is selected.
  useEffect(() => {
    if (!spaceID || !file || !isForm) { setFormData(null); return }
    let cancelled = false
    setFormData(null)
    api.getForm(spaceID, file)
      .then(d => { if (!cancelled) setFormData(d) })
      .catch(e => { if (!cancelled) setErr(String(e)) })
    return () => { cancelled = true }
  }, [spaceID, file, isForm])

  // uploadFiles is the single ingress point for the upload UX — both the
  // drag-drop overlay AND the explicit "Upload" button call into it.
  async function uploadFiles(files: File[]) {
    if (files.length === 0) return
    setUploadStatus(`Uploading ${files.length} file${files.length === 1 ? '' : 's'}…`)
    let ok = 0
    let lastPath = ''
    const fs = fsRef.current
    for (const f of files) {
      try {
        if (fs) await fs.write(f.name, new Uint8Array(await f.arrayBuffer()))
        else await api.writeFileBinary(spaceID, f.name, f)
        ok++
        lastPath = f.name
      } catch (err) {
        console.error('upload failed', f.name, err)
      }
    }
    if (fs) await fs.sync()
    setUploadStatus(
      ok === files.length
        ? `Uploaded ${ok} file${ok === 1 ? '' : 's'}`
        : `Uploaded ${ok}/${files.length} (some failed)`,
    )
    setTimeout(() => setUploadStatus(null), 3000)
    refreshTree()
    if (files.length === 1 && ok === 1) setFileParam(lastPath)
  }

  async function handleDrop(e: React.DragEvent) {
    e.preventDefault()
    setDragOver(false)
    await uploadFiles(Array.from(e.dataTransfer?.files ?? []))
  }

  const uploadInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      const mod = e.metaKey || e.ctrlKey
      if (mod && e.key === '\\') {
        e.preventDefault()
        setSidebarOpen(prev => !prev)
      }
      if (e.altKey && e.key.toLowerCase() === 'n') {
        e.preventDefault()
        onNewFile()
      }
      // Alt+A — the Claude assistant. By code, not key: on macOS Option+A types "å".
      if (e.altKey && !mod && e.code === 'KeyA' && aiEnabledRef.current) {
        e.preventDefault()
        setShowChat(v => !v)
      }
      // Cmd/Ctrl+K — file palette
      if (mod && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPaletteOpen(true)
      }
      // Cmd/Ctrl+Shift+F — full-text search
      if (mod && e.shiftKey && e.key.toLowerCase() === 'f') {
        e.preventDefault()
        setSearchOpen(true)
      }
      // `?` opens the shortcut help. Guarded so it doesn't fire while typing
      // inside the editor, comment textarea, or any other text-input element.
      if (!mod && !e.altKey && e.key === '?' && !isTypingTarget(e.target)) {
        e.preventDefault()
        setHelpOpen(true)
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [setSidebarOpen])

  // Markdown-only list drives the "Jump to page" palette, wiki-link picker, and
  // prev/next nav; the full list feeds the auto-link plugin + link resolution.
  // Memoised so MarkdownView's per-file caches aren't rebuilt on every render
  // (hover, comment toggles, etc. would otherwise thrash them).
  const allFiles = useMemo(() => collectPages(tree, true), [tree])
  const allFilesAny = useMemo(() => collectPages(tree, false), [tree])

  // Backlinks for encrypted spaces: the server can't read the ciphertext, so we
  // resolve `[[wiki-links]]` over the decrypted corpus in-browser, reusing the
  // search index (and its cache/invalidation). Memoised on the file list so the
  // BacklinksPanel recomputes on a structural change / save — not per render.
  // Plaintext spaces pass undefined and keep the server-backed path.
  const backlinksCompute = useCallback(
    (p: string) => searchIndexRef.current?.backlinks(p, allFilesAny) ?? Promise.resolve([]),
    [allFilesAny],
  )

  // ── stranded comments ──────────────────────────────────────────────────────
  // A page can leave without taking its comments along: deleted and re-created
  // elsewhere, or pushed back from a folder in a shape no move detection could
  // recognise. The thread then points at a path that opens nothing. Rather than
  // hiding it, the comments panel says so and asks these two for help.

  const existingPaths = useMemo(() => new Set(allFilesAny), [allFilesAny])
  // The tree hides a Form folder's files behind a submission count, so those
  // paths are absent from `allFilesAny` while very much existing. Hand them over
  // so a comment inside one is never mistaken for a stranded thread.
  const formFolders = useMemo(() => collectFormFolders(tree), [tree])

  /** Likely new homes for a stranded thread: quote hit first, then the names. */
  const resolveCommentTargets = useCallback(
    (group: OrphanGroup): Promise<Candidate[]> =>
      findCommentTargets({
        group,
        paths: allFilesAny,
        // Same substring semantics on both sides — the server's /search for a
        // plaintext space, the in-browser index for an encrypted one.
        search: (needle) =>
          encryptedRef.current
            ? (searchIndexRef.current?.search(needle) ?? Promise.resolve([]))
            : api.searchSpace(spaceID, needle),
      }),
    [spaceID, allFilesAny],
  )

  /** Re-file a stranded thread onto the file the user picked. */
  const relocateCommentThread = useCallback(
    async (group: OrphanGroup, target: string) => {
      if (encryptedRef.current) {
        const fs = fsRef.current
        const toNode = fs?.idAt(target)
        if (!fs || !group.nodeId) throw new Error('This Space is locked.')
        if (!toNode) throw new Error(`No file at ${target}.`)
        await reattachComments(fs, group.nodeId, toNode)
      } else {
        await api.relocateComments(spaceID, group.path, target)
      }
      refreshComments()
      setAllCommentsRefresh(v => v + 1)
    },
    [spaceID, refreshComments],
  )

  if (!spaceID) return <p className="p-8 text-[var(--notation-fg-muted)]">missing workspace</p>

  // Encrypted + locked → gate the whole browser behind the unlock screen.
  // Storing the handle bumps the keyStore version, which re-renders us with
  // `unlocked` true and kicks off the EncryptedFS build effect.
  if (encrypted && !unlocked) {
    return <UnlockScreen spaceID={spaceID} onUnlocked={(handle) => keyStore.set(spaceID, handle)} />
  }

  const isBookmarked = bookmarks.includes(file)
  const displayTitle = stripMdExt(file.split('/').pop() || '')
  const pathParts = file ? file.split('/') : []

  // ── Actions ────────────────────────────────────────────────────────────────
  // One set of lists drives the header buttons, the grouped "More" menu, the
  // sidebar's Space menu and the command palette (Cmd/Ctrl+K), so an action is
  // labelled the same everywhere and can't exist in one place only. Encrypted
  // spaces hide the server-backed tools (git history, sharing, MCP, audit,
  // studio read-aloud) that 409 server-side.
  const isPage = isMarkdownFile(file) && !isForm
  const openSection = (k: SidebarTabKey) => { setSidebarTab(k); setSidebarOpen(true) }
  const searchAction: MenuAction = { key: 'search', label: 'Search', hint: `${isMac() ? '⌘' : 'Ctrl'}+Shift+F`, icon: <Search size={18} />, onClick: () => setSearchOpen(true) }
  const assistantAction: MenuAction | null = aiEnabled && aiSpace
    ? { key: 'assistant', label: 'Claude assistant', hint: 'Alt+A', icon: <Sparkles size={18} />, active: showChat, onClick: () => setShowChat(v => !v) }
    : null
  const outlineAction: MenuAction | null = isPage
    ? { key: 'outline', label: 'Outline', icon: <List size={18} />, active: showOutline, onClick: () => setShowOutline(v => !v) }
    : null
  const commentsAction: MenuAction | null = !isForm && file
    ? { key: 'comments', label: 'Comments', icon: <MessageSquare size={18} />, active: showComments, badge: visibleComments.length, onClick: () => setShowComments(v => !v) }
    : null

  const pageItems: MenuAction[] = []
  if (!isForm && file) pageItems.push({ key: 'bookmark', label: 'Favorite', icon: <Bookmark size={16} />, active: isBookmarked, onClick: () => toggleBookmark(file) })
  if (!isForm && !encrypted && file) pageItems.push({ key: 'history', label: 'Page history', icon: <History size={16} />, active: historyMode, onClick: () => { if (!confirmDiscardEdits()) return; setHistoryMode(v => !v); setEditing(false) } })
  if (isPage && !editing) pageItems.push({ key: 'read', label: 'Read aloud', icon: <Headphones size={16} />, active: readAloud, onClick: () => setReadAloud(v => !v) })
  if (isMarkdownFile(file) && !editing) pageItems.push({ key: 'print', label: 'Print page', icon: <Printer size={16} />, onClick: () => window.print() })

  const spaceItems: MenuAction[] = []
  spaceItems.push({ key: 'print-space', label: 'Print whole Space (PDF)', icon: <BookOpen size={16} />, onClick: printWholeSpace })
  spaceItems.push({ key: 'zip', label: encrypted ? 'Download as ZIP (decrypted)' : 'Download as ZIP', icon: <Archive size={16} />, onClick: () => { void downloadAllZip() } })
  if (syncSpace && folderSyncSupported()) spaceItems.push({ key: 'folder-sync', label: 'Sync with a local folder', icon: <FolderSync size={16} />, onClick: () => setFolderSyncOpen(true) })
  if (!encrypted && ttsVoices && ttsVoices.length > 0) spaceItems.push({ key: 'audio', label: 'Prepare audio for offline', icon: <Headphones size={16} />, onClick: () => setPrepareAudioOpen(true) })
  if (syncSpace) spaceItems.push({ key: 'prune-dirs', label: 'Remove empty folders', icon: <FolderMinus size={16} />, onClick: () => { void pruneEmptyFolders() } })
  if (!spaceMeta?.converting) spaceItems.push({ key: 'convert', label: encrypted ? 'Decrypt this Space' : 'Encrypt this Space', icon: encrypted ? <Unlock size={16} /> : <Lock size={16} />, onClick: () => setConvertDir(encrypted ? 'to-plaintext' : 'to-encrypted') })
  if (encrypted) spaceItems.push({ key: 'lock', label: 'Lock Space', icon: <Lock size={16} />, onClick: () => { setContent(''); setTree([]); keyStore.lock(spaceID) } })

  const manageItems: MenuAction[] = encrypted ? [] : MANAGE_TABS.map(t => ({
    key: `manage-${t.key}`, label: t.title, icon: t.icon, active: sidebarTab === t.key && sidebarOpen, onClick: () => openSection(t.key),
  }))

  const appItems: MenuAction[] = [
    { key: 'spaces', label: 'All Spaces', icon: <LayoutGrid size={16} />, onClick: () => { if (confirmDiscardEdits()) navigate('/admin') } },
    { key: 'theme', label: theme === 'dark' ? 'Light mode' : 'Dark mode', icon: theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />, onClick: () => setTheme(theme === 'dark' ? 'light' : 'dark') },
    { key: 'accent', label: 'Accent colour', icon: <Palette size={16} />, onClick: () => setThemeOpen(true) },
    { key: 'help', label: 'Help & shortcuts', hint: '?', icon: <HelpCircle size={16} />, onClick: () => setHelpOpen(true) },
  ]

  // Header: the everyday tools inline, everything else grouped and labelled in
  // "More". On a narrow header the page toggles move into the menu too.
  const detectedHere = detected && detected.path === file ? detected : null
  // Editable = text (by name, or found to be by the viewer) that is UTF-8.
  const editVisible = (detectedHere ? true : isTextFile(file) && fileEncoding === 'utf-8') && !historyMode && !isForm
  const wideInline = [searchAction, outlineAction, commentsAction, assistantAction].filter((a): a is MenuAction => !!a)
  const compactHeader = headerIsCompact(headerWidth, wideInline.length + 1, 200 + (editVisible ? (isMobile ? 40 : 84) : 0), isMobile)
  const inlineHeader = compactHeader
    ? [searchAction, assistantAction].filter((a): a is MenuAction => !!a)
    : wideInline
  const moreSections: MenuSection[] = [
    { title: 'This page', items: [...(compactHeader ? [outlineAction, commentsAction].filter((a): a is MenuAction => !!a) : []), ...pageItems] },
    { title: 'This Space', items: spaceItems },
    { title: 'App', items: appItems },
  ]
  const spaceMenuSections: MenuSection[] = [
    { title: 'Space', items: spaceItems },
    { title: 'Manage', items: manageItems },
  ]
  // Everything, for the command palette.
  const paletteActions: MenuAction[] = [
    ...[searchAction, assistantAction, outlineAction, commentsAction].filter((a): a is MenuAction => !!a),
    { key: 'new-page', label: 'New page', hint: 'Alt+N', icon: <FilePlus size={16} />, onClick: () => onNewFile() },
    { key: 'new-folder', label: 'New folder', icon: <FolderPlus size={16} />, onClick: () => createFolderIn('') },
    { key: 'upload', label: 'Upload files', icon: <Upload size={16} />, onClick: () => uploadInputRef.current?.click() },
    ...(editVisible ? [{ key: 'edit', label: editing ? 'Stop editing' : 'Edit page', icon: <Edit3 size={16} />, onClick: () => { if (confirmDiscardEdits()) setEditing(v => !v) } }] : []),
    ...pageItems, ...spaceItems, ...manageItems, ...appItems,
  ]
  const spaceName = spaceMeta?.name || spaceID

  return (
    <div className="flex h-[100dvh] bg-[var(--notation-bg)] text-[var(--notation-fg)] font-sans overflow-hidden selection:bg-[color:var(--notation-accent-30)]">
      {ctxMenu && <ContextMenu x={ctxMenu.x} y={ctxMenu.y} items={ctxMenu.items} onClose={() => setCtxMenu(null)} />}
      {themeOpen && <ThemePalette onClose={() => setThemeOpen(false)} />}
      {folderSyncOpen && syncSpace && (
        <FolderSyncPanel
          space={syncSpace}
          spaceID={spaceID}
          spaceName={spaceMeta?.name || spaceID}
          onClose={() => setFolderSyncOpen(false)}
          onSynced={(changedPaths) => {
            if (encryptedRef.current) {
              if (fsRef.current) setTree(fsToEntries(fsRef.current))
            } else {
              // The push wrote straight to the server — evict every stale body
              // the stale-while-revalidate cache would otherwise repaint.
              for (const p of changedPaths) clearCachedFile(contentKey(spaceID, p))
              refreshTree()
            }
            // Re-read the open file: its bytes may be exactly what just changed.
            setContentNonce(n => n + 1)
          }}
        />
      )}
      {convertDir && (
        <ConvertDialog
          spaceID={spaceID}
          direction={convertDir}
          handle={keyStore.get(spaceID)}
          onClose={() => setConvertDir(null)}
          onDone={(meta) => {
            setConvertDir(null)
            setErr(null)
            setSearchParams({}, { replace: true })
            setContent('')
            setEtag(null)
            setEditing(false)
            setHistoryMode(false)
            setTree([])
            setSpaceMeta(meta)
            // Encrypted → the EncryptedFS build effect (keyed on encrypted/unlocked)
            // loads the tree once the just-stored handle is seen. Plaintext → load
            // the server tree directly now that the gate has settled.
            if (!meta.encrypted) {
              api.getTree(spaceID).then(setTree).catch(e => setErr(String(e)))
            }
          }}
        />
      )}
      
      {/* Mobile backdrop: dim + tap-to-close the drawer. Only rendered on
         small viewports so desktop never sees it. */}
      {isMobile && sidebarOpen && (
        <div
          className="fixed inset-0 z-30 bg-[var(--notation-backdrop)] backdrop-blur-sm md:hidden"
          onClick={() => setSidebarOpen(false)}
          aria-label="Close sidebar"
        />
      )}

      <aside
        className={`surface-elevated flex flex-col bg-[var(--notation-bg-elevated)] border-r border-[var(--notation-border)]
          fixed inset-y-0 left-0 z-40 w-72
          md:static md:z-auto md:w-auto md:flex-shrink-0
          ${resizing ? '' : 'transition-transform md:transition-[width] duration-200 ease-in-out'}
          ${sidebarOpen ? 'translate-x-0' : '-translate-x-full md:translate-x-0'}
          ${!sidebarOpen ? 'md:border-r-0' : ''}`}
        style={{
          // Inline width is desktop-only — mobile uses the static w-72 class.
          width: isMobile ? undefined : (sidebarOpen ? sidebarWidth : 0),
        }}
      >
        <div
          className="h-full flex flex-col absolute top-0 left-0 w-full md:w-auto"
          style={{ width: isMobile ? undefined : sidebarWidth }}
        >
          {/* The Space: its name takes you back to all Spaces (the avatar turns
             into a back chevron on hover); the menu beside it holds the Space's
             tools and administration. */}
          <div className="h-12 mt-2 mx-2 flex items-center gap-1">
            <Link
              to="/admin"
              className="flex-1 min-w-0 h-full flex items-center px-2 hover:bg-[var(--notation-border)] transition-colors rounded-md group"
              title="Back to all Spaces"
            >
              <div className="flex items-center gap-2 text-[var(--notation-fg)] font-medium w-full min-w-0">
                <div className="w-5 h-5 flex-shrink-0 rounded bg-[var(--notation-bg-alt)] text-[var(--notation-fg)] dark:bg-[color:var(--notation-accent-20)] dark:text-[color:var(--notation-accent-text)] flex items-center justify-center font-bold text-xs uppercase relative">
                  <span className="group-hover:opacity-0 transition-opacity">{spaceName.charAt(0)}</span>
                  <ChevronLeft size={12} className="absolute inset-0 m-auto opacity-0 group-hover:opacity-100 transition-opacity" />
                </div>
                <span className="truncate">{spaceName}</span>
              </div>
            </Link>
            <ActionMenu
              sections={spaceMenuSections}
              label="Space menu"
              title={spaceName}
              icon={<MoreHorizontal size={18} />}
              isMobile={isMobile}
            />
          </div>

          <div className="px-3 mt-3 mb-2">
            <SidebarTabs
              active={sidebarTab}
              onPick={setSidebarTab}
              badges={{
                comments: visibleAllComments.length,
                bookmarks: bookmarks.length,
              }}
              wide={(isMobile ? 288 : sidebarWidth) >= 320}
            />
          </div>

          <div ref={sidebarScrollRef} className="flex-1 overflow-y-auto px-2 pb-4 no-scrollbar">
            {sidebarTab === 'files' && (
              <FileTree
                entries={tree}
                current={file}
                onSelect={selectFile}
                onPrefetch={warmFile}
                onContextMenu={handleFileContextMenu}
                onBackgroundContextMenu={handleTreeBackgroundContextMenu}
                onMove={movePathToDir}
                onExternalDrop={uploadInto}
                collapseStorageKey={`notation_tree_collapsed_${spaceID}`}
                // Encrypted spaces persist the collapsed map by opaque nodeId —
                // a cleartext folder path in localStorage would hand a stolen
                // browser profile the very structure the encryption hides.
                pathCodec={encPathCodec}
                pathCodecReady={fsReady}
                newPaths={newPaths}
                onMarkAllSeen={markAllSeen}
              />
            )}
            
            {sidebarTab === 'bookmarks' && (
              <div className="flex flex-col gap-0.5">
                {bookmarks.length === 0 ? (
                  <p className="text-xs text-[var(--notation-fg-muted)] p-2 italic">No favorites yet.</p>
                ) : (
                  bookmarks.map(b => (
                    <button
                      key={b}
                      onClick={() => selectFile(b)}
                      onContextMenu={(e) => handleBookmarkContextMenu(e, b)}
                      className={`flex items-center gap-2 w-full text-left py-1.5 px-2 rounded-md transition-colors ${file === b ? 'bg-[var(--notation-border)] text-[var(--notation-fg)] font-medium' : 'text-[var(--notation-fg-muted)] hover:bg-[var(--notation-bg-alt)]/50 hover:text-[var(--notation-fg)] dark:text-[var(--notation-fg-muted)] hover:bg-[var(--notation-bg-alt)]/50 hover:text-[var(--notation-fg)]'}`}
                    >
                      <FileText size={14} className="opacity-70" />
                      <span className="truncate">{b.replace(/\.md$/i, '')}</span>
                    </button>
                  ))
                )}
              </div>
            )}
            {sidebarTab === 'comments' && (
              <AllCommentsPanel
                spaceID={spaceID}
                currentFile={file}
                onSelectFile={(p, commentID) => {
                  selectFile(p)
                  // Jump to the passage itself; the sidebar column stays as the
                  // user left it (opening it uninvited hijacks the layout).
                  if (commentID) setSelectedCommentId(commentID)
                }}
                refreshKey={allCommentsRefresh}
                // Encrypted spaces have no server comments — feed the op-log's
                // client-side list + a client delete handler instead.
                items={encrypted ? visibleAllComments : undefined}
                filter={commentFilter}
                onFilterChange={setCommentFilterPref}
                onDeleteComment={encrypted ? handleDeleteComment : undefined}
                existingPaths={existingPaths}
                opaqueDirs={formFolders}
                resolveTargets={resolveCommentTargets}
                onRelocate={relocateCommentThread}
              />
            )}
            {!encrypted && sidebarTab === 'shares' && <SharePanel spaceID={spaceID} />}
            {!encrypted && sidebarTab === 'mcp' && <MCPPanel spaceID={spaceID} />}
            {!encrypted && sidebarTab === 'history' && <HistoryPanel spaceID={spaceID} />}
            {!encrypted && sidebarTab === 'audit' && <AuditPanel spaceID={spaceID} />}
          </div>

          <div className="p-2 border-t border-[var(--notation-border)] flex gap-1 items-center">
            <button
              onClick={onNewFile}
              className="flex-1 min-w-0 flex items-center justify-center gap-2 px-3 py-2 text-[var(--notation-fg-muted)] hover:text-[var(--notation-fg)] hover:bg-[var(--notation-bg-alt)]/50 rounded-md transition-colors text-sm font-medium"
            >
              <Plus size={16} className="flex-shrink-0" /> <span className="truncate">New Page</span>
            </button>
            <button
              onClick={() => createFolderIn('')}
              title="New folder"
              aria-label="New folder"
              className="p-1.5 rounded-md text-[var(--notation-fg-muted)] hover:text-[var(--notation-fg)] hover:bg-[var(--notation-bg-alt)] transition-colors"
            >
              <FolderPlus size={16} />
            </button>
            <button
              onClick={() => uploadInputRef.current?.click()}
              title="Upload files (or drag and drop anywhere)"
              aria-label="Upload files"
              className="p-1.5 rounded-md text-[var(--notation-fg-muted)] hover:text-[var(--notation-fg)] hover:bg-[var(--notation-bg-alt)] transition-colors"
            >
              <Upload size={16} />
            </button>
            <input
              ref={uploadInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={async e => {
                await uploadFiles(Array.from(e.target.files ?? []))
                e.target.value = ''
              }}
            />
            <input
              ref={folderUploadInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={async e => {
                const files = e.target.files
                if (files && files.length > 0) await uploadInto(files, folderUploadDirRef.current)
                e.target.value = ''
              }}
            />
          </div>
        </div>

        {/* Drag handle for resizing the sidebar. Hidden when the sidebar is
            collapsed AND on mobile (drawer width is fixed there). A 6px hit
            area with a thinner visible indicator on hover keeps it
            discoverable without intruding on the layout. */}
        {sidebarOpen && !isMobile && (
          <div
            onMouseDown={startResize}
            className="absolute top-0 right-0 h-full w-1.5 -mr-0.5 cursor-col-resize group z-20 hidden md:block"
            title="Drag to resize"
          >
            <div className="h-full w-px ml-auto bg-transparent group-hover:bg-[var(--notation-bg-alt)] dark:group-hover:bg-[var(--notation-bg-alt)] transition-colors" />
          </div>
        )}
      </aside>

      <main
        className="flex-1 flex flex-col min-w-0 bg-[var(--notation-bg)] relative"
        onDragEnter={e => {
          if (e.dataTransfer.types.includes('Files')) setDragOver(true)
        }}
        onDragOver={e => {
          if (e.dataTransfer.types.includes('Files')) {
            e.preventDefault()
            e.dataTransfer.dropEffect = 'copy'
          }
        }}
        onDragLeave={e => {
          // Only clear when leaving the main container itself, not on bubbling from children.
          if (e.currentTarget === e.target) setDragOver(false)
        }}
        onDrop={handleDrop}
      >
        {dragOver && (
          <div className="absolute inset-0 z-30 bg-[color:var(--notation-accent-10)] dark:bg-[color:var(--notation-accent-15)] border-4 border-dashed border-[color:var(--notation-accent)] flex items-center justify-center pointer-events-none">
            <div className="bg-[var(--notation-bg-alt)] rounded-lg px-6 py-4 shadow-xl flex items-center gap-3">
              <Upload size={24} className="text-[var(--notation-fg)] dark:text-[color:var(--notation-accent-text)]" />
              <div>
                <div className="text-[var(--notation-fg)] font-semibold">Drop to upload</div>
                <div className="text-xs text-[var(--notation-fg-muted)]">Files land in this Space's root</div>
              </div>
            </div>
          </div>
        )}
        {uploadStatus && (
          <div className="absolute top-3 right-3 z-30 bg-[var(--notation-accent)] text-[var(--notation-fg-on-accent)] px-3 py-1.5 text-xs font-medium rounded-md shadow-lg animate-in slide-in-from-top-2 duration-200">
            {uploadStatus}
          </div>
        )}
        <header ref={headerRef} className={`h-12 flex justify-between items-center px-4 flex-shrink-0 z-10 sticky top-0 backdrop-blur-sm ${
          headerStyle === 'chrome'
            ? 'surface-elevated bg-[color:var(--notation-bg-elevated)]/90 border-b border-[var(--notation-border)]'
            : 'bg-[color:var(--notation-bg)]/90'
        }`}>
          <div className="flex items-center gap-2 overflow-hidden">
            {/* Single always-visible toggle for the left sidebar. The previous
                "hover to reveal" close button was undiscoverable; one explicit
                button at the start of the header reads better and works the
                same on desktop + mobile (drawer mode). */}
            <button
              onClick={() => setSidebarOpen(v => !v)}
              className={
                'p-1.5 mr-1 rounded-md transition-colors flex-shrink-0 ' +
                (sidebarOpen
                  ? 'text-[var(--notation-fg)] hover:bg-[var(--notation-border)]'
                  : 'text-[var(--notation-fg-muted)] hover:bg-[var(--notation-border)]')
              }
              title={sidebarOpen ? 'Hide sidebar (Cmd/Ctrl+\\)' : 'Show sidebar (Cmd/Ctrl+\\)'}
              aria-pressed={sidebarOpen}
            >
              <PanelLeft size={18} />
            </button>

            {encrypted && (
              <span
                className="flex-shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-[color:var(--notation-accent-15)] text-[color:var(--notation-accent-text)] text-[11px] font-semibold"
                title="Zero-knowledge encrypted space — content is decrypted only in your browser"
              >
                <Lock size={11} /> Encrypted
              </span>
            )}

            {file && (
              <div className="flex items-center text-sm text-[var(--notation-fg-muted)] min-w-0">
                <Link to="/admin" className="hover:text-[var(--notation-fg)] hover:underline truncate max-w-[120px] flex-shrink-0 hidden sm:inline" title="Back to all Spaces">{spaceName}</Link>
                {pathParts.map((part, i) => {
                  const isLast = i === pathParts.length - 1
                  const label = stripMdExt(part)
                  // A folder segment jumps to the first page inside it; the last
                  // segment is the open page itself (no-op).
                  const folderPrefix = pathParts.slice(0, i + 1).join('/') + '/'
                  const firstInFolder = isLast ? null : allFiles.find(p => p.startsWith(folderPrefix))
                  return (
                    <span key={i} className="flex items-center min-w-0">
                      <span className={`mx-1.5 text-[var(--notation-fg-muted)] flex-shrink-0 ${i === 0 ? 'hidden sm:inline' : ''}`}>/</span>
                      {firstInFolder ? (
                        <button
                          onClick={() => selectFile(firstInFolder)}
                          title={label}
                          className="hover:text-[var(--notation-fg)] hover:underline cursor-pointer truncate max-w-[150px]"
                        >
                          {label}
                        </button>
                      ) : (
                        <span
                          title={label}
                          className={`${isLast ? 'text-[var(--notation-fg)] font-medium' : ''} truncate max-w-[150px]`}
                        >
                          {label}
                        </span>
                      )}
                    </span>
                  )
                })}
              </div>
            )}
          </div>

          <div className="flex items-center gap-1 flex-shrink-0">
            {inlineHeader.map(act => <HeaderActionBtn key={act.key} action={act} />)}
            <ActionMenu
              sections={moreSections}
              label="More"
              title="More"
              icon={<MoreHorizontal size={18} />}
              isMobile={isMobile}
            />
            {editVisible && (
              <button
                onClick={() => { if (!confirmDiscardEdits()) return; setEditing(v => !v) }}
                title={editing ? 'Done — back to reading' : 'Edit this page'}
                aria-label={editing ? 'Done editing' : 'Edit'}
                className={`ml-1 px-2.5 py-1.5 text-sm font-medium rounded-md transition-colors flex items-center gap-1.5 ${editing ? 'bg-[color:var(--notation-accent)] text-[var(--notation-fg-on-accent,#fff)] hover:opacity-90' : 'border border-[var(--notation-border)] text-[var(--notation-fg)] hover:bg-[var(--notation-bg-alt)]'}`}
              >
                {editing ? <Eye size={16} /> : <Edit3 size={16} />}
                {!isMobile && <span>{editing ? 'Done' : 'Edit'}</span>}
              </button>
            )}
            {/* A markdown page that isn't UTF-8 has no text-view badge to say
                why Edit is missing — say it here. (Other text files show the
                same note in their own toolbar.) */}
            {!editVisible && isMarkdownFile(file) && fileEncoding !== 'utf-8' && !historyMode && !isForm && (
              <span
                className="ml-1 px-1.5 py-0.5 text-[11px] rounded border border-[var(--notation-border)] text-[var(--notation-fg-muted)] whitespace-nowrap"
                title="This page is not UTF-8. It is shown decoded, but can't be edited here because saving would re-encode it."
              >
                {encodingLabel(fileEncoding)} · read-only
              </span>
            )}
          </div>
        </header>

        {/* Resume/abort banner for a conversion that was left in-flight (e.g. the
            tab was closed mid-convert). Detecting the marker and offering an
            abort keeps the user from getting stuck; the original mode is intact. */}
        {spaceMeta?.converting && !convertDir && (
          <div className="flex items-center justify-between gap-3 px-4 py-2 bg-[color:var(--notation-warning)]/15 border-b border-[color:var(--notation-warning)] text-sm">
            <span className="flex items-center gap-2 text-[var(--notation-fg)]">
              <Lock size={14} className="text-[var(--notation-warning)]" />
              A {spaceMeta.converting === 'to-encrypted' ? 'to-encrypted' : 'to-plaintext'} conversion was interrupted. Resume to finish it, or abort to revert.
            </span>
            <div className="flex items-center gap-2 flex-shrink-0">
              <button
                onClick={async () => {
                  try {
                    const meta = await api.finalizeConvert(spaceID)
                    setSpaceMeta(meta)
                    if (!meta.encrypted) api.getTree(spaceID).then(setTree).catch(e => setErr(String(e)))
                  } catch (e) { setErr(String(e)) }
                }}
                className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-[var(--notation-accent)] text-[var(--notation-fg-on-accent)] hover:opacity-90 transition-colors"
              >
                Resume
              </button>
              <button
                onClick={async () => {
                  try {
                    const meta = await api.abortConvert(spaceID)
                    setSpaceMeta(meta)
                    if (!meta.encrypted) api.getTree(spaceID).then(setTree).catch(e => setErr(String(e)))
                  } catch (e) { setErr(String(e)) }
                }}
                className="flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-semibold bg-[var(--notation-bg-alt)] border border-[var(--notation-border)] text-[var(--notation-fg)] hover:bg-[var(--notation-border)] transition-colors"
              >
                <XIcon size={13} /> Abort
              </button>
            </div>
          </div>
        )}

        <div className="flex-1 flex overflow-hidden">
          <div ref={mainScrollRef} className="flex-1 overflow-y-auto relative no-scrollbar">
            {err && <div className="absolute top-0 left-0 right-0 p-3 bg-[var(--notation-danger)]/10 dark:bg-[var(--notation-danger)]/50 text-[var(--notation-danger)] dark:text-[var(--notation-danger)] text-sm border-b border-[var(--notation-danger)] dark:border-[var(--notation-danger)]/50 z-20 flex justify-between items-center">
               {err}
               <button onClick={() => setErr(null)} className="text-[var(--notation-danger)] hover:text-[var(--notation-danger)] dark:hover:text-[var(--notation-danger)]">&times;</button>
            </div>}
            
            {file && historyMode ? (
              <HistoryView
                spaceID={spaceID}
                path={file}
                theme={theme}
                onClose={() => setHistoryMode(false)}
                onRestored={() => {
                  // Refresh content + tree after a restore.
                  if (isTextFile(file)) {
                    api.readFile(spaceID, file).then(res => {
                      setCachedFile(contentKey(spaceID, file), res.content, res.etag, res.encoding)
                      setContent(res.content)
                      setEtag(res.etag)
                      setFileEncoding(res.encoding)
                    }).catch(e => setErr(String(e)))
                  }
                  refreshTree()
                }}
              />
            ) : file && isForm ? (
              <div className="absolute inset-0 flex flex-col animate-in fade-in duration-300">
                {formData ? (
                  <FormView
                    data={formData}
                    onSubmit={async (values) => {
                      await api.submitForm(spaceID, file, values)
                      const fresh = await api.getForm(spaceID, file)
                      setFormData(fresh)
                      refreshTree()
                    }}
                    onUpdate={async (entryID, values) => {
                      await api.updateForm(spaceID, file, entryID, values)
                      setFormData(await api.getForm(spaceID, file))
                    }}
                    onDelete={async (entryID) => {
                      await api.deleteFormEntry(spaceID, file, entryID)
                      setFormData(await api.getForm(spaceID, file))
                      refreshTree()
                    }}
                    uploadImage={(blob) => api.uploadFormImage(spaceID, file, blob)}
                    imageURL={(path) => api.fileURL(spaceID, path)}
                    onEditTemplate={() => setFileParam(`${file}/_form.md`)}
                  />
                ) : (
                  <div className="flex-1 flex items-center justify-center text-[var(--notation-fg-muted)] text-sm">Loading form…</div>
                )}
              </div>
            ) : file ? (
              // In edit mode the editor manages its own scroll, so the wrapper
              // must give it a definite height — otherwise Monaco's `height: 100%`
              // collapses to zero and the text is invisible. In read mode we
              // want the natural-flow content with bottom padding instead.
              <div
                className={
                  editing || !isMarkdownFile(file)
                    ? 'absolute inset-0 flex flex-col animate-in fade-in duration-300'
                    : 'pb-32 animate-in fade-in duration-300'
                }
              >
                {!editing && isMarkdownFile(file) && !content.startsWith('# ') && (
                   <div className="max-w-3xl mx-auto px-8 pt-12 pb-4">
                      <h1 className="text-4xl font-bold text-[var(--notation-fg)] tracking-tight">{displayTitle}</h1>
                   </div>
                )}

                {editing ? (
                  <Suspense
                    fallback={
                      <div className="flex-1 flex items-center justify-center text-[var(--notation-fg-muted)] text-sm">
                        Loading editor…
                      </div>
                    }
                  >
                    <Editor
                      spaceID={spaceID}
                      path={file}
                      initial={detectedHere ? detectedHere.content : content}
                      etag={detectedHere ? detectedHere.etag : etag}
                      theme={theme}
                      allFiles={allFiles}
                      // Encrypted spaces persist through EncryptedFS; plaintext
                      // spaces keep the default api.writeFile path untouched.
                      saveFile={encrypted ? async (c) => {
                        const fs = fsRef.current
                        if (!fs) throw new Error('space is locked')
                        await fs.write(file, utf8Encode(c))
                        // Content overwrite reuses the path, so the tree-change
                        // effect won't necessarily see a structural diff — drop
                        // this path's cached text explicitly so a re-search
                        // reflects the just-saved body, never a stale one.
                        searchIndexRef.current?.invalidate(file)
                        await fs.sync()
                        return { etag: null }
                      } : undefined}
                      readFileText={encrypted ? async (p) => {
                        const fs = fsRef.current
                        if (!fs) return ''
                        return utf8Decode(await fs.read(p))
                      } : undefined}
                      onSaved={(c, newEtag) => {
                        // Keep the cache in step with the save so navigating away
                        // and back paints the just-saved text, not a stale body.
                        if (detectedHere) {
                          setDetected({ path: file, content: c, etag: newEtag })
                        } else {
                          if (!encrypted) setCachedFile(contentKey(spaceID, file), c, newEtag)
                          setContent(c)
                          setEtag(newEtag)
                        }
                        refreshTree()
                        // Drop back to read mode after a successful save — the
                        // user can re-enter edit via the Eye/Edit toggle in
                        // the header.
                        setEditing(false)
                      }}
                      onCommentRequest={(selectedText) => {
                        setShowComments(true)
                        setPendingComment(`> ${selectedText.split('\n').join('\n> ')}\n\n`)
                      }}
                      onDirtyChange={setEditorDirty}
                    />
                  </Suspense>
                ) : (
                  <div className={isMarkdownFile(file) ? (content.startsWith('# ') ? 'pt-8' : 'pt-0') : 'flex-1 flex flex-col min-h-0'}>
                    {isMarkdownFile(file) ? (
                      <MarkdownView
                        content={content}
                        theme={theme}
                        comments={comments}
                        activeCommentID={activeCommentId}
                        focusCommentID={selectedCommentId}
                        onHoverMark={setHoveredCommentId}
                        // Clicking a passage pins its bubble in the document —
                        // deliberately WITHOUT forcing the sidebar column open.
                        onSelectAnchor={setSelectedCommentId}
                        onReplyToComment={(parentID, text) => handleAddComment(text, { parentID })}
                        onNewAnchorComment={onNewAnchorComment}
                        onNewReaction={handleAddReaction}
                        files={allFilesAny}
                        currentFile={file}
                        navFiles={allFiles}
                        onNavigate={selectFile}
                        onPrefetch={warmFile}
                        // Encrypted: in-document links address by opaque nodeId
                        // (?n=) so a resolved wiki/relative link never carries a
                        // cleartext path in the URL / access logs.
                        fileSearch={encrypted
                          ? (p) => fileSearchString(true, p, (x) => fsRef.current?.idAt(x))
                          : undefined}
                      />
                    ) : encrypted && rendersFromBytes(file) ? (
                      // Zero-knowledge space: the server /file endpoint 409s
                      // (ciphertext only), so decrypt through the EncryptedFS and
                      // feed the viewer a blob: object URL / raw bytes. Until the
                      // FS is built we show a brief "Decrypting…" placeholder.
                      fsReady && fsRef.current ? (
                        <EncryptedFileView fs={fsRef.current} spaceID={spaceID} path={file} theme={theme} onTextDetected={setDetected} />
                      ) : (
                        <div className="flex-1 flex items-center justify-center text-[var(--notation-fg-muted)] text-sm">
                          Decrypting…
                        </div>
                      )
                    ) : (
                      <FileViewer
                        spaceID={spaceID}
                        path={file}
                        content={content}
                        theme={theme}
                        encoding={fileEncoding}
                        onTextDetected={setDetected}
                        // Encrypted text is decoded client-side; the server file
                        // URL only ever returns ciphertext (409), so the text
                        // view must not link to it.
                        urlFor={encrypted ? () => '' : undefined}
                      />
                    )}
                  </div>
                )}
              </div>
            ) : (
              <div className="h-full flex flex-col items-center justify-center text-[var(--notation-fg-muted)] p-8">
                <FileText size={48} className="mb-4 opacity-20 dark:opacity-10" />
                <p className="text-lg">Select a page to start writing</p>
                <button onClick={onNewFile} className="mt-4 px-4 py-2 bg-[var(--notation-bg-alt)] text-[var(--notation-fg)] dark:bg-[color:var(--notation-accent-10)] dark:text-[color:var(--notation-accent-text)] hover:bg-[var(--notation-bg-alt)] dark:hover:bg-[color:var(--notation-accent-20)] font-medium rounded-md transition-colors">
                  Create Page
                </button>
              </div>
            )}
          </div>

          {showOutline && file && !editing && isMarkdownFile(file) && (
            <div className="surface-elevated w-[240px] border-l border-[var(--notation-border)] bg-[var(--notation-bg-elevated)] flex flex-col flex-shrink-0 animate-in slide-in-from-right-4 duration-200 overflow-y-auto">
              <Outline content={content} />
              {/* Backlinks: plaintext hits the server search index; encrypted
                  resolves [[wiki-links]] over the decrypted corpus client-side. */}
              <BacklinksPanel
                spaceID={spaceID}
                path={file}
                onSelect={selectFile}
                compute={encrypted ? backlinksCompute : undefined}
              />
            </div>
          )}

          {showComments && file && !isForm && (
            <div id="comments-panel" className="surface-elevated w-[320px] border-l border-[var(--notation-border)] bg-[var(--notation-bg-elevated)] flex flex-col flex-shrink-0 animate-in slide-in-from-right-8 duration-200 shadow-xl">
              <div className="p-3 border-b border-[var(--notation-border)] flex justify-between items-center bg-[var(--notation-bg-elevated)]">
                 <h3 className="font-semibold text-sm text-[var(--notation-fg)] flex items-center gap-2">
                    <MessageSquare size={16} /> Comments
                 </h3>
                 <button onClick={() => { setShowComments(false); setPendingAnchor(null); setPendingComment('') }} className="text-[var(--notation-fg-muted)] hover:text-[var(--notation-fg)] dark:text-[var(--notation-fg-muted)] hover:text-[var(--notation-fg)]">&times;</button>
              </div>
              {pendingAnchor && (
                <div className="px-3 py-2 bg-[var(--notation-warning)] dark:bg-[var(--notation-warning)]/30 border-b border-[var(--notation-warning)] dark:border-[var(--notation-warning)]/50 text-xs">
                  <div className="text-[var(--notation-warning)] dark:text-[var(--notation-warning)] font-semibold mb-1">Anchoring to selection</div>
                  <div className="text-[var(--notation-warning)] dark:text-[var(--notation-warning)]/80 italic line-clamp-2">“{pendingAnchor.quote}”</div>
                  <button
                    onClick={() => { setPendingAnchor(null); setPendingComment('') }}
                    className="mt-1 text-[var(--notation-warning)] dark:text-[var(--notation-warning)] hover:underline"
                  >
                    drop anchor
                  </button>
                </div>
              )}
              <div className="flex-1 overflow-y-auto bg-[var(--notation-bg-elevated)] bg-[var(--notation-bg-elevated)]/50">
                 <CommentThread
                   comments={visibleComments}
                   filter={commentFilter}
                   onFilterChange={setCommentFilterPref}
                   canAdd={true}
                   initialText={pendingComment}
                   activeID={activeCommentId}
                   onHoverComment={setHoveredCommentId}
                   onSelectComment={setSelectedCommentId}
                   onAdd={async (text, opts) => {
                     await handleAddComment(text, opts)
                     setPendingComment('')
                   }}
                   onDelete={handleDeleteComment}
                 />
              </div>
            </div>
          )}

          {showChat && aiEnabled && aiSpace && (
            <Suspense fallback={<div className="w-[420px] border-l border-[var(--notation-border)] bg-[var(--notation-bg-elevated)] flex-shrink-0" />}>
              <ChatPanel
                key={`${spaceID}:${encrypted ? 'enc' : 'plain'}`}
                spaceID={spaceID}
                spaceName={spaceMeta?.name || spaceID}
                encrypted={encrypted}
                space={aiSpace}
                keyHandle={encrypted ? keyStore.get(spaceID) ?? null : null}
                openPage={isForm ? '' : file}
                files={allFilesAny}
                isMobile={isMobile}
                onNavigate={aiNavigate}
                onOpenPage={aiOpenPage}
                onChanged={onAIChanged}
                onMoved={onAIMoved}
                onRemoved={onAIRemoved}
                writeGuard={aiWriteGuard}
                onClose={() => setShowChat(false)}
              />
            </Suspense>
          )}
        </div>
      </main>

      <CommandPalette
        open={paletteOpen}
        files={allFiles}
        actions={paletteActions}
        onClose={() => setPaletteOpen(false)}
        onSelect={(p) => selectFile(p)}
      />
      {/* Full-text search. Plaintext spaces hit the server /search endpoint;
          encrypted spaces search the already-decrypted corpus entirely in the
          browser via the client index (the server can't read the ciphertext).
          Page titles are matched against the file list in the browser either
          way — the tree is plaintext here even when the Space is encrypted. */}
      <SearchPanel
        open={searchOpen}
        files={allFilesAny}
        onClose={() => setSearchOpen(false)}
        onSelect={(p, opts) => {
          // Carry the query into the URL so the viewer can highlight and
          // scroll to the first match once the file content loads. Encrypted
          // spaces address the file by opaque nodeId (?n=) instead of a path.
          const next: Record<string, string> = fileParams(encryptedRef.current, p, (x) => fsRef.current?.idAt(x))
          if (opts?.query) next.q = opts.query
          setSearchParams(next)
          if (isMobile) setSidebarOpen(false)
        }}
        onSearch={(q) =>
          encrypted
            ? searchIndexRef.current?.search(q) ?? Promise.resolve([])
            : api.searchSpace(spaceID, q)
        }
      />
      <HelpPanel open={helpOpen} onClose={() => setHelpOpen(false)} scope="admin" />
      {readAloud && (
        <ReadAloudBar
          navFiles={allFiles}
          currentFile={file}
          content={content}
          onNavigate={selectFile}
          storageKey={`notation_readpos_${spaceID}`}
          onClose={() => setReadAloud(false)}
          // Encrypted spaces keep the on-device browser voice but never send
          // text to the server "studio" voice endpoint.
          serverVoices={encrypted ? [] : ttsVoices}
          ttsURL={ttsURL}
          // Encrypted: persist the saved reading position by nodeId, not a path.
          posCodec={encPathCodec}
        />
      )}
      {!encrypted && ttsVoices && ttsVoices.length > 0 && (
        <PrepareAudioPanel
          key={prepareAudioOpen ? 'audio-open' : 'audio-closed'}
          open={prepareAudioOpen}
          spaceID={spaceID}
          tree={tree}
          voices={ttsVoices}
          onClose={() => setPrepareAudioOpen(false)}
        />
      )}
    </div>
  )
}

// Depth-first lookup of the tree entry at a given path (form folders are in the
// tree with their children omitted, so this still finds them).
function findTreeEntry(entries: api.Entry[], path: string): api.Entry | null {
  if (!path) return null
  for (const e of entries) {
    if (e.path === path) return e
    if (e.is_dir && e.children) {
      const hit = findTreeEntry(e.children, path)
      if (hit) return hit
    }
  }
  return null
}
