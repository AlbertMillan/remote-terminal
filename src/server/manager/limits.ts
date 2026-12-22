import { AgentSessionError } from '../agent/agent-common.js';
import { CHAIN_LIMIT, followUpChain, sweepIn, type ChainChoice } from '../factory/follow-up-chain.js';
import { getItem } from '../factory/store.js';
import { unitIdFor } from '../factory/run-state.js';
import { isTrackWorkflow } from '../factory/templates.js';
import { unitStop } from '../factory/unit-actions.js';
import type { SessionMetadata } from '../sessions/types.js';
import { isManager } from './caller.js';
import { interventionsSince, recordDecision, type Decision } from './decisions.js';
import { unitFeatureIds } from './events.js';
import { managerSettings } from './settings.js';

/**
 * The manager's limits (project/factory-manager.md, feature 5): a cap on its interventions per
 * item, reset by any action of the user's on it, and `escalate`, which is never capped. Checked
 * on the agent routes before the action, so a refused one changes nothing. Pause is checked
 * with the reason (caller.ts actionReason), on every action it takes.
 */

/** The unit of `featureId`, and its features, read before an action closes them. */
export function unitOfFeature(projectCwd: string, featureId: string): { unitId: string; featureIds: string[] } {
  const item = getItem(projectCwd, featureId);
  if (!item) return { unitId: featureId, featureIds: [featureId] };
  const unitId = unitIdFor(item, isTrackWorkflow(item.workflow));
  return { unitId, featureIds: unitFeatureIds(projectCwd, unitId) };
}

/** 409 for the manager past its interventions on the unit of `featureId`; any other caller passes. */
export function refuseOverCap(session: Pick<SessionMetadata, 'role'>, projectCwd: string, featureId: string): void {
  if (!isManager(session)) return;
  const cap = managerSettings().interventionsPerItem;
  const { unitId } = unitOfFeature(projectCwd, featureId);
  const used = interventionsSince(projectCwd, unitId);
  if (used >= cap) {
    throw new AgentSessionError(
      409,
      `${used} of ${cap} interventions used on ${featureId}: escalate instead (node "$CLAUDE_REMOTE_CLI" factory escalate ${featureId} "<question>" --suggest "<answer>")`
    );
  }
}

/**
 * Settings → Manager → Mockups and Shaping questions, enforced: by default approving or
 * sending back a mockup, and answering a shaping question, are the user's. The manager is
 * refused (409) and escalates instead; any other caller passes.
 */
export function refuseUserCall(session: Pick<SessionMetadata, 'role'>, projectCwd: string, featureId: string, action: string): void {
  if (!isManager(session)) return;
  const settings = managerSettings();
  if (action === 'answer' && settings.questions !== 'answer') {
    throw new AgentSessionError(
      409,
      `Shaping questions are the user's (Settings → Manager → Shaping questions: it asks you): escalate it with your suggested answer instead (node "$CLAUDE_REMOTE_CLI" factory escalate ${featureId} "<question>" --suggest "<answer>")`
    );
  }
  if ((action === 'approve' || action === 'changes') && settings.mockups !== 'approve') {
    const stop = unitStop(projectCwd, featureId);
    if (stop?.parked && stop.step === 'mockup' && (stop.kind === null || stop.kind === 'mockup')) {
      throw new AgentSessionError(
        409,
        `Mockups are the user's (Settings → Manager → Mockups: it asks you): escalate it with your opinion instead (node "$CLAUDE_REMOTE_CLI" factory escalate ${featureId} "<question>" --suggest "<your opinion>")`
      );
    }
  }
}

/** What accepting this waiting follow-up takes, for the manager; null when it is early in its chain. */
export function chainNeeds(projectCwd: string, featureId: string): { text: string; swept: boolean } | null {
  if (getItem(projectCwd, featureId)?.status !== 'triage') return null;
  const chain = followUpChain(projectCwd, featureId);
  if (chain.length < CHAIN_LIMIT) return null;
  const trail = `${featureId} is follow-up ${chain.length} in a row (${[...chain].reverse().join(' → ')})`;
  const swept = sweepIn(projectCwd, chain);
  return swept
    ? { swept: true, text: `${trail} and ${swept} already swept for this: backlog it for the user, or accept --one-off if it is a different problem` }
    : { swept: false, text: `${trail}: accept --sweep to fix every place with this problem in one item, or --one-off if it is a different problem from theirs` };
}

/**
 * The manager's accept of a late follow-up says `sweep` or `one-off` (factory/follow-up-chain.ts),
 * 409 without, and takes no second sweep in one chain. Any other caller passes: the user decides.
 */
export function refuseChained(session: Pick<SessionMetadata, 'role'>, projectCwd: string, featureId: string, choice: ChainChoice | undefined): void {
  if (!isManager(session) || choice === 'one-off') return;
  const needs = chainNeeds(projectCwd, featureId);
  if (needs && (needs.swept || choice === undefined)) throw new AgentSessionError(409, needs.text);
}

export const MAX_QUESTION = 2000;

/**
 * `cr factory escalate`: an `asked` decision on the unit, open until the user acts on it. It
 * puts the unit in the board's needs-you with the question, and the caller pushes it.
 */
export function escalate(
  session: SessionMetadata,
  projectCwd: string,
  featureId: string,
  body: { question?: unknown; suggest?: unknown }
): Decision {
  if (!isManager(session)) throw new AgentSessionError(403, 'Only the factory manager escalates; a session asks its user in its own terminal');
  const { question, suggest } = body;
  if (typeof question !== 'string' || !question.trim()) throw new AgentSessionError(400, 'Ask one question: factory escalate <id> "<question>"');
  if (question.length > MAX_QUESTION) throw new AgentSessionError(400, `The question must be at most ${MAX_QUESTION} characters`);
  if (suggest !== undefined && (typeof suggest !== 'string' || suggest.length > MAX_QUESTION)) {
    throw new AgentSessionError(400, `--suggest must be text of at most ${MAX_QUESTION} characters`);
  }
  if (!getItem(projectCwd, featureId)) throw new AgentSessionError(404, `${featureId} is not a factory item of this project`);
  const unit = unitOfFeature(projectCwd, featureId);
  const decision = recordDecision({
    projectCwd,
    ...unit,
    action: 'escalate',
    reason: question,
    note: typeof suggest === 'string' ? suggest : null,
    kind: 'asked',
    by: session.id,
  });
  if (!decision) throw new AgentSessionError(500, 'The escalation could not be recorded');
  return decision;
}
