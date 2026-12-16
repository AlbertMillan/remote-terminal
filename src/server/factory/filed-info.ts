import type { FactoryBacklogItem, FactoryCancelledItem, FactoryFiled, FactoryMergedImages, FactoryReportContext, FactoryReporter } from '../../shared/protocol.js';
import { pathKey } from '../utils/paths.js';
import { listBacklogged, listIntake, ownReport, type IntakeRecord, type IntakeReporter } from './intake-store.js';
import { attachmentNames } from './attachments.js';
import { splitReportDetail } from './report.js';
import { sessionLiveness } from './session-claims.js';
import { listDependencies, listItems } from './store.js';
import { isTrackWorkflow } from './templates.js';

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
    const own: IntakeReporter = ownReport(id, row, from.get(id) ?? []);
    const group = row?.dupGroup ?? null;
    out.set(id, {
      source: own.source,
      severity: row?.severity ?? null,
      file: row?.file ?? null,
      line: row?.line ?? null,
      reporters: [own, ...(row?.mergedSources ?? [])].map((r) => toReporter(r, nameOf)),
      duplicates: group ? groupPeers.filter((p) => p !== id && rows.get(p)?.dupGroup === group) : [],
    });
  }
  return out;
}

/**
 * What the drawer shows of an item as filed: its text, a bug report's context and images
 * (report.ts), and the images each duplicate merged into it brought.
 */
export interface FiledBody {
  text: string;
  context: FactoryReportContext[];
  images: string[];
  mergedImages: FactoryMergedImages[];
}

/** What was seen, as filed (a finding's body, a bug report), of those of `featureIds` that have text or images, by feature id. */
export function filedDetails(projectCwd: string, featureIds: string[]): Map<string, FiledBody> {
  const out = new Map<string, FiledBody>();
  for (const [id, row] of listIntake(projectCwd, featureIds)) {
    const mergedImages = row.mergedSources.flatMap((r) =>
      r.finding?.attachments ? [{ featureId: r.featureId, title: r.finding.title, images: attachmentNames(r.finding.attachments) }] : []
    );
    const merged = new Set(row.mergedSources.flatMap((r) => r.finding?.attachments ?? []));
    const images = attachmentNames(row.attachments.filter((p) => !merged.has(p)));
    if (!row.detail && images.length === 0 && mergedImages.length === 0) continue;
    if (row.source !== 'bug' || !row.detail) {
      out.set(id, { text: row.detail ?? '', context: [], images, mergedImages });
      continue;
    }
    const { description, context } = splitReportDetail(row.detail);
    out.set(id, { text: description, context, images, mergedImages });
  }
  return out;
}

/** The resolve notes of those of `featureIds` resolved from triage (triage.ts), by feature id. */
export function resolutionNotes(projectCwd: string, featureIds: string[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const [id, row] of listIntake(projectCwd, featureIds)) if (row.resolutionNote) out.set(id, row.resolutionNote);
  return out;
}

/**
 * The backlog the board lists (FactorySummary.backlog): backlogged items whose
 * line is still in the plan, oldest first. `titlesOf` is the board's title
 * cache; an item whose line is gone is left out (there is nothing to send on).
 */
export function backlogList(
  projectCwd: string | undefined,
  nameOf: (cwd: string) => string,
  titlesOf: (cwd: string, ids: string[]) => Map<string, string>,
  trackOf: (cwd: string, featureId: string) => string
): FactoryBacklogItem[] {
  const all = listBacklogged(projectCwd);
  type Entry = { cwd: string; ids: string[]; at: Map<string, string> };
  const byProject = new Map<string, Entry>();
  for (const b of all) {
    const pk = pathKey(b.projectCwd);
    const entry: Entry = byProject.get(pk) ?? { cwd: b.projectCwd, ids: [], at: new Map<string, string>() };
    entry.ids.push(b.featureId);
    entry.at.set(b.featureId, b.at);
    byProject.set(pk, entry);
  }
  const out: FactoryBacklogItem[] = [];
  for (const { cwd, ids, at } of byProject.values()) {
    const titles = titlesOf(cwd, ids);
    const triage = listItems({ projectCwd: cwd, status: ['triage'] }).map((i) => i.featureId);
    const info = filedInfo(cwd, ids, triage);
    for (const id of ids) {
      const title = titles.get(id);
      const filed = info.get(id);
      if (!title || !filed) continue;
      out.push({ projectCwd: cwd, projectName: nameOf(cwd), featureId: id, title, trackName: trackOf(cwd, id), backloggedAt: at.get(id) ?? '', filed });
    }
  }
  return out.sort((a, b) => a.backloggedAt.localeCompare(b.backloggedAt));
}

/** How many cancelled items the board lists, newest first: an older one is found by its line in the plan. */
export const CANCELLED_SHOWN = 50;

/**
 * The cancelled loose items that can be reopened (triage.ts `reopenItem`), newest first.
 * `pendingTitles` are a project's plan lines not yet ticked: an item whose line is gone
 * (dismissed, merged into another) or done has nothing to reopen. Backlogged ones are the backlog's.
 */
export function cancelledList(
  projectCwd: string | undefined,
  nameOf: (cwd: string) => string,
  pendingTitles: (cwd: string) => Map<string, string>
): FactoryCancelledItem[] {
  const backlogged = new Set(listBacklogged(projectCwd).map((b) => `${pathKey(b.projectCwd)}|${b.featureId}`));
  return listItems({ ...(projectCwd !== undefined ? { projectCwd } : {}), status: ['cancelled'] })
    .filter((i) => !isTrackWorkflow(i.workflow) && !backlogged.has(`${pathKey(i.projectCwd)}|${i.featureId}`))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .flatMap((i) => {
      const title = pendingTitles(i.projectCwd).get(i.featureId);
      return title === undefined
        ? []
        : [{ projectCwd: i.projectCwd, projectName: nameOf(i.projectCwd), featureId: i.featureId, title, trackName: i.trackName, cancelledAt: i.updatedAt }];
    })
    .slice(0, CANCELLED_SHOWN);
}
