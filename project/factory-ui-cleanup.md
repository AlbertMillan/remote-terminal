# Factory UI cleanup

## Goal

Fix the small issues found on 12 Dec 2026, when the seven factory tracks were first
checked together in a browser. None changes what the factory does.

## Planned changes

### Wrong or late text (`f-3560yv`)

1. **A waiting item counts as "verifying".** `columnCount()` in `factory-board.ts` counts
   `cardState(u) === 'verify'`, and `cardState()` (`factory-workflow.ts`) returns that for
   every unit whose `runState` is `between`. A unit waiting on another item is `between`
   too, so "In progress" says "1 verifying" with nothing verifying. Count units that wait
   on another item as "waiting", and show a kind only when its count is above 0.
2. **A re-run's timeout is called "the fixed timeout".** The re-run in
   `verifyDeclaredChecks()` (`merge-queue.ts`) reuses the first run's `timeoutMs` but passes
   `lastPassMs: null, multiplier: null`, so `timeoutLine()` (`factory-verify.ts`) names the
   wrong source. Pass the original values along. The limit itself doesn't change.
3. **A merged duplicate stays under Cancelled for up to 5 minutes.** `cancelledList()` reads
   `pendingTitles()`, which comes from the plan title cache (`TITLES_TTL_MS` in
   `factory/board.ts`). Drop that project's cached titles when triage deletes or ticks a
   plan line (dismiss, merge, resolve). Keep the cache for everything else: the board is
   rebuilt on every factory write.

### Layout (`f-litm8q`)

1. **The green dot sits under the text** in the merge drawer's "npm test · 28s" chip.
   `.fb-chip` is `inline-block` and `.fb-dot` is an inline span there, so its width and
   height don't apply as they do in the flex rows.
2. **Step names break mid-word** in the drawer's step list: "implemen / t" on a desktop when
   the step is bold, and several names on a phone. Names may wrap at a hyphen or a space,
   never inside a word. On a phone the steps sit five to a row.
3. **Sideways scrolling.** A long path makes the factory overlay's card text
   (`.fo-meta`) and the phone merge drawer scroll horizontally. Paths must wrap. In the
   drawer, the parked message (`.fb-verdict`) is what widens it.

### Settings behind the notification prompt (`f-dn0can`)

Settings doesn't open until the browser's notification prompt is answered:
`SessionNotifications.permission()` awaits `Notification.requestPermission()` before the
modal shows. Open Settings at once with the current permission, and ask only when the user
turns browser notifications on, or presses **Allow** beside the "Not allowed by this browser
yet" warning (the preference is on by default, so it may never be turned on by hand).

## Verification

- Tests, each failing before its fix:
  - a unit waiting on another item isn't counted as verifying;
  - a re-run's progress keeps the last pass and the multiplier;
  - after a duplicate merge, the next board read doesn't list it as cancelled;
  - Settings opens while the permission request is still pending.
- Browser check on an isolated boot (`project/QA.md`, Flow 3) at 1440 and 390 px: a running
  merge's drawer, a failed step's drawer, and an overlay card with a long path. No sideways
  scrolling and no word broken in the step list.
- `npm test`, `npm run lint` and `npm run build` green.

## Out of scope

- Keyboard shortcuts and per-step models.
- Any change to retries, timeouts, parking or the merge queue.
