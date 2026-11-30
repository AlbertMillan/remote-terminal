import type { FactoryFiled, FactoryReporter } from '../../shared/protocol.js';
import { listIntake, NO_ORIGIN, type IntakeRecord, type IntakeReporter } from './intake-store.js';
import { sessionLiveness } from './session-claims.js';
import { listDependencies } from './store.js';

/**
 * What the board shows of a filed item (project/review-follow-ups.md): its
 * source, who reported it (its own report and those of merged duplicates,
 * each session named), and the other items of its likely-duplicate group.
 * Read from the store in two queries per project, never from PROJECT.md.
 */

function toReporter(r: IntakeReporter, nameOf: (id: string) => string | null): FactoryReporter {
  return {
    featureId: r.featureId,
    source: r.source,
    fromFeatures: r.fromFeatures,
    unitId: r.origin.unitId,
    stage: r.origin.stage,
    runId: r.origin.runId,
    sessionId: r.origin.sessionId,
    sessionName: r.origin.sessionId ? nameOf(r.origin.sessionId) : null,
    at: r.at,
  };
}

/**
 * The filed info of each of `featureIds` (a project's triage items, or its
 * backlogged ones); `groupPeers` are the items a duplicate counts among
 * (the triage items), defaulting to `featureIds`.
 */
export function filedInfo(projectCwd: string, featureIds: string[], groupPeers: string[] = featureIds): Map<string, FactoryFiled> {
  const out = new Map<string, FactoryFiled>();
  if (featureIds.length === 0) return out;
  const rows = listIntake(projectCwd, [...new Set([...featureIds, ...groupPeers])]);
  const from = new Map<string, string[]>();
  for (const d of listDependencies(projectCwd)) {
    if (d.type === 'discovered-from') from.set(d.fromFeature, [...(from.get(d.fromFeature) ?? []), d.toFeature]);
  }
  const live = sessionLiveness();
  const nameOf = (id: string) => {
    try {
      return live.nameOf(id);
    } catch {
      return null;
    }
  };
  for (const id of featureIds) {
    const row: IntakeRecord | undefined = rows.get(id);
    const own: IntakeReporter = {
      featureId: id,
      source: row?.source ?? 'intake',
      origin: row?.origin ?? NO_ORIGIN,
      fromFeatures: from.get(id) ?? [],
      at: row?.createdAt ?? '',
    };
    const group = row?.dupGroup ?? null;
    out.set(id, {
      source: own.source,
      severity: row?.severity ?? null,
      file: row?.file ?? null,
      line: row?.line ?? null,
      reporters: [own, ...(row?.mergedSources ?? [])].map((r) => toReporter(r, nameOf)),
      dupGroup: group,
      duplicates: group ? groupPeers.filter((p) => p !== id && rows.get(p)?.dupGroup === group) : [],
    });
  }
  return out;
}
