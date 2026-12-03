/**
 * AeropayWebhookController unit tests.
 *
 * The controller is the auth boundary for Aeropay-driven events: it
 * (1) reads the raw body, (2) extracts the Aeropay-Signature header,
 * (3) hands both off to the verifier, (4) claims an idempotency row
 * keyed by Aeropay's event id, (5) forwards the verified outcome to
 * PaymentMethodsService — or returns silently on a replay — and (6) records
 * the handler outcome so a failed delivery is reprocessed on retry.
 *
 * These tests pin every branch on the pre-verifier path, the dedup
 * fork (first delivery vs replay), and the happy-path forward.
 */
import { type AeropayWebhookOutcome } from '@dankdash/aeropay';
import { PaymentError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import { AeropayWebhookController } from './aeropay-webhook.controller.js';
import type { PaymentMethodsService } from './payment-methods.service.js';
import type { AeropayWebhookVerifierLike } from './tokens.js';
import type { WebhookEventProcessed, WebhookEventsProcessedRepository } from '@dankdash/db';
import type { RawBodyRequest } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

class FakeVerifier implements AeropayWebhookVerifierLike {
  calls: Array<{ rawBody: string; signature: string }> = [];
  nextOutcome: AeropayWebhookOutcome = { type: 'ignored', eventId: 'evt_x', eventName: 'noop' };
  shouldThrow: PaymentError | null = null;

  verify = (rawBody: string, signature: string): AeropayWebhookOutcome => {
    this.calls.push({ rawBody, signature });
    if (this.shouldThrow !== null) throw this.shouldThrow;
    return this.nextOutcome;
  };
}

class FakeService {
  calls: AeropayWebhookOutcome[] = [];
  failNext: Error | null = null;
  applyWebhook = (outcome: AeropayWebhookOutcome): Promise<void> => {
    this.calls.push(outcome);
    if (this.failNext !== null) {
      const err = this.failNext;
      this.failNext = null;
      return Promise.reject(err);
    }
    return Promise.resolve();
  };
}

interface ClaimInput {
  readonly eventId: string;
  readonly provider: string;
  readonly eventType: string;
  readonly expiresAt: Date;
  readonly staleAfterMs: number;
}

/** Models the claim / markProcessed / markFailed state machine of the real repo. */
class FakeWebhookEventsRepo {
  calls: ClaimInput[] = [];
  seen = new Map<string, WebhookEventProcessed>();

  claim = (
    input: ClaimInput,
  ): Promise<{ readonly claimed: boolean; readonly existing: WebhookEventProcessed | null }> => {
    this.calls.push(input);
    const existing = this.seen.get(input.eventId);
    if (existing !== undefined && existing.status !== 'failed') {
      return Promise.resolve({ claimed: false, existing });
    }
    const row: WebhookEventProcessed = {
      eventId: input.eventId,
      provider: input.provider,
      eventType: input.eventType,
      receivedAt: new Date(),
      expiresAt: input.expiresAt,
      status: 'processing',
      attempts: (existing?.attempts ?? 0) + 1,
      lastError: null,
      updatedAt: new Date(),
    };
    this.seen.set(input.eventId, row);
    return Promise.resolve({ claimed: true, existing: null });
  };

  markProcessed = (eventId: string): Promise<void> => {
    const row = this.seen.get(eventId);
    if (row !== undefined) this.seen.set(eventId, { ...row, status: 'processed' });
    return Promise.resolve();
  };

  markFailed = (eventId: string, error: string): Promise<void> => {
    const row = this.seen.get(eventId);
    if (row !== undefined) this.seen.set(eventId, { ...row, status: 'failed', lastError: error });
    return Promise.resolve();
  };
}

function makeRequest(
  rawBody: Buffer | undefined,
  signature: string | undefined,
): RawBodyRequest<FastifyRequest> {
  return {
    rawBody,
    headers: signature === undefined ? {} : { 'aeropay-signature': signature },
  } as unknown as RawBodyRequest<FastifyRequest>;
}

function build(): {
  controller: AeropayWebhookController;
  verifier: FakeVerifier;
  service: FakeService;
  webhookEvents: FakeWebhookEventsRepo;
} {
  const verifier = new FakeVerifier();
  const service = new FakeService();
  const webhookEvents = new FakeWebhookEventsRepo();
  const controller = new AeropayWebhookController(
    verifier,
    service as unknown as PaymentMethodsService,
    webhookEvents as unknown as WebhookEventsProcessedRepository,
  );
  return { controller, verifier, service, webhookEvents };
}

describe('AeropayWebhookController', () => {
  it('forwards rawBody + signature to the verifier and applies the outcome', async () => {
    const { controller, verifier, service, webhookEvents } = build();
    const raw = Buffer.from(
      '{"id":"evt_1","type":"bank_account.linked","created_at":"2026-05-01T00:00:00.000Z","data":{"object":{"id":"ba_test_1"}}}',
      'utf8',
    );
    verifier.nextOutcome = {
      type: 'bank_account.linked',
      eventId: 'evt_1',
      objectId: 'ba_test_1',
      occurredAt: new Date('2026-05-01T00:00:00.000Z'),
      raw: {},
    };

    await controller.webhook(makeRequest(raw, 't=1700000000,v1=abcdef'));

    expect(verifier.calls).toEqual([
      { rawBody: raw.toString('utf8'), signature: 't=1700000000,v1=abcdef' },
    ]);
    expect(service.calls).toEqual([verifier.nextOutcome]);
    expect(webhookEvents.calls).toHaveLength(1);
    expect(webhookEvents.calls[0]).toMatchObject({
      eventId: 'evt_1',
      provider: 'aeropay',
      eventType: 'bank_account.linked',
    });
  });

  it('rejects when rawBody is missing entirely', async () => {
    const { controller, verifier } = build();

    await expect(
      controller.webhook(makeRequest(undefined, 't=1700000000,v1=abc')),
    ).rejects.toMatchObject({ code: 'PAYMENT_WEBHOOK_SIGNATURE_INVALID' });
    expect(verifier.calls).toHaveLength(0);
  });

  it('rejects when rawBody is an empty buffer', async () => {
    const { controller, verifier } = build();

    await expect(
      controller.webhook(makeRequest(Buffer.alloc(0), 't=1700000000,v1=abc')),
    ).rejects.toBeInstanceOf(PaymentError);
    expect(verifier.calls).toHaveLength(0);
  });

  it('rejects when the aeropay-signature header is missing', async () => {
    const { controller } = build();

    await expect(
      controller.webhook(makeRequest(Buffer.from('{}'), undefined)),
    ).rejects.toMatchObject({ code: 'PAYMENT_WEBHOOK_SIGNATURE_INVALID' });
  });

  it('propagates the verifier PaymentError when the signature is invalid', async () => {
    const { controller, verifier, service, webhookEvents } = build();
    verifier.shouldThrow = new PaymentError(
      'PAYMENT_WEBHOOK_SIGNATURE_INVALID',
      'verification failed',
      {},
      401,
    );

    await expect(
      controller.webhook(makeRequest(Buffer.from('{}'), 't=1700000000,v1=garbage')),
    ).rejects.toBeInstanceOf(PaymentError);
    expect(service.calls).toHaveLength(0);
    expect(webhookEvents.calls).toHaveLength(0);
  });

  it('returns silently and skips the service when the event id is a replay', async () => {
    const { controller, verifier, service, webhookEvents } = build();
    const raw = Buffer.from(
      '{"id":"evt_dup","type":"bank_account.linked","created_at":"2026-05-01T00:00:00.000Z","data":{"object":{"id":"ba_test_dup"}}}',
      'utf8',
    );
    verifier.nextOutcome = {
      type: 'bank_account.linked',
      eventId: 'evt_dup',
      objectId: 'ba_test_dup',
      occurredAt: new Date('2026-05-01T00:00:00.000Z'),
      raw: {},
    };

    await controller.webhook(makeRequest(raw, 't=1700000000,v1=first'));
    await controller.webhook(makeRequest(raw, 't=1700000001,v1=second'));

    expect(verifier.calls).toHaveLength(2);
    expect(webhookEvents.calls).toHaveLength(2);
    expect(service.calls).toHaveLength(1);
    expect(service.calls[0]?.eventId).toBe('evt_dup');
  });

  it('reprocesses an event whose first handler attempt threw (H-11)', async () => {
    const { controller, verifier, service, webhookEvents } = build();
    const raw = Buffer.from('{"id":"evt_retry"}', 'utf8');
    verifier.nextOutcome = {
      type: 'payment.settled',
      eventId: 'evt_retry',
      objectId: 'pay_1',
      occurredAt: new Date('2026-05-01T00:00:00.000Z'),
      raw: {},
    };
    service.failNext = new Error('db blip');

    await expect(controller.webhook(makeRequest(raw, 't=1,v1=a'))).rejects.toThrow('db blip');
    expect(webhookEvents.seen.get('evt_retry')?.status).toBe('failed');

    // Aeropay retries: the failed claim is reclaimed and the handler runs again.
    await controller.webhook(makeRequest(raw, 't=2,v1=b'));
    expect(service.calls).toHaveLength(2);
    expect(webhookEvents.seen.get('evt_retry')).toMatchObject({ status: 'processed', attempts: 2 });

    // A third delivery after success is a plain replay.
    await controller.webhook(makeRequest(raw, 't=3,v1=c'));
    expect(service.calls).toHaveLength(2);
  });

  it('still rethrows the handler error when recording the failure also fails', async () => {
    const { controller, verifier, service, webhookEvents } = build();
    verifier.nextOutcome = {
      type: 'payment.settled',
      eventId: 'evt_double_fault',
      objectId: 'pay_2',
      occurredAt: new Date('2026-05-01T00:00:00.000Z'),
      raw: {},
    };
    service.failNext = new Error('handler down');
    webhookEvents.markFailed = (): Promise<void> => Promise.reject(new Error('db down'));

    await expect(controller.webhook(makeRequest(Buffer.from('{}'), 't=1,v1=a'))).rejects.toThrow(
      'handler down',
    );
    // Left in processing: the stale-claim rule reclaims it later.
    expect(webhookEvents.seen.get('evt_double_fault')?.status).toBe('processing');
  });

  it('records ignored events under their event name so unknown replays still dedup', async () => {
    const { controller, verifier, service, webhookEvents } = build();
    const raw = Buffer.from(
      '{"id":"evt_ignored","type":"unhandled.thing","created_at":"2026-05-01T00:00:00.000Z","data":{}}',
      'utf8',
    );
    verifier.nextOutcome = {
      type: 'ignored',
      eventId: 'evt_ignored',
      eventName: 'unhandled.thing',
    };

    await controller.webhook(makeRequest(raw, 't=1700000000,v1=ign'));

    expect(webhookEvents.calls).toHaveLength(1);
    expect(webhookEvents.calls[0]).toMatchObject({
      eventId: 'evt_ignored',
      provider: 'aeropay',
      eventType: 'unhandled.thing',
    });
    expect(service.calls).toEqual([verifier.nextOutcome]);
  });
});
