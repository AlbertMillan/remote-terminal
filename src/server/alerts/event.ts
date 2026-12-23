import { randomUUID } from 'crypto';
import { WAIT_TYPES, type Wait } from './waits.js';

/** The one MCP event, and the whole of what leaves this PC (project/carmille-alerts.md, decision 5). */

export const EVENT_NAME = 'claude_remote.needs_input';

/** The JSON Schema keywords used here, and all that `matches()` checks. */
interface Schema {
  type: 'object' | 'string';
  description?: string;
  properties?: Record<string, Schema>;
  required?: string[];
  additionalProperties?: false;
  enum?: readonly string[];
  minLength?: number;
  pattern?: string;
}

const UUID = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';

export const EVENT = {
  name: EVENT_NAME,
  description:
    'A Claude Remote session the user opted in is waiting for them: a question, a permission prompt, or a finished turn nobody has answered. Says which session, never what it asks.',
  delivery: ['webhook'],
  inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false } as Schema,
  // `additionalProperties: false`: a field added later is refused here until someone means it.
  payloadSchema: {
    type: 'object',
    properties: {
      session_id: { type: 'string', pattern: UUID, description: 'The session, the same for as long as it exists.' },
      session_name: { type: 'string', minLength: 1, description: 'Its name now. A rename changes it: match on session_id.' },
      request_id: { type: 'string', pattern: UUID, description: 'This wait: the same on every retry, new for the next wait.' },
      wait_type: { type: 'string', enum: WAIT_TYPES },
      timestamp: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$', description: 'When the wait began, UTC.' },
    },
    required: ['session_id', 'session_name', 'request_id', 'wait_type', 'timestamp'],
    additionalProperties: false,
  } as Schema,
};

export interface AlertPayload {
  session_id: string;
  session_name: string;
  request_id: string;
  wait_type: string;
  timestamp: string;
}

export interface AlertEvent {
  eventId: string;
  name: string;
  timestamp: string;
  data: AlertPayload;
  cursor: null;
}

/** The envelope for one wait. Throws rather than send a payload the schema doesn't describe. */
export function alertEvent(wait: Wait, sessionName: string): AlertEvent {
  const timestamp = new Date(wait.since).toISOString();
  const data: AlertPayload = {
    session_id: wait.sessionId,
    session_name: sessionName,
    request_id: wait.requestId,
    wait_type: wait.type,
    timestamp,
  };
  if (!matches(EVENT.payloadSchema, data)) throw new Error('The alert does not match its payloadSchema');
  return { eventId: `evt_${randomUUID()}`, name: EVENT_NAME, timestamp, data, cursor: null };
}

export function matches(schema: Schema, value: unknown): boolean {
  if (schema.type === 'object') {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    if (schema.required?.some((key) => !Object.hasOwn(value, key))) return false;
    return Object.entries(value).every(
      ([key, item]) => Object.hasOwn(schema.properties ?? {}, key) && matches(schema.properties![key], item)
    );
  }
  if (typeof value !== 'string') return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (schema.minLength !== undefined && value.length < schema.minLength) return false;
  return !schema.pattern || new RegExp(schema.pattern).test(value);
}
