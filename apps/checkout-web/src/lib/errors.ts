/**
 * Local error type for checkout-web. The shared workspace lint rule bans
 * built-in errors in favour of a DomainError subclass (audit L-24); this
 * one adds the checkout-specific codes and a customer-safe message.
 * `code` is a stable machine string; `userMessage` is safe to render to
 * the customer.
 */
import { DomainError } from '@dankdash/types';

export type CheckoutErrorCode =
  | 'CONFIG'
  | 'EXCHANGE_FAILED'
  | 'SESSION_MISSING'
  | 'CART_UNAVAILABLE'
  | 'COMPLIANCE_BLOCKED'
  | 'CHECKOUT_FAILED'
  | 'ORDER_UNAVAILABLE'
  | 'BAD_RESPONSE';

export class CheckoutError extends DomainError {
  public readonly code: CheckoutErrorCode;
  public readonly statusCode: number;
  public readonly userMessage: string;
  public readonly status: number | undefined;

  constructor(
    code: CheckoutErrorCode,
    message: string,
    options: { userMessage?: string; status?: number; cause?: unknown } = {},
  ) {
    super(message, {}, options.cause);
    // Explicit: minified bundles can mangle constructor.name.
    this.name = 'CheckoutError';
    this.code = code;
    this.statusCode = options.status ?? 500;
    this.userMessage = options.userMessage ?? message;
    this.status = options.status;
  }
}
