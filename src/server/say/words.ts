import { getDatabase } from '../db/schema.js';

/**
 * What became of each vague word, per project (project/say-it-right.md): how often a term was
 * used for it, how often its underline was ignored, and the term last chosen. The underline
 * stays quiet for a word ignored twice, and Haiku is told the last choice.
 */

export interface SayWords {
  /** The words of `sentence` a term was chosen for before, with that term. */
  chosenBefore(projectCwd: string, sentence: string): { word: string; term: string }[];
  /** Whether `word` may be underlined in this session: not after one underline, nor once ignored twice. */
  mayUnderline(projectCwd: string, sessionId: string, word: string): boolean;
  underlined(sessionId: string, word: string): void;
  /** `term` null: the person's own words were used. */
  used(projectCwd: string, word: string, term: string | null): void;
  ignored(projectCwd: string, word: string): void;
}

const IGNORED_ENOUGH = 2;
/** A project has tens of these; the limit only bounds the prompt's scan. */
const MAX_WORDS = 500;

const key = (word: string): string => word.trim().toLowerCase();

export const sayWords: SayWords = {
  chosenBefore(projectCwd, sentence) {
    const rows = getDatabase()
      .prepare('SELECT word, last_term FROM say_words WHERE project_cwd = ? AND last_term IS NOT NULL ORDER BY updated_at DESC LIMIT ?')
      .all(projectCwd, MAX_WORDS) as { word: string; last_term: string }[];
    const text = ` ${sentence.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ')} `;
    return rows.filter((r) => text.includes(` ${r.word.replace(/[^\p{L}\p{N}]+/gu, ' ')} `)).slice(0, 5).map((r) => ({ word: r.word, term: r.last_term }));
  },
  mayUnderline(projectCwd, sessionId, word) {
    const db = getDatabase();
    if (db.prepare('SELECT 1 FROM say_underlines WHERE session_id = ?').get(sessionId)) return false;
    const row = db.prepare('SELECT ignored FROM say_words WHERE project_cwd = ? AND word = ?').get(projectCwd, key(word)) as { ignored: number } | undefined;
    return (row?.ignored ?? 0) < IGNORED_ENOUGH;
  },
  underlined(sessionId, word) {
    getDatabase().prepare('INSERT OR IGNORE INTO say_underlines (session_id, word) VALUES (?, ?)').run(sessionId, key(word));
  },
  used(projectCwd, word, term) {
    getDatabase()
      .prepare(
        `INSERT INTO say_words (project_cwd, word, used, last_term) VALUES (?, ?, 1, ?)
         ON CONFLICT (project_cwd, word) DO UPDATE SET used = used + 1, last_term = COALESCE(excluded.last_term, last_term), updated_at = CURRENT_TIMESTAMP`
      )
      .run(projectCwd, key(word), term);
  },
  ignored(projectCwd, word) {
    getDatabase()
      .prepare(
        `INSERT INTO say_words (project_cwd, word, ignored) VALUES (?, ?, 1)
         ON CONFLICT (project_cwd, word) DO UPDATE SET ignored = ignored + 1, updated_at = CURRENT_TIMESTAMP`
      )
      .run(projectCwd, key(word));
  },
};
