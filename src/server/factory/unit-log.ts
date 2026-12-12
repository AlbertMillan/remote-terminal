import { openSync, readSync, fstatSync, closeSync } from 'fs';
import { join } from 'path';

/**
 * The board drawer's "Log" link (project/factory-board-trims.md): the lines of the
 * live server.log that name one unit, as plain text in a new tab. Factory code logs a
 * unit as `{ unit: '<unit id>' }` (runner.ts, dispatcher.ts) and an item by its feature
 * id, so a line matches when one of its JSON string values is exactly one of the ids.
 */

/** Only the log's tail is read: it rotates every 3 days, and a unit's drawer is about now. */
export const TAIL_BYTES = 4 * 1024 * 1024;
/** At most this many matching lines, newest kept. */
export const MAX_LINES = 500;

const LEVELS: Record<number, string> = { 10: 'TRACE', 20: 'DEBUG', 30: 'INFO', 40: 'WARN', 50: 'ERROR', 60: 'FATAL' };
const DROPPED = new Set(['level', 'time', 'pid', 'hostname', 'msg']);

/** One JSON log line as `2026-12-11 14:05:09 INFO  msg  {fields}`, or null when it names none of the ids. */
export function unitLogLine(line: string, ids: ReadonlySet<string>): string | null {
  // Cheap test first: the id has to appear quoted somewhere in the line.
  if (![...ids].some((id) => line.includes(JSON.stringify(id)))) return null;
  let entry: Record<string, unknown>;
  try {
    entry = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!entry || typeof entry !== 'object' || !Object.values(entry).some((v) => typeof v === 'string' && ids.has(v))) return null;
  const time = typeof entry.time === 'number' ? new Date(entry.time) : null;
  const stamp = time && !Number.isNaN(time.getTime()) ? time.toISOString().replace('T', ' ').slice(0, 19) : '-';
  const level = LEVELS[entry.level as number] ?? String(entry.level ?? '');
  const rest = Object.fromEntries(Object.entries(entry).filter(([k]) => !DROPPED.has(k)));
  return `${stamp} ${level.padEnd(5)} ${String(entry.msg ?? '')}  ${JSON.stringify(rest)}`;
}

/** Every matching line of `text`, oldest first, the newest MAX_LINES kept. */
export function unitLogLines(text: string, ids: readonly string[]): string[] {
  const set = new Set(ids.filter(Boolean));
  if (set.size === 0) return [];
  const out: string[] = [];
  for (const line of text.split('\n')) {
    const shown = unitLogLine(line.trim(), set);
    if (shown) out.push(shown);
  }
  return out.slice(-MAX_LINES);
}

/** The tail of `<dir>/server.log`, from the first whole line; '' when it can't be read. */
export function readLogTail(dir: string, bytes = TAIL_BYTES): string {
  let fd: number | null = null;
  try {
    fd = openSync(join(dir, 'server.log'), 'r');
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString('utf-8');
    return start > 0 ? text.slice(text.indexOf('\n') + 1) : text;
  } catch {
    return '';
  } finally {
    if (fd !== null) closeSync(fd);
  }
}
