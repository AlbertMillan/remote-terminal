import { readProjectDoc } from '../projects/project-store.js';
import { readQaDoc } from './qa-doc.js';

/**
 * The check commands the project declares at `cwd`: QA.md's `commands:`, then PROJECT.md's
 * `verify:`, each once. The factory's verify step and the merge queue both read this one:
 * when the step read only PROJECT.md, a project declaring its checks in QA.md had every unit
 * marked `verify: pass` with nothing run. Only commands: the QA flows need an agent and a
 * driver.
 */
export function declaredCommands(cwd: string): string[] {
  const qa = readQaDoc(cwd);
  const state = readProjectDoc({ cwd });
  return [...new Set([...(qa?.commands ?? []), ...(state.exists ? state.doc.frontmatter.verify : [])])];
}
