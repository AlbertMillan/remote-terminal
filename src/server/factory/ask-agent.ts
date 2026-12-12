import { existsSync, readFileSync } from 'fs';
import { getConfig } from '../config.js';
import { AccountRefusedError } from '../accounts.js';
import { createLogger } from '../utils/logger.js';
import { listCheckResults } from './check-results.js';
import { diffAreas } from './diff-areas.js';
import { openParkOf } from './parks.js';
import { getRunState } from './run-state.js';
import { ClaimError, unitOf, type TakeoverDeps } from './takeover.js';
import type { FactoryCheckResult, FactoryDiffAreas } from '../../shared/protocol.js';
import type { UnitFeature } from './deps.js';

const logger = createLogger('factory-ask-agent');

/**
 * "Ask an agent" on an escalated review (project/factory-escalation-brief.md): a new
 * terminal session that starts with the brief the Decision tab shows, so the user can
 * ask about the unit without pasting anything. No factory agent run builds the brief:
 * it is the park reason, the reviewer's stored check, numstat by area and the worker's
 * summary page, all data the factory already has.
 *
 * Unlike Take over it claims nothing: the unit stays parked on the review and the board's
 * Approve / Send back still decide it. The session opens in the project's checkout, not
 * the unit's worktree (`--add-dir` gives it the worktree to read), so a merge's teardown
 * never meets a shell holding the folder open. Its brief lives under
 * `<dataDir>/prompts/<session id>/` (writePromptFile), never in the worktree, which
 * `commitAll` would sweep in.
 */

/** The worker's summary inlined past this is cut: the brief stays readable, the file has the rest. */
const MAX_SUMMARY = 20_000;

export interface AskInput {
  projectCwd: string;
  featureId: string;
}

export interface AskResult {
  sessionId: string;
  name: string;
  unitId: string;
}

/** What the brief is built from; every field is data the factory already holds. */
export interface BriefInput {
  title: string;
  unitId: string;
  features: UnitFeature[];
  projectCwd: string;
  worktreePath: string;
  branch: string | null;
  baseBranch: string | null;
  parkReason: string | null;
  /** When it parked (the run state's last write), ISO. */
  waitingSince: string | null;
  review: FactoryCheckResult | null;
  areas: FactoryDiffAreas | null;
  summary: string | null;
  now: number;
}

/** The escalation rules the reviewer step joined on the park reason's first line (review-step.ts). */
export function parkReasons(parkReason: string | null): string[] {
  const first = (parkReason ?? '').split('\n')[0].replace(/^review: (escalated: )?/, '').trim();
  return first ? first.split(/;\s+/).map((r) => r.trim()).filter(Boolean) : [];
}

/** "8h 12m", "2d 3h", "45m"; '' when unknown. */
export function waitedFor(since: string | null, now: number): string {
  const t = since ? Date.parse(since) : NaN;
  if (Number.isNaN(t)) return '';
  const mins = Math.max(0, Math.floor((now - t) / 60_000));
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ${mins % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

const slash = (p: string) => p.replace(/\\/g, '/');

/** The session's brief: why, the reviewer's call, what changed, the worker's report, then what to do. */
export function escalationBrief(b: BriefInput): string {
  const wt = slash(b.worktreePath);
  const reasons = parkReasons(b.parkReason);
  const waited = waitedFor(b.waitingSince, b.now);
  const out: string[] = [];
  out.push(`You were opened from the code factory's board to help the user decide on a review that waits for them.

# ${b.title} (${b.unitId})

Features: ${b.features.map((f) => `${f.id} ${f.title}${f.spec ? ` (spec: ${f.spec})` : ''}`).join('; ') || 'none listed'}
Worktree: ${wt}${b.branch ? ` (branch ${b.branch}` : ''}${b.branch && b.baseBranch ? ` against ${b.baseBranch})` : b.branch ? ')' : ''}
${b.baseBranch ? `The full diff: \`git -C "${wt}" diff ${b.baseBranch}...HEAD\`` : ''}`);

  out.push(`## Why it is the user's call
${reasons.length > 0 ? reasons.map((r) => `- ${r}`).join('\n') : '- The review waits for the user.'}${waited ? `\nWaiting ${waited}.` : ''}`);

  if (b.review) {
    const findings = b.review.findings.map((f) => {
      const place = f.file ? ` (${f.file}${f.line !== null ? `:${f.line}` : ''})` : '';
      return `- [${f.severity}] ${f.title}${place}${f.detail ? `\n  ${f.detail.replace(/\n/g, '\n  ')}` : ''}`;
    });
    out.push(`## Reviewer
Verdict: ${b.review.verdict}
${findings.length > 0 ? findings.join('\n') : 'No findings.'}`);
  } else if (b.parkReason) {
    out.push(`## Reviewer\n${b.parkReason}`);
  }

  if (b.areas && b.areas.areas.length > 0) {
    out.push(`## Changed (${b.areas.totalLines} lines in ${b.areas.totalFiles} files)
${b.areas.areas.map((a) => `- ${a.area}: ${a.lines} lines, ${a.files} file${a.files === 1 ? '' : 's'}`).join('\n')}`);
  }

  if (b.summary) {
    const cut = b.summary.length > MAX_SUMMARY;
    out.push(`## Worker's report\n${cut ? `${b.summary.slice(0, MAX_SUMMARY)}\n\n(cut)` : b.summary}`);
  }

  out.push(`## What to do
Wait for the user's question. Answer it from the work itself: read the code in the worktree and its
diff as you need. When asked, recommend Approve or Send back, with the reasons.

Read only. Do not edit files, commit, or run git or other commands that change the worktree or
the project, and never run \`factory done\`, \`return\` or \`take\`: the user approves or sends the
work back on the board.
`);
  return out.join('\n\n');
}

/** The worker's summary page, when it exists inside the data folder (board-routes' rule). */
function readSummary(path: string | undefined, allowed: (path: string) => boolean): string | null {
  if (!path || !allowed(path)) return null;
  try {
    return readFileSync(path, 'utf-8');
  } catch {
    return null;
  }
}

// `--name` only for a name no shell misreads (session-open.ts claudeNameFlag's rule).
function nameFlag(name: string): string {
  const trimmed = name.trim();
  return trimmed && !/["%$`!\\]/.test(trimmed) ? ` --name "${trimmed}"` : '';
}

/**
 * Open a session on a unit whose review waits for the user, briefed. Every refusal and
 * the account's preflight come before the shell opens, so a refused ask leaves nothing.
 */
export async function askAgent(
  input: AskInput,
  deps: TakeoverDeps,
  summaryAllowed: (path: string, dataDir: string) => boolean
): Promise<AskResult> {
  const { projectCwd, featureId } = input;
  const unit = unitOf(projectCwd, featureId);
  if (!unit || unit.items.length === 0) throw new ClaimError(404, `${featureId} is not live factory work`);
  const state = getRunState(projectCwd, unit.unitId);
  if (!unit.items.some((i) => i.status === 'parked') || state?.progress.parked !== 'review') {
    throw new ClaimError(409, 'Ask an agent is for a review that waits for you');
  }
  if (!state.worktreePath || !existsSync(state.worktreePath)) throw new ClaimError(409, "The unit's worktree is gone");

  const account = deps.projectAccount(projectCwd);
  const ready = deps.preflight(account);
  if (!ready.ok) throw new AccountRefusedError(ready);

  const features = deps.features(projectCwd, unit.items.map((i) => i.featureId));
  const title = unit.isTrack ? unit.lead.trackName : (features[0]?.title ?? featureId);
  const review = [...listCheckResults(projectCwd, unit.unitId)].reverse().find((c) => c.step === 'review' || c.step === 'track-review') ?? null;
  const areas = await diffAreas(projectCwd, unit.unitId);
  const dataDir = getConfig().persistence.dataDir;
  const text = escalationBrief({
    title,
    unitId: unit.unitId,
    features,
    projectCwd,
    worktreePath: state.worktreePath,
    branch: state.branch,
    baseBranch: state.baseBranch,
    parkReason: state.parkReason,
    waitingSince: openParkOf(projectCwd, unit.unitId)?.startedAt ?? state.updatedAt,
    review,
    areas: typeof areas === 'string' ? null : areas,
    summary: readSummary(state.progress.notes.summary, (p) => summaryAllowed(p, dataDir)),
    now: deps.now(),
  });

  const shell = await deps.openShell({ name: `Ask: ${title}`.slice(0, 80), cwd: projectCwd, account });
  try {
    const path = slash(deps.writePromptFile(shell.id, text));
    const dir = path.slice(0, path.lastIndexOf('/'));
    // Edit, Write and NotebookEdit off: it answers, the board decides (the brief's Bash rule is advisory).
    shell.type(
      `claude --add-dir "${dir}" --add-dir "${slash(state.worktreePath)}" --disallowedTools Edit Write NotebookEdit${nameFlag(shell.name)} -- "Read ${path} and follow it."`
    );
  } catch (error) {
    await deps.deleteSession(shell.id).catch(() => {});
    throw error;
  }
  deps.announce(shell.id);
  logger.info({ cwd: projectCwd, unit: unit.unitId, session: shell.id }, 'factory: agent asked about an escalated review');
  return { sessionId: shell.id, name: shell.name, unitId: unit.unitId };
}
