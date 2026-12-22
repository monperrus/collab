#!/usr/bin/env node
import WebSocket from 'ws'
import { HocuspocusProvider } from '@hocuspocus/provider'
import * as Y from 'yjs'
import chokidar from 'chokidar'
import { randomBytes } from 'crypto'
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync } from 'fs'
import { basename, dirname, join, relative, resolve } from 'path'
import { openAppWindow } from './app-window.js'
import { mergeExternalEdits, setText } from './merge.js'
import { SecureSession, newKey } from './secure.js'

const argv = process.argv.slice(2)

if (argv[0] === '--help' || argv[0] === '-h') {
  console.log(`Usage: gakoy-collab [folder|file] [relay-url] [options]

Share a local folder for real-time collaborative browser editing.

Arguments:
  folder       Folder to share (default: current directory)
  file         File to edit: shares its folder and opens the editor on that
               file alone, without the file explorer
  relay-url    WebSocket URL of a compatible relay
               (default: wss://collab.gakoy.com)

Options:
  --no-window  Only print the editor URL, do not open a desktop window
  --no-e2ee    Do not encrypt: the relay can read the shared files. Only for
               a relay too old to support end-to-end encryption`)
  process.exit(0)
}

const OPEN_WINDOW = !argv.includes('--no-window')
const E2EE = !argv.includes('--no-e2ee')
const args = argv.filter(arg => arg !== '--no-window' && arg !== '--no-e2ee')

if (args.length > 2) {
  console.error('Usage: gakoy-collab [folder|file] [relay-url] [--no-window] [--no-e2ee]')
  process.exit(1)
}

// A file argument shares the folder holding it and opens the editor on it.
const TARGET = resolve(args[0] || '.')
const FILE = isFile(TARGET) ? basename(TARGET) : null
const FOLDER = FILE ? dirname(TARGET) : TARGET
const RELAY_WS = (args[1] || 'wss://collab.gakoy.com').replace(/\/$/, '')
const RELAY_HTTP = RELAY_WS.replace(/^wss:\/\//, 'https://').replace(/^ws:\/\//, 'http://')
const TOKEN = randomBytes(16).toString('hex')

// The key and the file name go in the fragment, which never reaches the relay.
const KEY = E2EE ? newKey() : null
const FILE_PARAM = FILE ? `&file=${encodeURIComponent(FILE)}` : ''

const EDITOR_URL = `${RELAY_HTTP}/?token=${TOKEN}` +
  (E2EE ? `#key=${KEY}` : '') + FILE_PARAM

console.log(`Watching : ${FOLDER}`)
console.log(`Editor   : ${EDITOR_URL}`)
if (!E2EE) console.log('Warning  : not end-to-end encrypted, the relay can read the shared files')

// The URL stays printed so it can be shared with collaborators; the window is
// for the local user, who wants an application, not a tab.
if (OPEN_WINDOW && !openAppWindow(EDITOR_URL, `collab: ${TARGET}`)) {
  console.log('Window   : none available, open the URL above manually')
}

// ── Helpers ────────────────────────────────────────────────────────────────

function isFile(path) {
  try { return statSync(path).isFile() } catch { return false }
}

function getFileTree(dir, base = dir) {
  try {
    return readdirSync(dir)
      .sort()
      .flatMap(name => {
        const full = join(dir, name)
        if (isIgnored(full)) return []
        const rel = relative(base, full)
        try {
          const stat = statSync(full)
          if (stat.isDirectory()) {
            return [{ type: 'dir', name, path: rel, children: getFileTree(full, base) }]
          }
          return [{ type: 'file', name, path: rel }]
        } catch { return [] }
      })
  } catch { return [] }
}

// `isIgnored` judges one path; a document name is a whole chain of them, and a
// file is shareable only if every directory leading to it is.
function isIgnoredPath(filePath) {
  let path = FOLDER
  for (const segment of relative(FOLDER, filePath).split(/[\\/]/)) {
    path = join(path, segment)
    if (isIgnored(path)) return true
  }
  return false
}

function debounce(fn, ms) {
  let t
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms) }
}

// ── Per-file HocuspocusProvider connections to the relay ──────────────────

const openConnections = new Map()

// filePath -> content of the file as we last saw it, i.e. what we last wrote or
// last read from disk. It is the common ancestor used to detect and merge the
// edits made by the agent between two of our own writes.
const lastSeen = new Map()

function logMerge(docName, outcome) {
  if (outcome === 'merged') console.log('[merge]', docName, 'merged edits made on disk')
  if (outcome === 'conflict') console.warn('[merge]', docName, 'same region edited on both sides, kept the version on disk')
}

// Pull the edits made on disk into the shared document. Returns false when the
// file could not be read.
function ingestFromDisk(docName, conn) {
  let disk
  try { disk = readFileSync(conn.filePath, 'utf-8') } catch (e) {
    console.error('[read]', docName, e.message)
    return false
  }
  if (disk === lastSeen.get(conn.filePath)) return true // our own write coming back

  const ytext = conn.ydoc.getText('content')
  logMerge(docName, mergeExternalEdits(conn.ydoc, ytext, lastSeen.get(conn.filePath), disk))
  lastSeen.set(conn.filePath, disk)
  return true
}

// chokidar merges changes that follow each other within a few milliseconds and
// reports the first one only, so an edit landing right after one of our writes
// would go unnoticed until the next one. Look again once things are quiet.
function ingestAgainLater(docName, conn) {
  clearTimeout(conn.recheck)
  conn.recheck = setTimeout(() => {
    if (existsSync(conn.filePath)) ingestFromDisk(docName, conn)
  }, 300)
}

function ensureConnected(docName) {
  if (!docName || openConnections.has(docName)) return

  // A document may name a file that does not exist yet: a collaborator — a
  // human in the editor, or a coding agent connected to the session — creates
  // a file by writing into its document. The file appears on disk as soon as
  // the document has content, so an accidental connection creates nothing.
  const filePath = join(FOLDER, docName)
  if (!filePath.startsWith(FOLDER + '/')) return
  if (isIgnoredPath(filePath)) return

  const ydoc = new Y.Doc()
  const ytext = ydoc.getText('content')
  let initialized = false

  // Never write blindly: the file may have been edited on disk since our last
  // write, either by the agent or by the user's editor, and the change event
  // may not have reached us yet. Re-read it, merge whatever is new into the
  // document, and write the merged result.
  const writeDebounced = debounce(() => {
    const conn = openConnections.get(docName)
    if (!conn) return
    // A file we cannot read is a file we must not overwrite.
    if (existsSync(filePath) && !ingestFromDisk(docName, conn)) return

    const content = ytext.toString()
    if (content === lastSeen.get(filePath)) return

    // Creating a file is a deliberate act, so an empty document is not one:
    // connecting to a document is enough to reach this point, and a session
    // must not litter the folder with empty files.
    const creating = !existsSync(filePath)
    if (creating && content === '') return

    try {
      if (creating) mkdirSync(dirname(filePath), { recursive: true })
      writeFileSync(filePath, content, 'utf-8')
      lastSeen.set(filePath, content)
      ingestAgainLater(docName, conn)
      if (creating) {
        console.log('[new]', docName)
        sendFiletree()
      }
    } catch (e) {
      console.error('[write]', docName, e.message)
    }
  }, 300)

  function start() {
    if (initialized) return
    initialized = true
    // The relay may still hold a document from an earlier session, older
    // than the file the agent has been editing meanwhile. Disk always wins
    // on connect: every document edit is written out within a fraction of a
    // second, so the file is never behind the relay.
    if (existsSync(filePath)) {
      try {
        const disk = readFileSync(filePath, 'utf-8')
        setText(ydoc, ytext, disk)
        lastSeen.set(filePath, disk)
      } catch (e) { console.error('[push]', docName, e.message) }
    }
    ytext.observe(() => writeDebounced())
    // The document may already carry content we have never seen — a peer
    // that wrote into it before we joined, which is exactly how a file gets
    // created. Observing is not enough for that, it happened before.
    writeDebounced()
    console.log('[open]', docName)
  }

  if (E2EE) {
    // This process is the only one holding the documents, so there is nothing
    // to wait for: the file is the document.
    openConnections.set(docName, { ydoc, filePath })
    start()
    secure.join(docName, ydoc)
    return
  }

  // Token namespaces the Hocuspocus document: relay sees "<token>/<docName>"
  const provider = new HocuspocusProvider({
    url: `${RELAY_WS}/${TOKEN}/${docName}`,
    name: `${TOKEN}/${docName}`,
    document: ydoc,
    WebSocketPolyfill: WebSocket,
    onSynced: start,
  })

  openConnections.set(docName, { ydoc, provider, filePath })
}

// ── Control plane: WebSocket to relay ─────────────────────────────────────

let secure = null

function connectSecure() {
  secure = new SecureSession({
    relay: RELAY_WS, token: TOKEN, key: KEY, role: 'watcher', WebSocketImpl: WebSocket,
    onOpen: ensureConnected,
    onStatus: up => {
      console.log(up ? '[ctrl] connected' : '[ctrl] reconnecting...')
      if (up) sendFiletree()
    },
    onRefused: status => {
      // 403 is how a relay without the encrypted endpoint answers. Falling back
      // to plain text on our own would let any relay switch the encryption off.
      if (status === 403 || status === 404) {
        console.error(`[ctrl] ${RELAY_WS} does not support end-to-end encryption: update the relay, or pass --no-e2ee to share without it`)
        process.exit(1)
      }
      console.log(`[ctrl] relay answered HTTP ${status}, retrying...`)
    },
  })
}

let ctrlWs = null
let pingTimer = null

function stopPing() {
  if (pingTimer) { clearInterval(pingTimer); pingTimer = null }
}

function startPing(ws) {
  stopPing()
  let alive = true
  pingTimer = setInterval(() => {
    if (!alive) {
      console.log('[ctrl] ping timeout, reconnecting...')
      stopPing()
      ws.terminate()
      return
    }
    alive = false
    try { ws.ping() } catch {}
  }, 20000)
  ws.on('pong', () => { alive = true })
}

function connectControl() {
  ctrlWs = new WebSocket(`${RELAY_WS}/__watcher__?token=${TOKEN}`)

  ctrlWs.on('open', () => {
    console.log('[ctrl] connected')
    startPing(ctrlWs)
    sendFiletree()
  })

  ctrlWs.on('message', raw => {
    try {
      const msg = JSON.parse(raw)
      if (msg.type === 'open') ensureConnected(msg.name)
    } catch {}
  })

  ctrlWs.on('close', () => {
    stopPing()
    console.log('[ctrl] reconnecting in 5s...')
    setTimeout(connectControl, 5000)
  })

  ctrlWs.on('error', () => {})
}

function sendFiletree() {
  if (E2EE) return secure?.sendTree(getFileTree(FOLDER))
  if (ctrlWs?.readyState === WebSocket.OPEN) {
    ctrlWs.send(JSON.stringify({ type: 'filetree', tree: getFileTree(FOLDER) }))
  }
}

// ── Local file watcher ────────────────────────────────────────────────────

// Ignore directories that cannot be usefully shared and the short-lived files
// produced by editors and build tools. In particular, watching every temporary
// file can exhaust Linux's inotify quota before chokidar has a chance to remove
// its watcher again.
function isIgnored(filePath) {
  const name = filePath.split(/[\\/]/).pop()
  return filePath !== FOLDER && (
    /(^|[\\/])(node_modules|\.git)([\\/]|$)/.test(filePath) ||
    name.startsWith('.') ||
    /(?:~|\.(?:sw[op]|tmp|temp|bak)|\.tmp\.[^\\/]+)$/i.test(name)
  )
}

let watcher
let pollingFallbackStarted = false

function startWatcher(usePolling = false) {
  watcher = chokidar
    .watch(FOLDER, {
      ignoreInitial: true,
      ignored: isIgnored,
      ignorePermissionErrors: true,
      usePolling,
    })
  .on('add', sendFiletree)
  .on('unlink', sendFiletree)
  .on('addDir', sendFiletree)
  .on('unlinkDir', sendFiletree)
  // Our own writes are recognised by their content, not by a time window: a
  // write from the agent landing right after one of ours must never be taken
  // for an echo and skipped, otherwise it is lost.
  .on('change', filePath => {
    const docName = relative(FOLDER, filePath)
    const conn = openConnections.get(docName)
    if (!conn) return
    ingestFromDisk(docName, conn)
    ingestAgainLater(docName, conn)
  })
  .on('error', error => {
    console.error('[watch]', error.message)
    if (error.code !== 'ENOSPC' || pollingFallbackStarted) return

    // The system-wide inotify limit is exhausted. Polling does not use
    // inotify, so it keeps the collaboration session alive without requiring
    // the user to change a kernel setting or restart other applications.
    pollingFallbackStarted = true
    console.warn('[watch] inotify limit reached; restarting with polling')
    watcher.close()
      .catch(closeError => console.error('[watch]', closeError.message))
      .finally(() => startWatcher(true))
  })
}

if (E2EE) connectSecure()
else connectControl()

startWatcher()

// The editor window may open the file before the relay knows this session, in
// which case nobody would ask us to share it: join its document right away.
if (FILE) ensureConnected(FILE)
