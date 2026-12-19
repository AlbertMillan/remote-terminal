# Why `npm run verify` is fast, and what keeps it so

Measured 2026-12-12 on an i7-13620H (6 P-cores, 4 E-cores), Windows 11: the declared checks
took 291 s (type-check 43, vitest 185, build 34, lint 30) and 3 tests timed out; `npm run
verify` takes about 20 s, with every test.

## Efficiency mode: most of it

Windows gives a process with no visible window a low quality of service. Here that means the
four E-cores at 1.7 GHz while the P-cores stay parked. The server starts hidden
(`start-server-hidden.vbs`), so every session, factory step and check under it is such a
process. The same CPU work took 38 s on 16 threads under the server and 2.4 s opted out.

A process may opt out (`SetProcessInformation`, `ProcessPowerThrottling`) with no admin
rights, but its children don't inherit that. `scripts/full-speed.mjs` therefore puts the
process in a job object, whose completion port names each new process, and opts each one out.
It needs `node:ffi` (Node 26): `npm run verify` refuses an older Node, while a plain vitest
run says so and goes on slower. The server itself still runs on 22.12+.
`ABOVE_NORMAL` priority has the same effect but competes with the user's own programs, and
isn't inherited either.

The server does this first thing at boot (`src/server/utils/full-speed.ts`), so it covers
every session, factory step, build and test under it, in any project and language, with no
special command. In a terminal of an isolated boot, the same one-core work five processes deep
took 2.6 s instead of 9.7 s; the server itself answers after 2 s instead of 7 s. `npm run
verify` and every vitest run also do it themselves, for when they run elsewhere.

- Some programs leave the job, so nothing reports them: Git Bash starts every Windows program
  outside it, and a Store app (pwsh) has a job of its own. All that a session's Bash tool ran was
  slow: the same loop took 0.68 s there and 0.12 s once covered (2026-12-19). They are looked for
  twice a second, about 1.3% of one core.
- It comes before anything is spawned: a process started earlier stays slow, and so does
  everything under it.
- Each Build & restart nests one more job, since the new server descends from the old one; 40
  deep was tried and is fine.
- The cost: work in a session draws full power, also on battery. An idle process draws none.

## Process starts

With Defender on, process starts are scanned one at a time for the whole machine, so a git-heavy
suite costs its process count, whatever the parallelism. `tests/helpers/cheap-processes.ts` cuts
the processes per git call from up to three to one: the real `git.exe` instead of the
`cmd\git.exe` wrapper, the inherited console instead of a hidden one (`conhost.exe`), and no
`git maintenance` child.

## The rest

- The steps run side by side, and the type-check once, with TypeScript 7 (`typescript-native`;
  typescript-eslint still needs 5.x, so both are installed).
- vitest streams and the others print when they end, failures last: the merge queue counts
  tests from the output and keeps only its end.
- `npm run verify -- <files>` runs only those test files: the merge queue's re-run.

## Keeping it so

Most of the gain above can't be lost by adding tests. Process starts can: the machine manages about
30 a second, whatever the parallelism. So what is limited is their count, not a time: the count
is the same on every run, while times here doubled when other work ran.

- **A limit of 100 processes per file in the fast set** (`processLimit` in `vitest.config.ts`,
  counted by `tests/helpers/process-count.ts`). Measured 2026-12-12: 245 in the whole set, 94 and
  65 in the two heaviest files, 16 in the next, none in most. It counts the starts a test file or
  the code it tests asks Node for, not what those processes start, nor node-pty.
- **The five slowest files**, just above the last line of a passing `npm run verify`
  (`tests/helpers/test-cost-report.ts`). Not after a failure: the merge queue shows only the last
  1,200 characters, which must be the failure.

What made a git-heavy file cheaper, measured:

- **Sharing one repository** between tests that don't change it, most of all a track's branch and
  worktree: `track-factory-work.test.ts` went from 289 processes to 94, and from about 10 s to
  2.5 s. Tests of a refusal change nothing, so they can share.
- **Copying a ready-made repository** (`tests/helpers/test-repo.ts`) instead of building one:
  six starts fewer per test. Smaller: in the integration suites 9,483 starts became 8,337, and
  the time saved was within the noise of three runs each (72-142 s before, 66-107 s after).
- **Copying a branched track** (`tests/helpers/branched-track.ts`): branching one is about 28
  starts, and some 115 integration tests did it only to have one to start from. 8,523 starts
  became 6,196 (with two tests more); three alternating runs each took 51-62 s before and
  45-55 s after, so about 12% on average, with the ranges overlapping.
- **Fewer git calls in the app's own code**: most of what is left there, and it speeds up the app
  too. `commitOnHead` ran six per path and now takes all the paths in one call per step: the
  integration suites went from 6,196 starts to 5,609, and branching a track whose plan links ten
  specs from about 9.5 s to 3 s on a busy machine, the same as with one spec.

A timeout under load is this cost showing; raising the limit hides it.

## Temp folders

Each run has one temp folder of its own (`tests/helpers/run-temp.ts`), where everything its
tests make under the OS temp dir lands; it goes when the run ends, and a killed run's goes at the
start of the next. Before that, 1,200 folders had piled up, about one per test file for each run
that was cut off. Windows' Storage Sense hid the cause: it deletes ordinary files from Temp but not
read-only ones, so what was left of each repository was its git objects.
