import { randomUUID } from 'node:crypto';
import type { Q } from '../db.js';
import { type Core, type Rental, type RentalState, updateRental } from './types.js';

type Subject = Pick<Rental, 'id' | 'owner_sub' | 'backend' | 'plan_slug'>;

/** One rental.lifecycle_changed event (test/schemas). deleteAfter: until when the data is kept. */
async function emit(k: Core, c: Q, r: Subject, state: RentalState, reason: string, deleteAfter?: Date | null): Promise<void> {
  await c.query('INSERT INTO outbox (id, type, data, occurred_at) VALUES ($1, $2, $3, $4)', [
    randomUUID(), 'rental.lifecycle_changed',
    {
      rental_id: r.id, owner_sub: r.owner_sub, backend: r.backend, plan: r.plan_slug, state, reason: reason.slice(0, 300),
      ...(deleteAfter ? { delete_after: deleteAfter.toISOString() } : {}),
    }, k.now(),
  ]);
}

export async function emitLifecycle(k: Core, c: Q, r: Subject, state: RentalState, reason: string, deleteAfter?: Date | null): Promise<void> {
  k.transitions.inc({ backend: r.backend, state });
  await emit(k, c, r, state, reason, deleteAfter);
}

/**
 * Something a member should hear about although the state did not change: hours running out ("hours_60_left"), their turn in the queue ("queue_turn"),
 * a copy that can be downloaded ("copy_ready"). Crispr One decides which of them become a notice.
 */
export const emitNotice = (k: Core, c: Q, r: Subject, state: RentalState, reason: string): Promise<void> => emit(k, c, r, state, reason);

/** Reminder for a stopped rental: "expiring" with delete_after. The rental itself stays stopped. */
export const emitDeletionReminder = (k: Core, c: Q, r: Subject, deleteAfter: Date): Promise<void> => emit(k, c, r, 'expiring', 'data_deleted_soon', deleteAfter);

/** State change, its fields and its event in one transaction. */
export async function setState(k: Core, c: Q, r: Rental, state: RentalState, reason: string, fields: Partial<Rental> = {}): Promise<void> {
  await updateRental(k, c, r.id, { ...fields, state });
  if (state === r.state) return;
  await emitLifecycle(k, c, r, state, reason, fields.delete_after);
  k.log.info({ rental_id: r.id, sub: r.owner_sub, from: r.state, to: state, reason }, 'rental state changed');
}
