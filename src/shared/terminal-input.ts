/**
 * Whose a chunk of terminal input is. A terminal answers the program's queries and reports the
 * mouse through the same channel as typing, so everything that asks "did the user do this"
 * (Say It Right, the manager's wake-up, the viewer resync) asks here. The Android app has a
 * Kotlin copy (`TerminalInput.kt`); tests/fixtures/protocol/terminal-input.json holds both to
 * the same answers. It imports nothing: the client and the server both load it.
 */

/**
 * - `auto`: nobody did anything: focus in/out, a reply to a query, the mouse moving.
 * - `mouse`: a click, release or wheel. A person, but not typing.
 * - `typed`: everything else: keys and pastes.
 */
export type TerminalInputKind = 'auto' | 'mouse' | 'typed';

/**
 * One whole report: focus; device attributes, cursor position, status and window size; mode;
 * colour; window title; setting and other DCS answers. Only complete ones, so Alt+[ or Alt+P
 * stays typed. Shift+F3 has the form of a cursor position and counts as one.
 */
const REPLY =
  // eslint-disable-next-line no-control-regex -- ESC is what these replies start with
  /\x1b(?:\[(?:[IO]|[?>]?[\d;]*[cnRt]|\??[\d;]*\$y)|\](?:\d+;){1,2}rgb:[\da-fA-F/]+(?:\x1b\\|\x07)|\][lL][^\x1b\x07]*(?:\x1b\\|\x07)|P[^\x1b]*\x1b\\)/y;

/** SGR (`ESC[<b;x;yM`), or the older `ESC[M` and three characters, the button offset by 32. */
// eslint-disable-next-line no-control-regex -- ESC is what these reports start with
const MOUSE = /\x1b\[(?:<(\d+);\d+;\d+[Mm]|M([\s\S])[\s\S]{2})/y;

/** Set in a mouse report's button code when the pointer moved rather than clicked or scrolled. */
const MOTION = 32;

/** A chunk may hold several reports. Anything in it that is not one makes it all `typed`. */
export function terminalInputKind(data: string): TerminalInputKind {
  let kind: TerminalInputKind = 'auto';
  let at = 0;
  while (at < data.length) {
    REPLY.lastIndex = at;
    if (REPLY.test(data)) {
      at = REPLY.lastIndex;
      continue;
    }
    MOUSE.lastIndex = at;
    const mouse = MOUSE.exec(data);
    if (!mouse) return 'typed';
    const button = mouse[1] !== undefined ? Number(mouse[1]) : mouse[2].charCodeAt(0) - 32;
    if (!(button & MOTION)) kind = 'mouse';
    at = MOUSE.lastIndex;
  }
  return data ? kind : 'typed';
}
