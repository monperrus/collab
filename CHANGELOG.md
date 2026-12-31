# Changelog

## Unreleased

- Give the editor window its own icon in alt-tab and in the taskbar on Wayland.
  It showed the icon of Google Chrome, or none: the command now installs a
  desktop entry matching the window.
- End-to-end encryption, on by default: the relay forwards frames it cannot
  read, file names included, and stores nothing. The key is in the fragment of
  the session URL. A relay without support for it is refused; `--no-e2ee`
  shares unencrypted, as before.
- Notice an edit made on disk within milliseconds of one of our own writes. It
  used to stay invisible in the editor until the next change of the file.

- Ctrl-Z in the editor undoes only your own edits. It used to also undo the
  other peers' edits and the loading of the file itself, so pressing it
  enough times emptied the document, and the file on disk with it (served by
  the relay; no CLI change).
- Go to line in the editor: Ctrl+G, or the toolbar button, asks for a line
  (also `+N`/`-N`, `N%`, `line:column`) and moves the cursor there. Ctrl+G
  replaces find-next, which stays on F3 (served by the relay; no CLI change).

## 0.9.0

- Keep the editor window still while the agent edits the file: disk edits
  reach the shared document as separate hunks instead of one region spanning
  from the first change to the last, which deleted and reinserted the lines a
  human was reading in between and made the window jump. Separate edits on
  both sides now also merge instead of conflicting when they interleave.

## 0.7.0

- Accept a file argument: `gakoy-collab notes.md` shares the folder holding
  the file and opens the editor on that file alone, without the file explorer
  (needs a relay that understands the `file` URL parameter).

- Share files that do not exist yet: writing into the document of an unknown
  path creates the file, and its parent directories, on disk. A collaborator —
  a human in the editor, or a coding agent connected to the session — can now
  add files to the shared folder. Merely connecting to a document creates
  nothing; paths outside the shared folder or inside an ignored directory are
  refused.
- Title the desktop window `collab: <shared folder>`.
- Never overwrite a file that changed on disk since the last write: re-read it,
  merge the edits made meanwhile into the shared document, and write the merged
  result. Own writes are now recognised by content instead of by a two-second
  window, which used to drop any edit landing inside it.
- On connect, reconcile the shared document with the file rather than only
  filling an empty document, so a stale document held by the relay can no
  longer overwrite newer content on disk.

## 0.3.0

- Open the editor in a standalone desktop window (browser application mode)
  instead of only printing the URL; `--no-window` restores the old behaviour.

## 0.1.1

- Add `license` and `author` fields to `package.json`.
- Add `LICENSE` file (MIT).
- Add minimal usage example to README.

## 0.1.0

- Initial release.
