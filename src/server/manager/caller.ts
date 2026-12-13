import { basename, isAbsolute } from 'path';
import { pathKey } from '../utils/paths.js';
import { projectAccount } from '../accounts.js';
import { AgentSessionError } from '../agent/agent-common.js';
import { managerSettings } from './settings.js';
import { loadRegistry, type RegistryProject } from '../projects/registry.js';
import { findWorkspaceProject, listBoardCwds } from '../projects/workspace.js';
import type { SessionMetadata } from '../sessions/types.js';
import { MANAGER_ROLE } from './launch.js';

/**
 * Which project an agent route acts on (project/factory-manager.md, feature 2). Every
 * session acts on its own project only: a `cwd` or `project` naming another is 403, as it
 * always was. The manager runs in no project (`<dataDir>/manager/`), so it names one on
 * every call (`--project <name|path>`), and may name any registered project.
 */

export const OWN_PROJECT_ONLY = "A session works only on its own project's factory";

export function isManager(session: Pick<SessionMetadata, 'role'> | null | undefined): boolean {
  return session?.role === MANAGER_ROLE;
}

export interface ProjectLookup {
  /** The project a folder belongs to (agent-common.ts projectForCwd). */
  projectForCwd(cwd: string): RegistryProject | null;
  /** A project by its name or its path; null for none (throws for an ambiguous name). */
  projectNamed?(ref: string): RegistryProject | null;
}

const given = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

/** The name a project goes by: its registry name, else its folder's. */
export function projectName(project: RegistryProject): string {
  return project.name ?? basename(project.cwd);
}

/** Every project the board knows: registered, and the folders discovery rolls up. */
export function knownProjects(): RegistryProject[] {
  const registry = loadRegistry();
  const seen = new Set<string>();
  const out: RegistryProject[] = [];
  for (const cwd of [...registry.projects.map((p) => p.cwd), ...listBoardCwds(registry)]) {
    const project = findWorkspaceProject(cwd);
    if (!project || seen.has(pathKey(project.cwd))) continue;
    seen.add(pathKey(project.cwd));
    out.push(project);
  }
  return out;
}

/**
 * A project by path (any folder in it, a track worktree included) or by name, case
 * ignored. Two projects of one name are refused, naming both paths, never guessed.
 */
export function projectNamed(ref: string, lookup: Pick<ProjectLookup, 'projectForCwd'>, known: () => RegistryProject[] = knownProjects): RegistryProject | null {
  const text = ref.trim();
  if (isAbsolute(text) || /[\\/]/.test(text)) return lookup.projectForCwd(text);
  const matches = known().filter((p) => projectName(p).toLowerCase() === text.toLowerCase());
  if (matches.length > 1) {
    throw new AgentSessionError(409, `Two projects are named ${text}: name one by its path (${matches.map((p) => p.cwd).join(', ')})`);
  }
  return matches[0] ?? null;
}

/**
 * The project a call acts on. Any session but the manager: its own, and a `cwd` or
 * `project` naming another is 403. The manager: the one it names (`project`, else a
 * `cwd`), required, as it is in none.
 */
export function callerProject(
  session: SessionMetadata,
  from: { cwd?: unknown; project?: unknown },
  lookup: ProjectLookup
): RegistryProject {
  const named = (ref: string) => (lookup.projectNamed ? lookup.projectNamed(ref) : projectNamed(ref, lookup));
  if (isManager(session)) {
    const ref = given(from.project) ? from.project : given(from.cwd) ? from.cwd : null;
    if (from.project !== undefined && from.project !== null && typeof from.project !== 'string') {
      throw new AgentSessionError(400, 'project must be a project name or path');
    }
    if (!ref) throw new AgentSessionError(400, 'The manager names the project on every command: --project <name|path>');
    const project = named(ref);
    if (!project) throw new AgentSessionError(404, `No project named ${ref}: see factory status --all`);
    return project;
  }
  const own = lookup.projectForCwd(session.cwd);
  if (!own) throw new AgentSessionError(404, 'This session is not in a project with a plan');
  for (const ref of [from.cwd, from.project]) {
    if (ref === undefined || ref === null || ref === '') continue;
    let other: RegistryProject | null = null;
    try {
      other = typeof ref === 'string' ? (ref === from.cwd ? lookup.projectForCwd(ref) : named(ref)) : null;
    } catch {
      other = null;
    }
    if (!other || pathKey(other.cwd) !== pathKey(own.cwd)) throw new AgentSessionError(403, OWN_PROJECT_ONLY);
  }
  return own;
}

/**
 * Take and start on a project of another Claude account: refused for the manager, as a
 * session runs under its caller's account and the manager's is its own (403, naming both).
 * Every other session is in its project, so this never refuses it.
 */
export function refuseOtherAccount(session: SessionMetadata, project: RegistryProject, action: 'take' | 'start'): void {
  if (!isManager(session)) return;
  const account = projectAccount(project.cwd);
  if (account !== session.account) {
    throw new AgentSessionError(
      403,
      `${projectName(project)} runs under the ${account} account and the manager under ${session.account}: it cannot ${action === 'take' ? 'take over its work' : 'start a session there'}. Release, retry, approve or escalate instead`
    );
  }
}

/** Always the user's (project/factory-manager.md): refused for the manager on every agent route that does it. */
export function refuseForManager(session: SessionMetadata | null | undefined, what: string): void {
  if (isManager(session)) throw new AgentSessionError(403, `${what} is always the user's: escalate it to them instead`);
}

export const MAX_REASON = 1000;

/**
 * The manager gives a reason for every action (`--reason`, 400 without), logged with it
 * (manager/decisions.ts), and takes none while paused (409; feature 5). Any other session's
 * calls are unchanged: a reason it sends is kept, none is needed. Every agent route that acts
 * calls this first, so a paused or reasonless manager changes nothing.
 */
export function actionReason(session: SessionMetadata, body: { reason?: unknown }): string | null {
  if (isManager(session) && managerSettings().paused) {
    throw new AgentSessionError(409, 'The manager is paused: events queue, and it takes no factory action until the user resumes it');
  }
  const raw = body.reason;
  if (raw !== undefined && raw !== null && (typeof raw !== 'string' || raw.length > MAX_REASON)) {
    throw new AgentSessionError(400, `reason must be text of at most ${MAX_REASON} characters`);
  }
  const reason = typeof raw === 'string' && raw.trim() ? raw.trim() : null;
  if (isManager(session) && !reason) {
    throw new AgentSessionError(400, 'The manager gives a reason for every action: --reason "<why>"');
  }
  return reason;
}
