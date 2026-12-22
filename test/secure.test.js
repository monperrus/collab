// End-to-end tests of encrypted sessions: a real `gakoy-collab` process and
// peers holding the key, around a relay that records everything it is shown.

import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'
import * as Y from 'yjs'
import { SecureSession, createBox, newKey } from '../secure.js'
import { startRelay } from './mock-relay.js'

const WATCHER = fileURLToPath(new URL('../watcher.js', import.meta.url))
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function until(predicate, timeout = 10000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(25)
  }
  return false
}

async function session(files = {}) {
  const relay = await startRelay()
  const folder = mkdtempSync(join(tmpdir(), 'collab-e2ee-'))
  for (const [name, content] of Object.entries(files)) writeFileSync(join(folder, name), content)
  const url = `ws://127.0.0.1:${relay.port}`
  const watcher = spawn('node', [WATCHER, folder, url, '--no-window'])
  let output = ''
  watcher.stdout.on('data', d => { output += d })
  watcher.stderr.on('data', d => { output += d })
  assert.ok(await until(() => output.includes('[ctrl] connected')), output)
  const [, token, key] = output.match(/\?token=([0-9a-f]+)#key=([\w-]+)/)

  const peers = []
  const peer = (options = {}) => {
    const p = new SecureSession({ relay: url, token, key, WebSocketImpl: WebSocket, ...options })
    peers.push(p)
    return p
  }
  const open = async (p, name) => {
    const ydoc = new Y.Doc()
    const { synced, awareness } = p.join(name, ydoc)
    await synced
    return { ydoc, awareness, ytext: ydoc.getText('content') }
  }
  return {
    relay, folder, peer, open, token,
    read: name => readFileSync(join(folder, name), 'utf-8'),
    async close() {
      await Promise.all(peers.map(p => p.close()))
      watcher.kill()
      await relay.close()
    },
  }
}

test('a frame opens with its key and session only', async () => {
  const key = newKey()
  const frame = await createBox(key, 'a').seal({ t: 'up', d: 'x' }, new Uint8Array([1, 2]))
  const { header, payload } = await createBox(key, 'a').open(frame)
  assert.deepEqual([header, [...payload]], [{ t: 'up', d: 'x' }, [1, 2]])
  await assert.rejects(createBox(newKey(), 'a').open(frame))
  await assert.rejects(createBox(key, 'b').open(frame))
  frame[20] ^= 1
  await assert.rejects(createBox(key, 'a').open(frame))
})

test('edits flow both ways and the relay sees no content, name or key', async () => {
  const s = await session({ 'secret-name.md': 'CONFIDENTIAL one\n' })
  const a = await s.open(s.peer(), 'secret-name.md')
  const b = await s.open(s.peer(), 'secret-name.md')
  assert.equal(a.ytext.toString(), 'CONFIDENTIAL one\n')

  a.ytext.insert(0, 'PLAINTEXT-A ')
  assert.ok(await until(() => s.read('secret-name.md').startsWith('PLAINTEXT-A')), 'peer edit reaches the disk')
  assert.ok(await until(() => b.ytext.toString().startsWith('PLAINTEXT-A')), 'peer edit reaches the other peer')

  writeFileSync(join(s.folder, 'secret-name.md'), s.read('secret-name.md') + 'PLAINTEXT-DISK\n')
  assert.ok(await until(() => a.ytext.toString().endsWith('PLAINTEXT-DISK\n')), 'disk edit reaches the peer')

  const seen = s.relay.seen()
  assert.ok(seen.length > 500 && seen.includes(s.token), 'the recording works')
  for (const word of ['CONFIDENTIAL', 'PLAINTEXT', 'secret-name', 'key=']) assert.ok(!seen.includes(word), word)
  await s.close()
})

test('the file tree arrives, and writing into an unknown document creates the file', async () => {
  const s = await session({ 'a.md': 'a' })
  let tree = []
  const p = s.peer({ onTree: t => { tree = t.map(node => node.name) } })
  assert.ok(await until(() => tree.includes('a.md')))
  const doc = await s.open(p, 'new.md')
  assert.ok(!existsSync(join(s.folder, 'new.md')), 'joining creates nothing')
  doc.ytext.insert(0, 'hello')
  assert.ok(await until(() => existsSync(join(s.folder, 'new.md')) && s.read('new.md') === 'hello'))
  assert.ok(await until(() => tree.includes('new.md')))
  await s.close()
})

test('cursors are shared between peers', async () => {
  const s = await session({ 'a.md': 'a' })
  const a = await s.open(s.peer(), 'a.md')
  const b = await s.open(s.peer(), 'a.md')
  a.awareness.setLocalStateField('user', { name: 'Ada' })
  assert.ok(await until(() => [...b.awareness.getStates().values()].some(state => state.user?.name === 'Ada')))
  await s.close()
})

test('edits made on both sides while disconnected are merged on reconnection', async () => {
  const s = await session({ 'a.md': 'one\ntwo\nthree\n' })
  const a = await s.open(s.peer(), 'a.md')
  s.relay.dropConnections()
  a.ytext.insert(0, 'peer\n')
  writeFileSync(join(s.folder, 'a.md'), 'one\ntwo\nthree\ndisk\n')
  const merged = 'peer\none\ntwo\nthree\ndisk\n'
  assert.ok(await until(() => a.ytext.toString() === merged && s.read('a.md') === merged), a.ytext.toString())
  await s.close()
})

test('a peer with the wrong key can neither read nor write', async () => {
  const s = await session({ 'a.md': 'original' })
  const intruder = s.peer({ key: newKey() })
  const ydoc = new Y.Doc()
  intruder.join('a.md', ydoc)
  await until(() => intruder.connected)
  ydoc.getText('content').insert(0, 'forged ')
  await sleep(1000)
  assert.equal(ydoc.getText('content').toString(), 'forged ')
  assert.equal(s.read('a.md'), 'original')
  await s.close()
})

test('a relay without the encrypted endpoint is refused, not downgraded to', async () => {
  const server = http.createServer()
  server.on('upgrade', (req, socket) => socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'))
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const folder = mkdtempSync(join(tmpdir(), 'collab-e2ee-'))
  const watcher = spawn('node', [WATCHER, folder, `ws://127.0.0.1:${server.address().port}`, '--no-window'])
  let errors = ''
  watcher.stderr.on('data', d => { errors += d })
  const code = await new Promise(r => watcher.on('exit', r))
  assert.equal(code, 1)
  assert.match(errors, /does not support end-to-end encryption/)
  server.close()
})
