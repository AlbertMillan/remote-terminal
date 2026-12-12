import { requestJson } from './api.js';

/**
 * Settings → Factory: who decides a unit's review, the escalation rules, the review
 * granularity, the engine's dispatch limits, and how tracks split into lanes. Kept in the
 * server's config like the session limits (session-limit-setting.ts); see
 * src/server/factory/review-settings.ts and limits.ts.
 */

type ReviewMode = 'agent' | 'agent-escalate' | 'me';
type Granularity = 'track' | 'feature';
type RuleKey = 'sensitivePaths' | 'largeDiff' | 'fixLoops' | 'assumptions' | 'newDependency';

/** GET and PUT /api/factory/settings answer with this. */
interface FactorySettingsView {
  mode: ReviewMode;
  rules: Record<RuleKey, boolean>;
  largeDiffLines: number;
  granularity: Granularity;
  largeDiffRange: { min: number; max: number };
  fixLoopMax: number;
  limits: Record<string, number>;
  limitRanges: Record<string, { min: number; max: number }>;
  split: 'auto' | 'never';
  trackReview: 'agent' | 'me' | 'skip';
  summaryModel: 'haiku' | 'sonnet' | 'opus';
  /** Tokens a factory run's context may reach before it is compacted; 0 = no cap. */
  contextCap: number;
  contextCapRange: { min: number; max: number };
  /** Times a run stopped at the step timeout is continued at once. */
  timeoutContinuations: number;
  continuationsRange: { min: number; max: number };
  /** The small-item fast path is on (server factory/small-item.ts). */
  smallItems: boolean;
  /** Changed lines past which a small item gets the full checks back. */
  smallItemLines: number;
  smallItemLinesRange: { min: number; max: number };
  /** Park a unit as stuck once one file had findings in this many check rounds running. */
  stuckByFile: boolean;
  stuckByFileRounds: number;
  stuckByFileRoundsRange: { min: number; max: number };
  /** Seats and Back-to-back (src/server/factory/seats.ts). */
  seats?: { total: number; backToBack: boolean };
  seatsRange?: { min: number; max: number };
}

/** Number fields of `factory.runs` (run-settings.ts): the input, its key and its range. */
const RUN_NUMBERS: {
  inputId: string;
  key: 'contextCap' | 'timeoutContinuations' | 'smallItemLines' | 'stuckByFileRounds';
  range: 'contextCapRange' | 'continuationsRange' | 'smallItemLinesRange' | 'stuckByFileRoundsRange';
}[] = [
  { inputId: 'setting-factory-context-cap', key: 'contextCap', range: 'contextCapRange' },
  { inputId: 'setting-factory-timeout-continuations', key: 'timeoutContinuations', range: 'continuationsRange' },
  { inputId: 'setting-factory-small-item-lines', key: 'smallItemLines', range: 'smallItemLinesRange' },
  { inputId: 'setting-factory-stuck-rounds', key: 'stuckByFileRounds', range: 'stuckByFileRoundsRange' },
];

const RULES: { key: RuleKey; inputId: string }[] = [
  { key: 'sensitivePaths', inputId: 'setting-factory-rule-sensitive' },
  { key: 'largeDiff', inputId: 'setting-factory-rule-large-diff' },
  { key: 'fixLoops', inputId: 'setting-factory-rule-fix-loops' },
  { key: 'assumptions', inputId: 'setting-factory-rule-assumptions' },
  { key: 'newDependency', inputId: 'setting-factory-rule-new-dependency' },
];


const REQUEST_TIMEOUT_MS = 10_000;

/**
 * A limit as its field shows it: "3,000,000" for a `data-format="thousands"` field (the
 * token cap, a text input so the separators can show), the bare number otherwise.
 */
export function formatLimit(input: HTMLInputElement, value: number): string {
  return input.dataset.format === 'thousands' ? value.toLocaleString('en-US') : String(value);
}

/** A limit field's text with its separators (commas, spaces, underscores) dropped, for Number(). */
export function limitText(input: HTMLInputElement): string {
  const raw = input.value.trim();
  return input.dataset.format === 'thousands' ? raw.replace(/[,\s_]/g, '') : raw;
}

export class FactorySetting {
  private saved: FactorySettingsView | null = null;
  private loadId = 0;
  private pending: Promise<boolean> | null = null;

  private radios(name: string): HTMLInputElement[] {
    return [...document.querySelectorAll<HTMLInputElement>(`input[name="${name}"]`)];
  }

  private modeRadios = () => this.radios('factory-review-mode');
  private granularityRadios = () => this.radios('factory-review-granularity');
  private splitRadios = () => this.radios('factory-split');
  private trackReviewRadios = () => this.radios('factory-track-review');
  private summaryModelRadios = () => this.radios('factory-summary-model');

  /** One input per limit, keyed by its `data-limit`: a number, or a checkbox for a 0/1 limit (on is 1). */
  private limitInputs(): HTMLInputElement[] {
    return [...document.querySelectorAll<HTMLInputElement>('input[data-limit]')];
  }

  private rules(): { key: RuleKey; input: HTMLInputElement }[] {
    return RULES.flatMap(({ key, inputId }) => {
      const input = document.getElementById(inputId) as HTMLInputElement | null;
      return input ? [{ key, input }] : [];
    });
  }

  private lines = () => document.getElementById('setting-factory-large-diff') as HTMLInputElement | null;
  private seatsInput = () => document.getElementById('setting-factory-seats-total') as HTMLInputElement | null;
  private backToBack = () => document.getElementById('setting-factory-back-to-back') as HTMLInputElement | null;
  private smallItems = () => document.getElementById('setting-factory-small-items') as HTMLInputElement | null;
  private stuckByFile = () => document.getElementById('setting-factory-stuck-file') as HTMLInputElement | null;
  private runNumbers(): { key: (typeof RUN_NUMBERS)[number]['key']; range: (typeof RUN_NUMBERS)[number]['range']; input: HTMLInputElement }[] {
    return RUN_NUMBERS.flatMap(({ inputId, key, range }) => {
      const input = document.getElementById(inputId) as HTMLInputElement | null;
      return input ? [{ key, range, input }] : [];
    });
  }

  private all(): HTMLInputElement[] {
    const lines = this.lines();
    const seats = this.seatsInput();
    const backToBack = this.backToBack();
    const small = this.smallItems();
    const stuck = this.stuckByFile();
    return [
      ...(seats ? [seats] : []),
      ...(small ? [small] : []),
      ...(stuck ? [stuck] : []),
      ...(backToBack ? [backToBack] : []),
      ...this.runNumbers().map((r) => r.input),
      ...this.modeRadios(),
      ...this.granularityRadios(),
      ...this.splitRadios(),
      ...this.trackReviewRadios(),
      ...this.summaryModelRadios(),
      ...this.rules().map((r) => r.input),
      ...(lines ? [lines] : []),
      ...this.limitInputs(),
    ];
  }

  private setStatus(text: string): void {
    const status = document.getElementById('setting-factory-status');
    if (status) status.textContent = text;
  }

  /** The rules only act in "agent, escalate when risky": greyed out otherwise. */
  updateRulesEnabled(): void {
    if (!this.saved) return;
    const mode = this.modeRadios().find((r) => r.checked)?.value;
    const on = mode === 'agent-escalate';
    document.getElementById('setting-factory-rules')?.classList.toggle('disabled', !on);
    for (const { input } of this.rules()) input.disabled = !on;
    // The line limit is nested under "The diff is large": off with it.
    const largeDiff = document.getElementById('setting-factory-rule-large-diff') as HTMLInputElement | null;
    const linesOn = on && (largeDiff?.checked ?? true);
    document.getElementById('setting-factory-large-diff-row')?.classList.toggle('disabled', !linesOn);
    const lines = this.lines();
    if (lines) lines.disabled = !linesOn;
  }

  /** The round count is nested under its checkbox: off with it. Every review mode runs the checks, so no mode greys them. */
  updateStuckEnabled(): void {
    if (!this.saved) return;
    const on = this.stuckByFile()?.checked ?? false;
    document.getElementById('setting-factory-stuck-rounds-row')?.classList.toggle('disabled', !on);
    const rounds = document.getElementById('setting-factory-stuck-rounds') as HTMLInputElement | null;
    if (rounds) rounds.disabled = !on;
  }

  private showLimits(view: FactorySettingsView): void {
    for (const input of this.limitInputs()) {
      const key = input.dataset.limit as string;
      const range = view.limitRanges?.[key];
      if (range) {
        input.min = String(range.min);
        input.max = String(range.max);
      }
      if (typeof view.limits?.[key] === 'number') {
        if (input.type === 'checkbox') input.checked = view.limits[key] === 1;
        else input.value = formatLimit(input, view.limits[key]);
      }
      input.disabled = false;
    }
  }

  private showSeats(view: FactorySettingsView): void {
    const input = this.seatsInput();
    if (input && view.seats) {
      if (view.seatsRange) {
        input.min = String(view.seatsRange.min);
        input.max = String(view.seatsRange.max);
      }
      input.value = String(view.seats.total);
      input.disabled = false;
    }
    const backToBack = this.backToBack();
    if (backToBack && view.seats) {
      backToBack.checked = view.seats.backToBack;
      backToBack.disabled = false;
    }
  }

  /** What changed in Seats and Back-to-back, or null. */
  private seatChanges(saved: FactorySettingsView): Record<string, unknown> | null {
    if (!saved.seats) return null;
    const out: Record<string, unknown> = {};
    const input = this.seatsInput();
    if (input) {
      const raw = input.value.trim();
      // An empty or fractional field reaches the server's check, whose message names the range.
      if (raw === '' || Number(raw) !== saved.seats.total) out.total = raw === '' ? null : Number(raw);
    }
    const backToBack = this.backToBack();
    if (backToBack && backToBack.checked !== saved.seats.backToBack) out.backToBack = backToBack.checked;
    return Object.keys(out).length > 0 ? out : null;
  }

  private checkRadios(radios: HTMLInputElement[], value: string): void {
    for (const r of radios) {
      r.checked = r.value === value;
      r.disabled = false;
    }
  }

  /** Called when the Settings modal opens. The fields stay disabled until the server answers. */
  async refresh(): Promise<void> {
    const id = ++this.loadId;
    const fields = this.all();
    if (fields.length === 0) return;
    this.saved = null;
    for (const input of fields) input.disabled = true;
    this.setStatus('');
    if (this.pending) await this.pending;
    if (id !== this.loadId) return;
    try {
      const response = await fetch('/api/factory/settings', { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const body = (await response.json()) as FactorySettingsView;
      if (id !== this.loadId) return;
      this.saved = body;
      this.checkRadios(this.modeRadios(), body.mode);
      this.checkRadios(this.granularityRadios(), body.granularity);
      this.checkRadios(this.splitRadios(), body.split);
      this.checkRadios(this.trackReviewRadios(), body.trackReview);
      this.checkRadios(this.summaryModelRadios(), body.summaryModel);
      for (const { key, input } of this.rules()) input.checked = body.rules?.[key] === true;
      const lines = this.lines();
      if (lines) {
        lines.min = String(body.largeDiffRange.min);
        lines.max = String(body.largeDiffRange.max);
        lines.value = String(body.largeDiffLines);
      }
      for (const { key, range, input } of this.runNumbers()) {
        if (typeof body[key] !== 'number') continue;
        // The context cap's 0 (no cap) sits below its range's floor, so every field's own min is 0.
        input.min = '0';
        if (body[range]) input.max = String(body[range].max);
        input.value = String(body[key]);
        input.disabled = false;
      }
      const small = this.smallItems();
      if (small && typeof body.smallItems === 'boolean') {
        small.checked = body.smallItems;
        small.disabled = false;
      }
      const stuck = this.stuckByFile();
      if (stuck && typeof body.stuckByFile === 'boolean') {
        stuck.checked = body.stuckByFile;
        stuck.disabled = false;
      }
      this.updateStuckEnabled();
      const loops = document.getElementById('setting-factory-fix-loops');
      if (loops) loops.textContent = String(body.fixLoopMax);
      this.showLimits(body);
      this.showSeats(body);
      this.updateRulesEnabled();
    } catch {
      if (id !== this.loadId) return;
      this.setStatus('Could not read the factory settings from the server.');
    }
  }

  /** Saves what changed. False means it was refused, and the modal should stay open to say why. */
  save(): Promise<boolean> {
    const run = this.send();
    this.pending = run;
    void run.finally(() => {
      if (this.pending === run) this.pending = null;
    });
    return run;
  }

  private async send(): Promise<boolean> {
    const saved = this.saved;
    if (!saved) return true;
    const changes: Record<string, unknown> = {};
    const mode = this.modeRadios().find((r) => r.checked)?.value;
    if (mode && mode !== saved.mode) changes.mode = mode;
    const granularity = this.granularityRadios().find((r) => r.checked)?.value;
    if (granularity && granularity !== saved.granularity) changes.granularity = granularity;
    const split = this.splitRadios().find((r) => r.checked)?.value;
    if (split && split !== saved.split) changes.split = split;
    const trackReview = this.trackReviewRadios().find((r) => r.checked)?.value;
    if (trackReview && trackReview !== saved.trackReview) changes.trackReview = trackReview;
    const summaryModel = this.summaryModelRadios().find((r) => r.checked)?.value;
    if (summaryModel && summaryModel !== saved.summaryModel) changes.summaryModel = summaryModel;
    for (const { key, input } of this.runNumbers()) {
      if (typeof saved[key] !== 'number') continue;
      const raw = input.value.trim();
      // An empty or fractional field reaches the server's check, whose message names the range.
      if (raw === '' || Number(raw) !== saved[key]) changes[key] = raw === '' ? null : Number(raw);
    }
    const small = this.smallItems();
    if (small && typeof saved.smallItems === 'boolean' && small.checked !== saved.smallItems) changes.smallItems = small.checked;
    const stuck = this.stuckByFile();
    if (stuck && typeof saved.stuckByFile === 'boolean' && stuck.checked !== saved.stuckByFile) changes.stuckByFile = stuck.checked;
    const limits: Record<string, number | null> = {};
    for (const input of this.limitInputs()) {
      const key = input.dataset.limit as string;
      // A limit this server does not know (an older one) is not sent.
      if (typeof saved.limits?.[key] !== 'number') continue;
      if (input.type === 'checkbox') {
        const on = input.checked ? 1 : 0;
        if (on !== saved.limits[key]) limits[key] = on;
        continue;
      }
      const raw = limitText(input);
      // An empty or fractional field reaches the server's check, whose message names the range.
      if (raw === '' || Number(raw) !== saved.limits?.[key]) limits[key] = raw === '' ? null : Number(raw);
    }
    if (Object.keys(limits).length > 0) changes.limits = limits;
    const seats = this.seatChanges(saved);
    if (seats) changes.seats = seats;
    const rules: Partial<Record<RuleKey, boolean>> = {};
    for (const { key, input } of this.rules()) {
      if (input.checked !== (saved.rules?.[key] === true)) rules[key] = input.checked;
    }
    if (Object.keys(rules).length > 0) changes.rules = rules;
    const lines = this.lines();
    if (lines && (lines.value.trim() === '' || Number(lines.value) !== saved.largeDiffLines)) {
      // An empty or fractional field reaches the server's check, whose message names the range.
      changes.largeDiffLines = lines.value.trim() === '' ? null : Number(lines.value);
    }
    if (Object.keys(changes).length === 0) return true;
    this.setStatus('');
    const result = await requestJson<Partial<FactorySettingsView>>('/api/factory/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(changes),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (result.status === 0) {
      this.setStatus(
        result.timedOut
          ? 'The server did not answer in time; the factory settings may not have been saved.'
          : 'Could not reach the server to save the factory settings.'
      );
      return false;
    }
    if (!result.ok) {
      this.setStatus(result.data.error || `Could not save the factory settings (HTTP ${result.status}).`);
      return false;
    }
    this.saved = 'mode' in result.data ? (result.data as FactorySettingsView) : saved;
    return true;
  }
}
