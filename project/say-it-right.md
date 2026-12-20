# Say It Right

## Goal

Help the user learn the professional word for what they mean while they type a prompt. They
type "make the card slide in smooth", press Alt+W, and see six terms as small pictures
(ease-out, spring, linear…). They pick one and the prompt becomes "smooth (ease-out, 400 ms)".

It teaches a **term**. It never suggests a solution, a feature or a layout.

Mockups (approved 20 Dec 2026, private to the user's claude.ai account):

- The panel, the preview in the prompt, "None of these?":
  https://claude.ai/artifact/NJphTcRUDK211QErh8X6g3. It also holds the working instructions
  for Haiku (`RULES`) and the code of the ready-made pictures (`LIB`): start from both.
- Pictures drawn by Claude beside the ready-made ones:
  https://claude.ai/artifact/DDgzHTrpfqg5NF8RhgR2b9

Where a mockup disagrees with this spec, this spec wins.

## Design decisions

### The panel

- **Alt+W** opens it over the terminal's old output, above the prompt; a button does the same on
  touch. Registered in `SHORTCUT_GROUPS`, and kept from the shell in `terminal.ts` like Alt+F.
- Up to six cards in one row: picture and term. One line under them explains the selected card.
  On a phone the row scrolls sideways.
- ←/→ choose, ↑/↓ tune the value when the term has one (400 ms, 12 px), Enter uses it, Esc
  leaves the prompt as it was. The panel shows how the prompt will read, with the addition in green.
- The addition goes after the word, in brackets: `smooth (ease-out, 400 ms)`. The user's own
  words are never replaced.
- With the panel closed, every key goes to Claude Code as today. Enter always sends.

### Finding the word and the options

- One short Haiku run reads the sentence **and the last exchange of the conversation**. Without
  the exchange it misread "model" as a 3D model.
- It answers with JSON: the vague word, and up to six terms, each with a picture id or null, a
  meaning of at most seven words, and an optional tuning range. At least two terms pull in
  opposite directions, since seeing the wrong one shows the user what they want.
- The answer is checked on the server: the word must be in the sentence, ids must exist, text is
  length-limited and always escaped in the page.
- Nothing vague: the panel says so and offers the "own words" field.
- Measured: 4 to 7 s in Haiku plus 2 to 3 s for `claude` to start. The panel opens at once and
  shows that it is reading.

### None of these

- Typing over the cards writes in "None of these? Just type what's off". Those words go green in
  the prompt at once, so Enter can use them without waiting.
- After a pause, **one** second set is fetched from those words, never a third. "Opposite of
  <term>" fetches it in one click. Measured: 9 to 12 s.

### Pictures

- About 40 ready-made pictures ship with the client. Most react to ↑/↓. Haiku picks by id.
- A term without a picture is a text card. It carries an **icon button that draws a picture**, or
  an animation when the term is about movement. Nothing is ever drawn unless the user presses it.
- Drawing runs in the background on Opus (20 to 31 s and 6 to 8 cents at API prices per picture
  in the test; Sonnet placed stacked cubes wrongly). The card shows it is drawing; the user can
  pick a term or close the panel meanwhile. A failure returns the button, with the reason.
- The picture is saved and shown whenever that term comes up again, in any project. A drawn
  picture carries a small mark and the same button to redraw it; the old one stays until the new
  one arrives. Drawn pictures do not react to ↑/↓. An animation stands still for a person who wants
  less motion.
- **Settings → "Draw missing pictures"**, on by default. Off hides the buttons and the server
  refuses to draw. Pictures already saved still show.
- A drawn picture is untrusted markup. It is shown **only through `<img>`**, never inserted as
  inline SVG: an `<img>` runs no script and loads nothing, and keeps its ids to itself (inline,
  two drawings with the same gradient id swapped colours). CSS animation works inside it.

### Reading and writing the prompt box

Tested on Claude Code 2.1.353, comparing what it received character by character: 14 of 14 prompts
at 120 and at 46 columns in the normal buffer; 11 of 14 in the full-screen buffer, where the three
misses left the prompt unchanged.

- **The box** is the area between the last two rows that start with a run of `─`, with `❯` starting
  the first row and the cursor inside. Placeholder text is dim and counts as empty.
- **Insert**: send ←/→ until the cursor is just after the word, reading the position again after
  each move, then `paste()` the addition. After at most 12 rounds, give up without pasting.
- **Hold the user's keys** from the first arrow key until the paste is on screen, then send them in
  order. Without it, letters typed meanwhile land inside the prompt.
- **An emoji before the word on its row: do nothing** and say why. Claude Code counts an emoji as two
  columns and xterm as one, and whether the cursor shows the extra one depends on how it got there.
  The first plan, adding one column per emoji, put a term one letter off in the real program, and so
  did going to the start of the row first. An emoji after the word, or on another row, is fine.
- After the paste the cursor goes back to where the user was typing, by the number of arrow keys sent.
  Left beside the term, it would put their next letters in the middle of the prompt.
- Measured while building this, against what Claude Code received: 33 of 33 right at 120 and 46 columns
  and in full screen, emoji cases refused as above.
- **When unsure, do nothing** and say why in the panel: no box (model picker, shell mode, history
  search), a slash command, "[Pasted text…]", text scrolled inside the box, the word not found, or
  a prompt that changed since it was read.
- These rules depend on how Claude Code draws its box, so an update can break them. They live in
  one module with recorded screens as fixtures.

### The underline

- A word list in the client notices a possibly vague word, at no cost. After a 1 s pause Haiku reads
  the sentence, and the dotted underline appears only if it agrees. Alt+W then opens at once.
- At most one underline per session, none for a word ignored twice, none for pastes, commands or a
  word already followed by a bracket. By the user's past messages that is about twice a day.
- It has its own setting, off until the user turns it on.
- As built: "ignored" is a prompt sent with the underline still showing; opening the panel, or
  rewording, is not. A word with an emoji before it on its row gets none, since no term could be
  written there. Measured in the browser: 8 to 9 s from the last letter to the underline.

## Planned changes

### 1. Panel and insertion (P1)

- `src/client/prompt-box.ts`: find the box, find the word, move and paste, hold keys. Pure functions
  over a buffer where possible.
- `src/client/say-panel.ts`: the panel, its keys, own words and the second set.
- `src/server/say/`: `suggest.ts` (instructions, the run, checking the answer) and its routes.
  - The run goes through `runClaude` with no tools, a `tag`, a short timeout and its own
    `laneKey` per session, or it waits behind session logs. A new request aborts the previous one.
  - It runs under the **session's** account (`accountEnv()`, `preflight()`), in a folder under the
    data dir, so no project's `CLAUDE.md` is loaded.
  - The last exchange is read from the session's transcript on the server. No transcript yet: the
    sentence alone.
- Cards are text only in this feature.

### 2. Ready-made pictures (P2)

- `src/client/say-pictures.ts`: the pictures from the mockup's `LIB`, by id. The ids offered to Haiku
  come from one shared list, so the two can't drift.
- Motion stands still under `prefers-reduced-motion`.

### 3. Draw a missing picture (P2)

- `src/server/say/draw.ts`: the Opus run, then checks before saving: one `<svg>`, a size limit, no
  script, event handler, external link or `foreignObject`.
- Saved as `<dataDir>/say-it-right/pictures/<slug>.svg`. The slug is made from the term on the
  server and limited to `a-z0-9-`, so a term can't name another path. Served as `image/svg+xml` with a
  `Content-Security-Policy` that blocks scripts, since the URL can also be opened directly.
- The route refuses while the setting is off. One drawing per term at a time.
- The icon button, its drawing state, the mark and redraw on the card. The setting is a flag beside
  the ones in `server-settings.ts`.

### 4. The underline (P3)

- The word list, the pause, the underline drawn over the terminal, and the rules above.
- A table for how often a word was used or ignored, per project, and the term last chosen for it.
  That term is given to Haiku as the likeliest first option.
- Its setting.

## Verification

- `npm run verify`.
- Unit tests for `prompt-box.ts` on recorded screens: end, middle and start of the text, the same word
  twice, wrapped text, several lines, 30 lines, accents, emoji, wide characters, punctuation, and
  every "do nothing" case. Keys typed during an insert arrive after it, in order.
- Tests for the answer check (word not in the sentence, unknown id, markup in a term) and for the
  picture check (script, event handler, external link, oversized, a term like `../x`), with a fake
  `runClaude`.
- With "Draw missing pictures" off: no button, and the route refuses.
- By hand on an isolated boot (`project/QA.md`, Flow 3), since none of this was tested yet:
  - the real browser terminal, on desktop and on a phone;
  - while Claude is working, and while a permission question is open;
  - a drawn animation for a term about movement.

## Out of scope

- A dictionary to browse, and suggestions of solutions.
- Drawing pictures without being asked.
- Claude Code's full-screen mode beyond doing nothing when unsure.
- The Android app's own screens, vim mode, and shells other than Claude Code.
