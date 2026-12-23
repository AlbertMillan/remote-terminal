import { setTimeout as sleep } from 'timers/promises';
import { CallbackError, type CallbackReason } from './callback.js';
import type { AlertEvent } from './event.js';
import type { Subscriptions } from './subscriptions.js';

export interface DeliveryOptions {
  subscriptions: Subscriptions;
  retryBaseMs?: number;
  maxAttempts?: number;
}

export interface Delivery {
  subscriptionId: string;
  /** `stopped`: the wait was over, or the subscription gone, before it got through. */
  outcome: 'accepted' | 'failed' | 'stopped';
  /** What each attempt got: an HTTP status, or why there was none. */
  attempts: (number | CallbackReason)[];
}

/** One event to every subscriber. `current` is asked before every attempt: a stale alert is dropped. */
export async function deliverAll(event: AlertEvent, current: () => boolean, options: DeliveryOptions): Promise<Delivery[]> {
  return Promise.all(options.subscriptions.live().map((s) => deliver(s.id, event, current, options)));
}

async function deliver(
  id: string,
  event: AlertEvent,
  current: () => boolean,
  { subscriptions, retryBaseMs = 500, maxAttempts = 4 }: DeliveryOptions
): Promise<Delivery> {
  const attempts: Delivery['attempts'] = [];
  const result = (outcome: Delivery['outcome']): Delivery => ({ subscriptionId: id, outcome, attempts });
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const subscription = subscriptions.active(id);
    if (!subscription || !current()) return result('stopped');
    let retry: boolean;
    try {
      const { status } = await subscriptions.post(subscription, event.eventId, event);
      attempts.push(status);
      if (status >= 200 && status < 300) return result('accepted');
      // 410 and 413, like any other refusal, are final.
      retry = status >= 500 || [408, 425, 429].includes(status);
    } catch (error) {
      if (!(error instanceof CallbackError)) throw error;
      attempts.push(error.reason);
      retry = error.retryable;
    }
    if (!retry) return result('failed');
    if (attempt < maxAttempts) await sleep(retryBaseMs * 2 ** (attempt - 1) * (1 + Math.random() / 4));
  }
  return result('failed');
}
