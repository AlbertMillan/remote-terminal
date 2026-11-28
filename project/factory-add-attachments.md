# Attachments on Add work

## Goal

Add work in the factory takes images (screenshots, mockups, photos of a whiteboard) as part of the
request, and every agent that works on what it files can see them: intake, shaping, the mockup
step, the work step and review.

## Design decisions

- **Images now, video later.** Claude's Read tool views PNG, JPEG, GIF and WebP, so an image path is
  all an agent needs. It can't view video. Video gets its own feature: turn it into frames the same
  way the `youtube-video` skill does (the `youtuber` CLI, which bundles `ffmpeg-static`), then attach
  the frames. `youtuber` takes only YouTube URLs today, so it first needs a local-file mode.
- **Upload first, then name ids.** The board keeps the picked images in the browser (thumbnails,
  remove ×) until Add work is pressed. It then uploads each one (`POST /api/factory/attachments`,
  raw bytes, at most 20 MB, the type sniffed from the bytes) and names the returned ids in
  `POST /api/factory/add` (`attachments: [...]`, at most 10). Removing an image before filing
  leaves nothing on disk. If an upload fails, nothing is filed.
- **Ids, never paths, from the client.** An id is `<folder>/<file name>`. `resolveAttachments`
  checks its shape (a single plain folder and a name `safeFileName` leaves unchanged, so nothing
  walks out of the root) and that it exists, then turns it into an absolute path.
- **Where they live:** `<dataDir>/factory/attachments/<stamp>-<uuid8>/<name>`. Never a worktree
  (`commitAll` would commit them), and never `uploads/` (its boot sweep deletes any folder that is
  not a session id).
- **How they reach the agents:** `factory_intake.attachments` (migration 029) holds the absolute
  paths, the same list on every feature one request filed.
  - Intake's prompt lists them and says to Read one only when the text can't be sorted without it.
  - Shaping's prompt lists them, and the shaped spec gets an "Attachments (from the request)"
    section. The spec is what the mockup, work and review steps read, so the paths go everywhere
    the spec goes.
  - The mockup prompt lists them as well, for a mockup built without a spec.
  - Every step already allows `Read` without a path pattern, and loose items' specs already live
    under the data dir, so no `--add-dir` is needed.
- **Cleanup:** a sweep at boot and before every upload removes each attachment folder it doesn't
  keep, once the folder is a day old. It keeps an open item's images, and a finished (done or
  cancelled) item's for 30 days after it closed, while its spec still points at them
  (`referencedAttachments`). Items are almost never deleted, so keeping every row's images would
  keep them forever. An Add that failed or was abandoned leaves images nobody keeps.
- **Disk cap:** images nobody keeps yet may hold at most 500 MB. Past that an upload gets a 507.
  Every tailnet device passes the access gate, and each request alone is capped only at 20 MB.
- **Retries and pastes on the board:** an image that already uploaded keeps its id, so retrying a
  failed Add doesn't send it again. A 404 (the image was swept meanwhile) makes the next try send
  it afresh. A paste that carries text stays a text paste even when the clipboard also holds an
  image: Office copies a bitmap of the text beside it.

## Planned changes

- `src/server/factory/attachments.ts`: save, resolve, sweep, upload route.
- `src/server/db/schema.ts`: `029_factory_intake_attachments`.
- `src/server/factory/intake-store.ts`: `attachments` on the record, `referencedAttachments()`.
- `src/server/factory/intake.ts`: validates the ids, puts them in the prompt, stores them.
- `src/server/factory/shape-step.ts` and `mockup-step.ts`: the prompts and the spec section.
- `src/server/app.ts`: route and boot sweep.
- `src/client/factory-add-attachments.ts` and `factory-board.ts`: picker, paste, drop, thumbnails,
  upload on submit.

## Verification

- `tests/factory-attachments.test.ts`: route, id checks, sweep, prompt and spec text, the client's
  refusals and cap.
- `tests/factory-intake.test.ts`: every filed feature records the paths, and a bad id is refused
  before the model runs.
- `tests/factory-board-dom.test.ts`: uploads go first and the add names their ids; a video is
  refused; a failed upload files nothing.

## Out of scope

- Video (its own feature, above).
- Attachments from `cr factory add` (sessions can paste paths into the text already) and from the
  Android app.
- Discovered work and planned tracks sent with Send.
