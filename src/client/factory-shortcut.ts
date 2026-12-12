import type { FactorySummary } from '../shared/protocol.js';

/**
 * One key or click between a session and the factory board
 * (project/factory-board-shortcut.md): Alt+F both ways, and the terminal header's
 * Factory button with the number of units that need you.
 *
 * A view switch only: the session stays attached behind the board, so nothing here
 * sends `session.attach` or `session.detach`.
 */

/** Alt+F; `terminal.ts` and the document handler share it. */
export function isBoardShortcut(e: KeyboardEvent): boolean {
  return e.altKey && !e.ctrlKey && !e.shiftKey && !e.metaKey && (e.key === 'f' || e.key === 'F');
}

export interface FactoryShortcutHost {
  isBoardOpen(): boolean;
  /** Open the board on this unit's drawer, or as it was left without one. */
  openBoard(unitKey: string | null): void;
  /** Back to what the board covered: the session's terminal, focused, or the welcome screen. */
  closeBoard(): void;
  /** The unit the session on screen holds, or null. */
  heldUnitKey(): string | null;
}

export class FactoryShortcut {
  constructor(private readonly host: FactoryShortcutHost) {}

  /** Wire the header button once. */
  attach(): void {
    document.getElementById('open-factory-btn')?.addEventListener('click', () => this.toggle());
  }

  /**
   * `typing`: a text field has the keyboard. It stops only the way in, as for the other
   * page-wide keys; on the board the key also leaves from Add work or an answer, whose
   * drafts the board keeps.
   */
  toggle(typing = false): void {
    // The board would open, or close, behind the dialog.
    if (document.querySelector('.modal:not(.hidden)')) return;
    if (this.host.isBoardOpen()) this.host.closeBoard();
    else if (!typing) this.host.openBoard(this.host.heldUnitKey());
  }

  /** The button's count, from every pushed summary; null while the socket is down. */
  update(summary: FactorySummary | null): void {
    const button = document.getElementById('open-factory-btn');
    const badge = document.getElementById('open-factory-count');
    if (!button || !badge) return;
    const n = summary?.counts.needsYou ?? 0;
    badge.textContent = n > 0 ? String(n) : '';
    badge.classList.toggle('hidden', n === 0);
    button.title = `Factory board (Alt+F)${n > 0 ? ` · ${n} need${n === 1 ? 's' : ''} you` : ''}`;
    button.setAttribute('aria-label', `Open the factory board${n > 0 ? `, ${n} item${n === 1 ? ' needs' : 's need'} you` : ''}`);
  }
}
