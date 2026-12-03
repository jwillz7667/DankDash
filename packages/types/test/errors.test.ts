import { describe, expect, it } from 'vitest';
import {
  AuthError,
  ComplianceError,
  ConfigError,
  ConflictError,
  DisputeError,
  DomainError,
  DriverError,
  EncryptionError,
  ExternalServiceError,
  FeatureDisabledError,
  ForbiddenError,
  InvariantError,
  InventoryError,
  KycError,
  type KycErrorCode,
  NotFoundError,
  PasswordError,
  PaymentError,
  PromoError,
  RateLimitError,
  RepositoryError,
  ValidationError,
  toErrorEnvelope,
} from '../src/errors.js';

describe('DomainError hierarchy', () => {
  it('every concrete error is an instanceof DomainError and Error', () => {
    const samples: DomainError[] = [
      new ValidationError('bad input'),
      new AuthError('INVALID_CREDENTIALS', 'wrong password'),
      new ForbiddenError('not yours'),
      new NotFoundError('Order', 'ord_123'),
      new ConflictError('CART_LOCKED', 'cart in use'),
      new ComplianceError('COMPLIANCE_LIMIT_EXCEEDED', 'over MN limit'),
      new InventoryError('out of stock'),
      new PaymentError('PAYMENT_DECLINED', 'declined'),
      new ExternalServiceError('aeropay', 'timeout'),
      new RateLimitError('too many requests'),
      new RepositoryError('orders insert returned no row'),
      new ConfigError('CONFIG_INVALID', 'JWT_PRIVATE_KEY_BASE64 is not base64'),
      new KycError('KYC_AGE_UNDER_MINIMUM', 'applicant under 21'),
      new FeatureDisabledError('persona'),
    ];

    for (const error of samples) {
      expect(error).toBeInstanceOf(DomainError);
      expect(error).toBeInstanceOf(Error);
      expect(error.name).toBe(error.constructor.name);
      expect(typeof error.code).toBe('string');
      expect(error.code).toMatch(/^[A-Z][A-Z0-9_]+$/);
      expect(error.statusCode).toBeGreaterThanOrEqual(400);
      expect(error.statusCode).toBeLessThan(600);
      expect(error.details).toBeDefined();
    }
  });

  it('ValidationError uses 422 and carries details', () => {
    const error = new ValidationError('invalid email', { field: 'email' });
    expect(error.statusCode).toBe(422);
    expect(error.code).toBe('VALIDATION_FAILED');
    expect(error.details).toEqual({ field: 'email' });
  });

  it('NotFoundError encodes resource + identifier into details', () => {
    const error = new NotFoundError('Dispensary', 'd_abc');
    expect(error.statusCode).toBe(404);
    expect(error.details).toEqual({ resource: 'Dispensary', identifier: 'd_abc' });
    expect(error.message).toBe('Dispensary not found');
  });

  it('AuthError accepts only the documented codes', () => {
    const error = new AuthError('KYC_REQUIRED', 'KYC pending', { userId: 'u_1' });
    expect(error.code).toBe('KYC_REQUIRED');
    expect(error.statusCode).toBe(401);
    expect(error.details).toEqual({ userId: 'u_1' });
  });

  it('AuthError covers MFA_CODE_INVALID as a 401', () => {
    const error = new AuthError('MFA_CODE_INVALID', 'wrong totp');
    expect(error.code).toBe('MFA_CODE_INVALID');
    expect(error.statusCode).toBe(401);
  });

  it('ComplianceError preserves the failing-rule code', () => {
    const error = new ComplianceError('COMPLIANCE_LIMIT_EXCEEDED', 'edible THC over 800mg', {
      limit_mg: 800,
      cart_mg: 950,
    });
    expect(error.code).toBe('COMPLIANCE_LIMIT_EXCEEDED');
    expect(error.statusCode).toBe(422);
    expect(error.details).toEqual({ limit_mg: 800, cart_mg: 950 });
  });

  it('PaymentError defaults to 402 but allows override', () => {
    const declined = new PaymentError('PAYMENT_DECLINED', 'declined');
    const provider = new PaymentError('PAYMENT_PROVIDER_UNAVAILABLE', 'aeropay down', {}, 503);
    expect(declined.statusCode).toBe(402);
    expect(provider.statusCode).toBe(503);
  });

  it('ExternalServiceError tags details with the service name', () => {
    const error = new ExternalServiceError('metrc', 'gateway timeout', { status: 504 });
    expect(error.details).toEqual({ service: 'metrc', status: 504 });
  });

  it('RepositoryError is a 500 with a stable code for ops alerting', () => {
    const error = new RepositoryError('orders insert returned no row', { table: 'orders' });
    expect(error.statusCode).toBe(500);
    expect(error.code).toBe('REPOSITORY_INVARIANT_VIOLATION');
    expect(error.details).toEqual({ table: 'orders' });
  });

  it('ConfigError is a 500 carrying a boot-time config code', () => {
    const error = new ConfigError('CONFIG_MISSING', 'JWT_PRIVATE_KEY_BASE64 not set', {
      variable: 'JWT_PRIVATE_KEY_BASE64',
    });
    expect(error.statusCode).toBe(500);
    expect(error.code).toBe('CONFIG_MISSING');
    expect(error.details).toEqual({ variable: 'JWT_PRIVATE_KEY_BASE64' });
  });

  it('KycError maps each documented code to its intended HTTP status', () => {
    const cases: ReadonlyArray<readonly [KycErrorCode, number]> = [
      ['KYC_INQUIRY_FAILED', 502],
      ['KYC_WEBHOOK_SIGNATURE_INVALID', 401],
      ['KYC_WEBHOOK_PAYLOAD_INVALID', 400],
      ['KYC_WEBHOOK_TIMESTAMP_STALE', 400],
      ['KYC_AGE_UNDER_MINIMUM', 422],
      ['KYC_DOB_MISSING', 422],
    ];
    for (const [code, status] of cases) {
      const error = new KycError(code, `${code} test`);
      expect(error.code).toBe(code);
      expect(error.statusCode).toBe(status);
    }
  });

  it('KycError preserves age + minimum details for the under-21 case', () => {
    const error = new KycError('KYC_AGE_UNDER_MINIMUM', 'too young', { age: 19, minimum: 21 });
    expect(error.details).toEqual({ age: 19, minimum: 21 });
    expect(error.statusCode).toBe(422);
  });

  it('FeatureDisabledError is a 503 with the feature name in details', () => {
    const error = new FeatureDisabledError('aeropay', { invokedProperty: 'charge' });
    expect(error.statusCode).toBe(503);
    expect(error.code).toBe('FEATURE_DISABLED');
    expect(error.details).toEqual({ feature: 'aeropay', invokedProperty: 'charge' });
    expect(error.message).toBe("feature 'aeropay' is disabled");
  });

  it('preserves cause when provided (Node error chaining)', () => {
    const original = new Error('original');
    const wrapped = new ExternalServiceError('aeropay', 'wrapper', {}, original);
    expect(wrapped.cause).toBe(original);
  });

  it('captures its own stack frame (no constructor noise at the top)', () => {
    const error = new ValidationError('bad');
    expect(error.stack).toBeDefined();
    expect(error.stack?.split('\n')[1] ?? '').not.toMatch(/at new ValidationError/);
  });
});

describe('toErrorEnvelope', () => {
  it('produces the standard envelope shape', () => {
    const envelope = toErrorEnvelope(
      new ComplianceError('COMPLIANCE_LIMIT_EXCEEDED', 'over limit', { limit_mg: 800 }),
      'req_01HVK',
    );

    expect(envelope).toEqual({
      error: {
        code: 'COMPLIANCE_LIMIT_EXCEEDED',
        message: 'over limit',
        details: { limit_mg: 800 },
        request_id: 'req_01HVK',
      },
    });
  });

  it('omits request_id when not provided', () => {
    const envelope = toErrorEnvelope(new NotFoundError('Order', 'ord_404'));
    expect(envelope.error).not.toHaveProperty('request_id');
    expect(envelope.error.code).toBe('NOT_FOUND');
  });
});

describe('coded DomainError subclasses', () => {
  it.each([
    [new PromoError('PROMO_EXPIRED', 'expired', { code: 'SAVE10' }), 'PROMO_EXPIRED', 422],
    [new EncryptionError('DECRYPTION_FAILED', 'bad tag'), 'DECRYPTION_FAILED', 500],
    [new DriverError('DRIVER_NOT_FOUND', 'no driver'), 'DRIVER_NOT_FOUND', 404],
    [
      new DriverError('DRIVER_SHIFT_ALREADY_ACTIVE', 'on shift'),
      'DRIVER_SHIFT_ALREADY_ACTIVE',
      409,
    ],
    [new DisputeError('DISPUTE_NOT_FOUND', 'no dispute'), 'DISPUTE_NOT_FOUND', 404],
    [new PasswordError('PASSWORD_HASH_MALFORMED', 'corrupt'), 'PASSWORD_HASH_MALFORMED', 500],
    [new InvariantError('lines must not be empty'), 'INVARIANT_VIOLATION', 500],
  ] as const)('%s carries its code and status', (err, code, status) => {
    expect(err).toBeInstanceOf(DomainError);
    expect(err.code).toBe(code);
    expect(err.statusCode).toBe(status);
    expect(toErrorEnvelope(err).error.code).toBe(code);
  });

  it('keeps the cause and details it was built with', () => {
    const cause = new SyntaxError('bad');
    const err = new PromoError('PROMO_NOT_FOUND', 'unknown', { code: 'X' }, cause);
    expect(err.details).toEqual({ code: 'X' });
    expect(err.cause).toBe(cause);
  });
});
