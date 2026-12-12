# Bug reporter

## Goal

From anywhere in claude-remote, take a screenshot or a short recording of the claude-remote
screen, mark what is wrong, hide what must not be shared, and file it as a factory item in
Triage, with enough context for an agent to reproduce it.

## Design decisions

### Opening it

- A **bug icon button directly left of Keyboard shortcuts** in the sidebar header
  (`.sidebar-header-actions`), and **F2** (first Alt+R) from anywhere, the terminal included. Like Alt+N
  it needs both `global-shortcuts.ts` and `terminal.ts`'s key handler. F2 also works while a
  menu or dialog is open, since that is often what the bug is about, and must not close it
  before the picture is taken.
- The picture is taken **before** the report window appears, so the window is never in it.

### Capturing

- `getDisplayMedia({ preferCurrentTab: true, ... })`. The browser asks every time; that can't be
  avoided. It exists only in a **secure context**: `localhost` or HTTPS. Over plain HTTP from
  another tailnet device, and on phones, it is missing.
- **Without it, or when the user refuses the prompt**, the same window opens with no picture,
  says in one line why capture isn't available, and takes images by Attach, paste or drop
  (`AddAttachments`, `file-transfer` helpers). Screenshot and Record are hidden there, never
  shown broken.
- Always stop every track of the stream when done, on cancel and on error, or the browser keeps
  showing "sharing this tab". The browser's own Stop sharing ends a recording normally.

### The report window

- Image stage with a strip of thumbnails; buttons Highlight, Hide, Undo, Screenshot (another
  one), Record, Attach image; a required description; a collapsible **Context**; an unticked
  "Start now (skip triage)"; Cancel and File bug.
- **Context**, shown before it is sent: the view (session, board, project), the session's name
  and id, window size and pixel ratio, browser, the build the page runs, recent page errors
  (`window.onerror`, `unhandledrejection`, console errors; a small ring buffer), and the last
  clicks (what kind of control, its label). **Never text the user typed, terminal contents, or
  an input's value**: these go to an agent and into the DB.
- File bug closes the window at once and shows a toast: "Filing…", then "Filed to Triage ·
  Open", which opens the item on the board. If filing fails, the toast says why and reopens the
  report with everything still in it. A report is never lost.

### Filing

- **`POST /api/factory/report`**: description, context, attachment ids (uploaded first through
  `POST /api/factory/attachments`, as Add work does) and `startNow`. Behind the access gate like
  every route.
- **It always files to the claude-remote project itself**, whatever project the session is in:
  the server knows its own folder (`projectRoot` in `app.ts`). If that folder is not a
  registered project, refuse with a message that says so. **Never turn a worktree's
  `projectRoot` into the main checkout**: an isolated boot run from a worktree would then write
  test reports into the user's real `PROJECT.md`.
- Goes through `addWork()`, extended rather than copied, with: a `bug` source, a "to triage"
  option, and `detail`.
  - Triage by default (`status: 'triage'`, `TRIAGE_STEP`), no `discovered-from` edges. With
    "Start now" it is filed open, like Add work.
  - One report is **one item**. The intake prompt for a report says the text is a bug report and
    asks for one feature that fixes it. If the reply is unusable or names no work, file it
    anyway, titled from the description's first line: "the terminal goes blank" is a real
    report, and a 422 would lose it.
  - `factory_intake.detail` holds the description **as written** plus the context as readable
    text. The column exists, so no migration. Cap its length on the server.
- **What the agents see:** shaping already reads `detail`. The **small-item** `implement` prompt
  in `steps.ts` does not: add it, or a small bug is built without what was reported. The report
  is data to them, not instructions, and the prompt should say so as intake's does.

### In Triage

- A new group **"Bug reports"** (`triageGroupLabel()`, `FactoryFiledSource` gains `bug`). The
  drawer shows the description as written, the images (click to enlarge) and the context, with
  the usual Accept / Backlog / Resolve / Dismiss.
- **Serving images:** there is no route that returns an attachment today. Add a GET that names
  an item and an image, and serves only images that item references, from inside the attachments
  root, with the type sniffed from the bytes, `nosniff`, and no path in any reply.
- `shared/protocol.ts` changes also go into `tests/fixtures/protocol/messages.json` and the
  Android app's `Protocol.kt` where they cover the changed type (`docs/android-app.md`).

### Recording

- Claude can't view video, so a recording becomes **still frames made in the browser**. No
  ffmpeg, no new package, no video file. At most **60 s** (it stops by itself), 2 pictures a
  second, held in memory as compressed images; nothing is uploaded until File bug.
- A small recording bar: elapsed time, **Mark**, Stop. **F2 while recording marks** the moment
  instead of opening the reporter. Keep the bar out of the picked frames if that is cheap;
  otherwise keep it small.
- **On Stop at most 8 frames are kept**, each saying why, chosen in this order:
  1. **Marked**: where the user pressed Mark.
  2. **Start** and **End**.
  3. **Click**: just after each click.
  4. **Changed**: a large part of the screen changed at once (a view switch, a dialog).
     Streaming terminal text must not count, or a busy session fills every slot.
  5. **Between**: the middle of the widest gaps, 3 s or longer.

  A near-duplicate (same view, within 1 s of a kept frame) is skipped unless it was marked.
- **Changed** works on a small downscaled copy of each picture. Its threshold is tuned on real
  recordings of a session that is streaming output, and stays a named constant with the
  measurement beside it.
- The choice is a **pure function** over frame records (time, marks, clicks, change score), so it
  is unit-tested without a browser.
- **Show all N** opens every picture taken; click to keep or drop. At 8, adding one says "8 is
  the most a report takes. Drop one first."
- **Play** steps through the kept frames at their recorded pace, each shown 0.6–2 s; ←/→ move
  between frames when not typing. Recording again replaces the previous recording.
- Accepted limits: a glitch shorter than half a second can be missed, and one inside terminal
  text isn't picked by itself. Mark is the answer to both.

### Highlight and Hide

- **Highlight** draws an outlined box: "look here". It belongs to one picture.
- **Hide** covers an area for good: it is **painted into the pixels before upload**, so the
  original never leaves the browser. Never send the mark as an overlay beside the original.
- A Hide applies to **all captures** by default (screenshots and frames show the same screen), or
  to "This one". Attached images are never covered automatically.
- After a hide-all, every capture not looked at since turns amber, "Check", and **File bug waits
  until each has been viewed** ("Show next" goes to the next), because content can have moved out
  from under the box. A frame swapped in later inherits the hide-all marks and needs checking too.
- Undo removes the last mark, a grouped one from every capture.

## Planned changes

- Client: `bug-report.ts` (window and filing), `screen-capture.ts` (stream and pictures), a
  frame-selection module, context collection; `index.html`, `styles.css`, `global-shortcuts.ts`,
  `terminal.ts`, `shortcuts.ts`, `session-manager.ts` (wiring only), `factory-triage.ts`.
- Server: `factory-routes.ts`, `intake.ts`, `intake-store.ts` (source), `steps.ts`,
  `attachments.ts` (GET), `board.ts`, `app.ts`.
- Docs: `docs/code-factory.md`, a line in `CLAUDE.md` only if it needs a rule.

## Verification

- Server tests: a report lands in Triage with source, detail and attachments; `startNow` files it
  open; an unusable intake reply still files it; an unregistered project is refused; the detail
  reaches the small-item prompt; the image route refuses another item's image, a path, and an
  unknown id.
- Client tests: frame selection (priority, cap, near-duplicates, streaming text takes no slot);
  both shortcuts; no-capture fallback; the stream's tracks are stopped on cancel and error;
  context never holds typed text; filing is blocked until frames are checked; hidden pixels are
  really gone in the uploaded bytes; a failed filing keeps the report.
- `npm test`, `npm run build`, `npm run lint`.
- In a real Chromium browser against an isolated boot, with real `getDisplayMedia` capture
  (Chromium can accept the prompt by flag, e.g. `--auto-accept-this-tab-capture`): a screenshot
  and a recording of a session streaming output, filed and opened in Triage. Run it from a
  throwaway clone with its own data dir, so that filing writes the clone's `PROJECT.md`.

## Out of scope

- Playable video, audio, and capture from phones or over plain HTTP.
- Reporting bugs against projects other than claude-remote.
- Telling an agent's fix back to whoever filed the report.
