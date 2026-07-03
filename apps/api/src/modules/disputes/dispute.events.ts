import type { DisputeCategory } from '@dankdash/db';

/**
 * Emitted after an order dispute is durably opened (the DISPUTE_OPENED order
 * transition + the `order_disputes` insert have committed). The notifications
 * listener fans this out to the dispensary's staff so a report doesn't sit
 * unseen. Post-commit emit — subscribers must not throw fatally.
 */
export const DISPUTE_OPENED_EVENT = 'dispute.opened';

export class DisputeOpenedEvent {
  readonly disputeId: string;
  readonly orderId: string;
  readonly dispensaryId: string;
  readonly shortCode: string;
  readonly category: DisputeCategory;
  readonly occurredAt: Date;

  constructor(props: {
    readonly disputeId: string;
    readonly orderId: string;
    readonly dispensaryId: string;
    readonly shortCode: string;
    readonly category: DisputeCategory;
    readonly occurredAt: Date;
  }) {
    this.disputeId = props.disputeId;
    this.orderId = props.orderId;
    this.dispensaryId = props.dispensaryId;
    this.shortCode = props.shortCode;
    this.category = props.category;
    this.occurredAt = props.occurredAt;
  }
}

/**
 * Emitted after a dispute is resolved (DISPUTE_RESOLVED order transition + the
 * `order_disputes` resolution write have committed). Drives the consumer
 * "your dispute was resolved" notification. `refundAmountCents` is set only on
 * the refund resolution path.
 */
export const DISPUTE_RESOLVED_EVENT = 'dispute.resolved';

export class DisputeResolvedEvent {
  readonly disputeId: string;
  readonly orderId: string;
  readonly userId: string;
  readonly resolution: 'refund' | 'no_action';
  readonly refundAmountCents: number | null;
  readonly note: string | null;
  readonly occurredAt: Date;

  constructor(props: {
    readonly disputeId: string;
    readonly orderId: string;
    readonly userId: string;
    readonly resolution: 'refund' | 'no_action';
    readonly refundAmountCents: number | null;
    readonly note: string | null;
    readonly occurredAt: Date;
  }) {
    this.disputeId = props.disputeId;
    this.orderId = props.orderId;
    this.userId = props.userId;
    this.resolution = props.resolution;
    this.refundAmountCents = props.refundAmountCents;
    this.note = props.note;
    this.occurredAt = props.occurredAt;
  }
}
