// The desktop entry that gives the editor window its icon in alt-tab.

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installDesktopEntry, waylandAppId } from '../app-window.js'

const URL_ = 'https://collab.gakoy.com/?token=abc#key=def&file=x.md'

test('the Wayland app id is the one the browser derives from the URL', () => {
  assert.equal(waylandAppId('/usr/bin/google-chrome-stable', URL_), 'chrome-collab.gakoy.com__-Default')
  assert.equal(waylandAppId('/usr/bin/chromium', URL_), 'chrome-collab.gakoy.com__-Default')
  assert.equal(waylandAppId('/usr/bin/brave-browser', URL_), 'brave-collab.gakoy.com__-Default')
  assert.equal(waylandAppId('/usr/bin/microsoft-edge', 'http://localhost:1234/a/b?token=x'),
    'msedge-localhost__a_b-Default')
})

test('the desktop entry matches the window and points at an installed icon', () => {
  const data = mkdtempSync(join(tmpdir(), 'collab-data-'))
  installDesktopEntry('/usr/bin/google-chrome', URL_, data)

  const file = join(data, 'applications', 'gakoy-collab.desktop')
  const entry = readFileSync(file, 'utf-8')
  assert.match(entry, /^\[Desktop Entry\]\nType=Application\n/)
  assert.match(entry, /^StartupWMClass=chrome-collab\.gakoy\.com__-Default$/m)
  const icon = entry.match(/^Icon=(.*)$/m)[1]
  assert.ok(existsSync(icon))
  assert.match(readFileSync(icon, 'utf-8'), /<svg/)
  assert.ok(!entry.includes('abc') && !entry.includes('def'), 'no session secret on disk')

  // Unchanged content is not written again.
  const { mtimeMs } = statSync(file)
  installDesktopEntry('/usr/bin/google-chrome', URL_, data)
  assert.equal(statSync(file).mtimeMs, mtimeMs)
})

test('an unwritable data directory does not stop the session', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'collab-data-')), 'not-a-directory')
  writeFileSync(file, '')
  assert.doesNotThrow(() => installDesktopEntry('/usr/bin/google-chrome', URL_, file))
})
