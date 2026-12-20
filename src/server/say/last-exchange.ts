import { open } from 'fs/promises';

/**
 * The last exchange of a conversation, for the Say It Right suggestion: without it Haiku
 * read "model" as a 3D model in a conversation about AI models (project/say-it-right.md).
 */

export interface Exchange {
  person: string;
  /** What Claude has answered so far; empty while it has only used tools. */
  agent: string;
}

/** Enough to say what the conversation is about; more only makes the run slower. */
const MAX_PERSON = 600;
const MAX_AGENT = 900;

/** Read from the end, growing until a prompt turns up: transcripts reach tens of MB. */
const FIRST_TAIL = 256 * 1024;
const MAX_TAIL = 8 * 1024 * 1024;

interface Line {
  type?: unknown;
  isMeta?: unknown;
  isSidechain?: unknown;
  isCompactSummary?: unknown;
  message?: { content?: unknown };
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b): b is { type: 'text'; text: string } => b?.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n');
}

const clip = (text: string, max: number): string => {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

/** The last prompt a person typed in these transcript lines, with the answer after it. Null without one. */
export function lastExchange(lines: string[]): Exchange | null {
  const answers: string[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    let line: Line;
    try {
      line = JSON.parse(lines[i]) as Line;
    } catch {
      continue; // blank, half-written, or cut by the tail read
    }
    if (line?.isSidechain === true || line?.isMeta === true || line?.isCompactSummary === true) continue;
    const text = textOf(line?.message?.content).trim();
    if (!text) continue;
    if (line.type === 'assistant') answers.unshift(text);
    // A tagged block is Claude Code's own (a slash command, its output, a task notification).
    else if (line.type === 'user' && !text.startsWith('<')) {
      return { person: clip(text, MAX_PERSON), agent: clip(answers.join('\n'), MAX_AGENT) };
    }
  }
  return null;
}

/** `lastExchange` of a transcript file. Null, never a throw, when it can't be read. */
export async function readLastExchange(path: string): Promise<Exchange | null> {
  try {
    const file = await open(path, 'r');
    try {
      const { size } = await file.stat();
      for (let want = FIRST_TAIL; ; want *= 4) {
        const length = Math.min(size, want);
        const buffer = Buffer.alloc(length);
        await file.read(buffer, 0, length, size - length);
        const found = lastExchange(buffer.toString('utf8').split('\n'));
        if (found || length === size || want >= MAX_TAIL) return found;
      }
    } finally {
      await file.close();
    }
  } catch {
    return null;
  }
}
