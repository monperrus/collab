// End-to-end encrypted session: the relay forwards sealed frames between the
// watcher and its peers and can read none of them.
//
// The key travels in the fragment of the editor URL (`#key=…`), which a browser
// never sends to a server. File names, the file tree, document updates and
// cursors are all inside the frames. What the relay still sees: the session
// token, and the time, size and origin of each frame.
//
// Frame:     12-byte random IV, then AES-256-GCM(message), session token as AAD.
// Message:   uint16 length, JSON header {t, d, …}, binary payload.
//   hello    somebody (re)connected: resend what the newcomer may lack
//   sv       state vector of document d; {n} asks the watcher for an answer
//   up       Yjs update of document d; {n} answers the `sv` with that number
//   aw       awareness (cursors) of document d
//   tree     file tree, from the watcher
//
// The watcher holds every open document for the whole session, so the relay
// stores nothing. Replayed, reordered or reflected frames are harmless: Yjs
// updates are idempotent. Dropped ones are repaired by the periodic sync.
//
// This file is shared by the CLI (monperrus/collab, the reference copy), the
// browser editor (monperrus/collab-relay) and the agent bridge
// (monperrus/agentknit-collab). Keep the copies identical.

import * as Y from 'yjs'
import {
  Awareness, applyAwarenessUpdate, encodeAwarenessUpdate, removeAwarenessStates,
} from 'y-protocols/awareness'

const IV_BYTES = 12
const SYNC_EVERY_MS = 15000
const SILENCE_MS = 40000
const encoder = new TextEncoder()
const decoder = new TextDecoder()

const toBase64Url = bytes =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

const fromBase64Url = text =>
  Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))

export function newKey() {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(32)))
}

// Seals and opens the frames of one session.
export function createBox(key, token) {
  const raw = fromBase64Url(key)
  if (raw.length !== 32) throw new Error('the session key must be 32 bytes')
  const imported = crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt'])
  const additionalData = encoder.encode(token)
  return {
    async seal(header, payload = new Uint8Array(0)) {
      const head = encoder.encode(JSON.stringify(header))
      const message = new Uint8Array(2 + head.length + payload.length)
      new DataView(message.buffer).setUint16(0, head.length)
      message.set(head, 2)
      message.set(payload, 2 + head.length)
      const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES))
      const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, await imported, message)
      const frame = new Uint8Array(IV_BYTES + sealed.byteLength)
      frame.set(iv)
      frame.set(new Uint8Array(sealed), IV_BYTES)
      return frame
    },
    // Throws when the frame was not sealed with this key for this session.
    async open(frame) {
      const iv = frame.subarray(0, IV_BYTES)
      const message = new Uint8Array(await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData }, await imported, frame.subarray(IV_BYTES)))
      const length = new DataView(message.buffer).getUint16(0)
      return { header: JSON.parse(decoder.decode(message.subarray(2, 2 + length))), payload: message.subarray(2 + length) }
    },
  }
}

// Options:
//   relay, token, key   the session
//   role                'watcher' (holds the documents) or 'peer'
//   WebSocketImpl       a WebSocket constructor (`ws` in Node)
//   onOpen(name)        watcher: a peer asks for a document we do not share yet
//   onTree(tree)        peer: the file tree arrived or changed
//   onStatus(connected) the connection to the relay came up or went down
//   onRefused(status)   the relay answered the connection with an HTTP error
export class SecureSession {
  constructor({
    relay, token, key, role = 'peer', WebSocketImpl = globalThis.WebSocket,
    onOpen = () => {}, onTree = () => {}, onStatus = () => {}, onRefused = () => {},
  }) {
    Object.assign(this, { role, WebSocketImpl, onOpen, onTree, onStatus, onRefused })
    this.url = `${relay}/__e2ee__?token=${encodeURIComponent(token)}&role=${role}`
    this.box = createBox(key, token)
    this.docs = new Map()
    this.pending = new Map() // sync number -> resolve
    this.counter = 0
    this.tree = null
    this.closed = false
    this.sending = Promise.resolve()
    this.receiving = Promise.resolve()
    this.timer = setInterval(() => this.#heartbeat(), SYNC_EVERY_MS)
    this.#connect()
  }

  get connected() { return this.ws?.readyState === 1 }

  // Share or join a document. `synced` resolves once the watcher has sent its
  // content; the watcher itself is synced from the start.
  join(name, ydoc) {
    const awareness = new Awareness(ydoc)
    const doc = { ydoc, awareness }
    this.docs.set(name, doc)
    ydoc.on('update', doc.onUpdate = (update, origin) => {
      if (origin !== this) this.#send({ t: 'up', d: name }, update)
    })
    awareness.on('update', doc.onAwareness = ({ added, updated, removed }, origin) => {
      if (origin !== this) this.#send({ t: 'aw', d: name }, encodeAwarenessUpdate(awareness, [...added, ...updated, ...removed]))
    })
    if (this.role === 'watcher') awareness.setLocalState(null)
    return { awareness, synced: this.role === 'watcher' ? Promise.resolve() : this.sync(name) }
  }

  leave(name) {
    const doc = this.docs.get(name)
    if (!doc) return
    removeAwarenessStates(doc.awareness, [doc.ydoc.clientID], 'leave')
    doc.ydoc.off('update', doc.onUpdate)
    doc.awareness.off('update', doc.onAwareness)
    doc.awareness.destroy()
    this.docs.delete(name)
  }

  // Exchange what each side lacks. Resolves when the watcher has answered,
  // hence after it has applied every update sent before this call.
  sync(name) {
    const n = `${this.docs.get(name).ydoc.clientID}-${++this.counter}`
    return new Promise(resolve => {
      this.pending.set(n, { name, resolve })
      this.#sendState(name, n)
    })
  }

  sendTree(tree) {
    this.tree = tree
    this.#send({ t: 'tree' }, encoder.encode(JSON.stringify(tree)))
  }

  close() {
    for (const name of [...this.docs.keys()]) this.leave(name)
    clearInterval(this.timer)
    // Let the farewell frames out first.
    return this.sending.then(() => { this.closed = true; this.ws?.close() })
  }

  #connect() {
    const ws = new this.WebSocketImpl(this.url)
    this.ws = ws
    ws.binaryType = 'arraybuffer'
    let refused = false
    ws.onopen = () => {
      this.lastHeard = Date.now()
      this.onStatus(true)
      this.#send({ t: 'hello' })
      this.#resync()
      if (this.tree) this.sendTree(this.tree)
    }
    ws.onmessage = ({ data }) => {
      if (typeof data === 'string') return
      this.lastHeard = Date.now()
      const frame = new Uint8Array(data)
      this.receiving = this.receiving.then(async () => {
        let message
        try { message = await this.box.open(frame) } catch { return } // not ours, or tampered with
        this.#receive(message)
      }).catch(e => console.error('[e2ee]', e.message))
    }
    ws.onerror = () => {}
    ws.onclose = () => {
      if (this.ws !== ws) return
      if (!refused) this.onStatus(false)
      if (!this.closed) setTimeout(() => { if (!this.closed) this.#connect() }, 1000)
    }
    // `ws` only: a browser does not tell why a connection failed.
    ws.on?.('unexpected-response', (request, response) => {
      refused = true
      request.destroy()
      this.onRefused(response.statusCode)
      ws.onclose()
    })
    ws.on?.('pong', () => { this.lastHeard = Date.now() })
  }

  #heartbeat() {
    if (!this.connected) return
    if (Date.now() - this.lastHeard > SILENCE_MS) {
      if (this.ws.terminate) this.ws.terminate()
      else this.ws.close()
      return
    }
    this.ws.ping?.()
    if (this.role === 'peer') this.#resync()
  }

  #resync() {
    for (const name of this.docs.keys()) {
      const waiting = [...this.pending].filter(([, p]) => p.name === name).map(([n]) => n)
      if (waiting.length === 0) waiting.push(`${++this.counter}`)
      for (const n of waiting) this.#sendState(name, n)
      const { ydoc, awareness } = this.docs.get(name)
      if (awareness.getLocalState()) {
        this.#send({ t: 'aw', d: name }, encodeAwarenessUpdate(awareness, [ydoc.clientID]))
      }
    }
  }

  #sendState(name, n) {
    // The watcher's own state vector asks for updates, not for an answer.
    const header = this.role === 'watcher' ? { t: 'sv', d: name } : { t: 'sv', d: name, n }
    this.#send(header, Y.encodeStateVector(this.docs.get(name).ydoc))
  }

  #send(header, payload) {
    // Copy: the caller may reuse the buffer before the queue gets to it.
    const copy = payload && payload.slice()
    this.sending = this.sending.then(async () => {
      if (!this.connected) return // the sync on reconnection makes up for it
      const frame = await this.box.seal(header, copy)
      if (this.connected) this.ws.send(frame)
    }).catch(e => console.error('[e2ee]', e.message))
  }

  #receive({ header: { t, d, n }, payload }) {
    const watcher = this.role === 'watcher'
    if (t === 'hello') {
      if (watcher) { if (this.tree) this.sendTree(this.tree) } else this.#resync()
      return
    }
    if (t === 'tree') {
      if (!watcher) this.onTree(JSON.parse(decoder.decode(payload)))
      return
    }
    if (watcher && t === 'sv' && n && !this.docs.has(d)) this.onOpen(d)
    const doc = this.docs.get(d)
    if (!doc) return

    if (t === 'aw') {
      applyAwarenessUpdate(doc.awareness, payload, this)
    } else if (t === 'up') {
      Y.applyUpdate(doc.ydoc, payload, this)
      if (n && this.pending.has(n)) {
        this.pending.get(n).resolve()
        this.pending.delete(n)
      }
    } else if (t === 'sv' && Boolean(n) === watcher) {
      this.#send(watcher ? { t: 'up', d, n } : { t: 'up', d }, Y.encodeStateAsUpdate(doc.ydoc, payload))
      if (watcher) this.#sendState(d)
    }
  }
}
