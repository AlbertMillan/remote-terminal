import type { SpawnOptions } from '../agent/claude-run.js';
import type { EngineDeps, UnitFeature, UnitRef } from './deps.js';
import { factoryRunSettings } from './run-settings.js';

/**
 * The context cap for factory runs (project/factory-context-controls.md, f-6ec3bj).
 *
 * Claude Code takes all three halves per run, documented and checked against the
 * installed CLI (2.1.332):
 *  - the cap: `claude -p --autocompact <tokens>` (100k or more). The
 *    `CLAUDE_CODE_AUTO_COMPACT_WINDOW` env var beats the flag, so spawnClaude
 *    drops an inherited one when it passes the cap.
 *  - what the summary keeps: a PreCompact hook's stdout is used as the
 *    instructions for the compaction summary (matcher `auto` included).
 *  - re-injection: a SessionStart hook with matcher `compact` runs after a
 *    compaction, and its stdout is added to the compacted context.
 * The hooks reach one run only, through `--settings <file>`: a settings file in
 * the unit's prompt folder (never the worktree, which `commitAll` commits whole).
 *
 * A hook that exits non-zero with code 2 BLOCKS the compaction, so the hook script
 * always exits 0, printing nothing when its file is gone.
 */

export const COMPACT_SETTINGS_FILE = 'compact-settings.json';
export const COMPACT_INSTRUCTIONS_FILE = 'compact-instructions.md';
export const COMPACT_GOAL_FILE = 'compact-goal.md';
export const COMPACT_HOOK_FILE = 'compact-hook.mjs';

/** The CLI keeps a PreCompact hook's stdout under 10,000 characters. */
const MAX_HOOK_TEXT = 9000;

/** How much of the step's prompt the re-injected goal carries. */
const MAX_TASK = 6000;

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}\n… (cut)` : text);

/**
 * A long task kept by both ends: its head (what to build) and its tail, where a
 * build's prompt asks for the report the merge gate parses (build-report.ts).
 */
function clipTask(text: string): string {
  if (text.length <= MAX_TASK) return text;
  const tail = Math.floor(MAX_TASK / 3);
  return `${text.slice(0, MAX_TASK - tail)}\n… (cut) …\n${text.slice(-tail)}`;
}

/** What the compaction summary must keep word for word. */
export const COMPACTION_INSTRUCTIONS = `This is a code factory run working on planned features in a git worktree. When you
summarise the conversation, keep these VERBATIM, never paraphrased:
- every feature id (f-xxxxxx) and the title it goes with;
- every file path read, changed or planned, with what was done in it;
- every decision made and its reason, every assumption, and every criterion of the brief
  with whether it is met, open or unverified;
- the exact commands that test the work and their last result (pass/fail and the failing
  test names);
- what is still left to do in the current step, in order.
Drop tool output that the files on disk now hold (whole file reads, passing test logs).`;

/** A hook command that prints `file` and always exits 0 (see the header). */
export const HOOK_SCRIPT = `import { readFileSync } from 'node:fs';
try {
  process.stdout.write(readFileSync(process.argv[2], 'utf8'));
} catch {
  // Nothing to print: never fail, a PreCompact hook that exits 2 blocks the compaction.
}
process.exit(0);
`;

export interface GoalInput {
  unit: UnitRef;
  features: UnitFeature[];
  step: string;
  /** The feature this run works on, when it works on one. */
  featureId: string | null;
  /** The prompt the run starts with: its task, re-injected (clipped) after a compaction. */
  prompt: string;
}

/** What a run is for, said again after a compaction so the summary cannot lose it. */
export function compactGoal(g: GoalInput): string {
  const what = g.unit.isTrack
    ? `the track "${g.unit.trackName}"${g.unit.lane != null ? ` (lane ${g.unit.lane})` : ''}`
    : `feature ${g.features[0]?.id ?? g.unit.unitId}`;
  const current = g.featureId ? g.features.find((f) => f.id === g.featureId) : null;
  const list = g.features.map((f) => `- ${f.id} ${f.title}: ${f.spec ?? 'no spec; the title is the brief'}`).join('\n');
  return [
    `## Your goal (re-stated by the factory after the conversation was compacted)`,
    `You are the factory's "${g.step}" step for ${what}.${current ? ` This run works on ${current.id}: ${current.title}.` : ''}`,
    `Features (specs by path; re-read the one you work on if the summary lost a detail):\n${list}`,
    `The task this run was given:\n${clipTask(g.prompt.trim())}`,
  ].join('\n\n');
}

/** A path as a hook command line takes it: forward slashes work in both cmd and bash. */
const hookPath = (path: string) => path.replace(/\\/g, '/');

/** The settings file's JSON: a PreCompact and a SessionStart(compact) hook that print their files. */
export function compactSettings(hookFile: string, instructionsFile: string, goalFile: string): string {
  const command = (file: string) => `node "${hookPath(hookFile)}" "${hookPath(file)}"`;
  return JSON.stringify(
    {
      hooks: {
        PreCompact: [{ hooks: [{ type: 'command', command: command(instructionsFile) }] }],
        SessionStart: [{ matcher: 'compact', hooks: [{ type: 'command', command: command(goalFile) }] }],
      },
    },
    null,
    2
  );
}

/**
 * The run options that cap a factory run's context: `autocompactTokens` from
 * Settings → Factory (`factory.runs.contextCap`, read per run) and, when the
 * unit's prompt folder can be written, the `settingsFile` with its compaction
 * hooks. Nothing when the cap is 0. Never throws: a run without its hooks still
 * runs, with the cap.
 */
export function contextControls(
  deps: Pick<EngineDeps, 'writeUnitFile'>,
  goal: GoalInput,
  cap: number = factoryRunSettings().contextCap
): Pick<SpawnOptions, 'autocompactTokens' | 'settingsFile'> {
  if (cap <= 0) return {};
  const { projectCwd, unitId } = goal.unit;
  if (!deps.writeUnitFile) return { autocompactTokens: cap };
  try {
    const hook = deps.writeUnitFile(projectCwd, unitId, COMPACT_HOOK_FILE, HOOK_SCRIPT);
    const instructions = deps.writeUnitFile(projectCwd, unitId, COMPACT_INSTRUCTIONS_FILE, clip(COMPACTION_INSTRUCTIONS, MAX_HOOK_TEXT));
    const goalFile = deps.writeUnitFile(projectCwd, unitId, COMPACT_GOAL_FILE, compactGoal(goal));
    const settingsFile = deps.writeUnitFile(projectCwd, unitId, COMPACT_SETTINGS_FILE, compactSettings(hook, instructions, goalFile));
    return { autocompactTokens: cap, settingsFile };
  } catch {
    return { autocompactTokens: cap };
  }
}
