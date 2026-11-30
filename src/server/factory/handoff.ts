import type { UnitFeature } from './deps.js';

/**
 * Handoffs between fresh sessions (project/factory-fresh-handoffs.md).
 *
 * A unit's steps no longer carry one conversation from feature to feature: each
 * track feature starts a fresh session that is handed what it needs instead of
 * the whole history (21k → 282k tokens of context on one measured track). The
 * handoff is the feature's spec, the track's other specs by path, the diff stat
 * since the track's base, and the notes the previous feature left.
 *
 * Notes are taken from the agent's reply (a "## Notes for the next feature"
 * section), never a file it writes: the worktree is committed whole
 * (`commitAll`), so a notes file there would land in the track. The factory
 * stores them, and the handoff it builds, under `<dataDir>/prompts/<unit>/`.
 */

/** The heading a feature's final message leaves its notes under. */
export const NOTES_HEADING = 'Notes for the next feature';

/** A handoff section is cut past this many characters, so one long note cannot grow every later prompt. */
const MAX_SECTION = 4000;

const clip = (text: string, max = MAX_SECTION) => (text.length > max ? `${text.slice(0, max)}\n… (cut)` : text);

/** The file a unit's notes for one feature are kept in, under its prompt folder. */
export const notesFile = (featureId: string) => `notes-${featureId}.md`;

export const HANDOFF_FILE = 'handoff.md';

/**
 * The body of the markdown section headed `## <heading>` (any heading level,
 * case-insensitive), up to the next heading of the same or a higher level, or
 * null when the reply has none.
 */
export function extractSection(text: string, heading: string): string | null {
  const lines = text.split(/\r?\n/);
  const want = heading.trim().toLowerCase();
  for (let i = 0; i < lines.length; i++) {
    const m = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(lines[i]);
    // Tolerates the decoration agents add: "## Notes for the next feature:" or "**…**".
    if (!m || m[2].replace(/[*_:\s]+$/g, '').replace(/^[*_\s]+/, '').toLowerCase() !== want) continue;
    const level = m[1].length;
    const body: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const next = /^(#{1,6})\s/.exec(lines[j]);
      if (next && next[1].length <= level) break;
      body.push(lines[j]);
    }
    const out = body.join('\n').trim();
    return out || null;
  }
  return null;
}

/** What a feature's run leaves for the ones after it: its notes and its assumptions. */
export function notesFromReply(reply: string): string | null {
  const notes = extractSection(reply, NOTES_HEADING);
  const assumptions = extractSection(reply, 'Assumptions');
  const parts = [notes ? `### Notes\n${clip(notes)}` : '', assumptions ? `### Assumptions\n${clip(assumptions)}` : ''].filter(Boolean);
  return parts.length ? parts.join('\n\n') : null;
}

export const NOTES_INSTRUCTION = `End your final message with "## ${NOTES_HEADING}": at most 15 lines a fresh agent
starting the next feature needs and cannot read from the code: decisions you made, gotchas you
hit, what you left unfinished. Carry forward anything from the previous notes that still
holds; the next agent sees only yours.`;

export interface HandoffInput {
  feature: UnitFeature;
  /** Every feature of the unit, in plan order. */
  all: UnitFeature[];
  done: string[];
  baseBranch: string;
  /** `git diff --stat <base>...HEAD`, or '' when there is none yet. */
  diffStat: string;
  /** What the previous feature left (notesFromReply), or null. */
  previousNotes: string | null;
  previousFeature: UnitFeature | null;
}

/** The handoff a fresh feature session starts from. */
export function buildHandoff(h: HandoffInput): string {
  const others = h.all
    .filter((f) => f.id !== h.feature.id)
    .map((f) => `- ${f.id} ${f.title}${h.done.includes(f.id) ? ' (done)' : ''}: ${f.spec ?? 'no spec'}`)
    .join('\n');
  const parts = [
    `## Handoff

You start in a fresh session: the features before this one were built by earlier sessions
and are committed on this branch. Read the code they left rather than redoing it.`,
    others ? `### The track's other features (specs by path; read one only if this feature touches it)\n${others}` : '',
    `### Changed since the track's base (\`git diff --stat ${h.baseBranch}...HEAD\`)\n${h.diffStat.trim() ? clip(h.diffStat.trim()) : '(nothing yet)'}`,
    h.previousNotes
      ? `### Notes from the previous feature${h.previousFeature ? ` (${h.previousFeature.id} ${h.previousFeature.title})` : ''}\n${h.previousNotes.trim()}`
      : '',
  ];
  return parts.filter(Boolean).join('\n\n');
}
