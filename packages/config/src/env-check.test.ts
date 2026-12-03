/**
 * Unit tests for the env-check rules. Pure functions in / pure assertions
 * out — no testcontainers, no I/O, runs instantly in any environment.
 */
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  type EnvIssue,
  assertBootEnv,
  checkFeatureFlagCoherence,
  checkProductionBootSafety,
  checkGeocodingConfig,
  checkJwtKeyPair,
  checkProductionStrict,
  checkTwilioSenderCoherence,
  formatIssueReport,
  runAllChecks,
} from './env-check.js';

interface TestKeyPair {
  readonly privBase64: string;
  readonly pubBase64: string;
  readonly otherPubBase64: string;
}

function pemBase64(key: KeyObject, format: 'pkcs8' | 'spki'): string {
  const pem = key.export({ type: format, format: 'pem' });
  return Buffer.from(pem as string).toString('base64');
}

function generateTestPair(): TestKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { publicKey: otherPublic } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  return {
    privBase64: pemBase64(privateKey, 'pkcs8'),
    pubBase64: pemBase64(publicKey, 'spki'),
    otherPubBase64: pemBase64(otherPublic, 'spki'),
  };
}

const VALID_PROD_BASE: Readonly<Record<string, unknown>> = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgres://db.railway.internal:5432/dankdash',
  REDIS_URL: 'redis://redis.railway.internal:6379',
  CHECKOUT_BASE_URL: 'https://app.dankdash.com',
  LOG_LEVEL: 'info',
  SENTRY_DSN: 'https://abc@o123.ingest.sentry.io/456',
  OTEL_EXPORTER_OTLP_ENDPOINT: 'https://otel.example.com',
  ENABLE_AEROPAY: 'false',
  ENABLE_METRC: 'false',
  // Metrc credentials are not part of this fixture, so the base acknowledges
  // the disabled integration explicitly; checkProductionBootSafety refuses a
  // production boot with ENABLE_METRC=false otherwise.
  ALLOW_METRC_DISABLED_IN_PRODUCTION: 'true',
  ENABLE_PERSONA: 'false',
  ENABLE_VERIFF: 'false',
  TWILIO_MESSAGING_SERVICE_SID: 'MG0123456789',
  GEOCODING_PROVIDER: 'google',
  GOOGLE_MAPS_API_KEY: 'AIzaSyProdKey0123456789',
};

function findIssue(issues: readonly EnvIssue[], path: string): EnvIssue | undefined {
  return issues.find((issue) => issue.path === path);
}

describe('checkProductionStrict', () => {
  it('accepts a fully populated production env', () => {
    expect(checkProductionStrict(VALID_PROD_BASE)).toEqual([]);
  });

  it('flags NODE_ENV that is not exactly "production"', () => {
    const issues = checkProductionStrict({ ...VALID_PROD_BASE, NODE_ENV: 'staging' });
    expect(findIssue(issues, 'NODE_ENV')).toBeDefined();
  });

  it('flags localhost DATABASE_URL / REDIS_URL / CHECKOUT_BASE_URL / PORTAL_BASE_URL', () => {
    const issues = checkProductionStrict({
      ...VALID_PROD_BASE,
      DATABASE_URL: 'postgres://localhost:5432/dankdash',
      REDIS_URL: 'redis://127.0.0.1:6379',
      CHECKOUT_BASE_URL: 'http://localhost:3000',
      PORTAL_BASE_URL: 'http://localhost:3000',
    });
    expect(findIssue(issues, 'PORTAL_BASE_URL')).toBeDefined();
    expect(findIssue(issues, 'DATABASE_URL')).toBeDefined();
    expect(findIssue(issues, 'REDIS_URL')).toBeDefined();
    expect(findIssue(issues, 'CHECKOUT_BASE_URL')).toBeDefined();
  });

  it('flags LOG_LEVEL=debug in production', () => {
    const issues = checkProductionStrict({ ...VALID_PROD_BASE, LOG_LEVEL: 'debug' });
    expect(findIssue(issues, 'LOG_LEVEL')).toBeDefined();
  });

  it('flags LOG_LEVEL=trace in production', () => {
    const issues = checkProductionStrict({ ...VALID_PROD_BASE, LOG_LEVEL: 'trace' });
    expect(findIssue(issues, 'LOG_LEVEL')).toBeDefined();
  });

  it('flags missing SENTRY_DSN', () => {
    const { SENTRY_DSN: _omit, ...rest } = VALID_PROD_BASE;
    const issues = checkProductionStrict(rest);
    expect(findIssue(issues, 'SENTRY_DSN')).toBeDefined();
  });

  it('flags missing OTEL_EXPORTER_OTLP_ENDPOINT', () => {
    const { OTEL_EXPORTER_OTLP_ENDPOINT: _omit, ...rest } = VALID_PROD_BASE;
    const issues = checkProductionStrict(rest);
    expect(findIssue(issues, 'OTEL_EXPORTER_OTLP_ENDPOINT')).toBeDefined();
  });

  it('accepts info/warn/error/fatal LOG_LEVEL values', () => {
    for (const level of ['info', 'warn', 'error', 'fatal']) {
      const issues = checkProductionStrict({ ...VALID_PROD_BASE, LOG_LEVEL: level });
      expect(findIssue(issues, 'LOG_LEVEL')).toBeUndefined();
    }
  });
});

describe('checkGeocodingConfig', () => {
  it('accepts the google provider with a key', () => {
    expect(checkGeocodingConfig(VALID_PROD_BASE)).toEqual([]);
  });

  it('flags the fake provider (and an unset provider, which defaults to fake)', () => {
    expect(
      findIssue(
        checkGeocodingConfig({ ...VALID_PROD_BASE, GEOCODING_PROVIDER: 'fake' }),
        'GEOCODING_PROVIDER',
      ),
    ).toBeDefined();
    const { GEOCODING_PROVIDER: _omit, ...rest } = VALID_PROD_BASE;
    expect(findIssue(checkGeocodingConfig(rest), 'GEOCODING_PROVIDER')).toBeDefined();
  });

  it('flags a missing or test-looking GOOGLE_MAPS_API_KEY', () => {
    const { GOOGLE_MAPS_API_KEY: _omit, ...rest } = VALID_PROD_BASE;
    expect(findIssue(checkGeocodingConfig(rest), 'GOOGLE_MAPS_API_KEY')).toBeDefined();
    expect(
      findIssue(
        checkGeocodingConfig({ ...VALID_PROD_BASE, GOOGLE_MAPS_API_KEY: 'test_abc' }),
        'GOOGLE_MAPS_API_KEY',
      ),
    ).toBeDefined();
  });

  it('is part of checkProductionStrict', () => {
    const issues = checkProductionStrict({ ...VALID_PROD_BASE, GEOCODING_PROVIDER: 'fake' });
    expect(findIssue(issues, 'GEOCODING_PROVIDER')).toBeDefined();
  });
});

describe('checkFeatureFlagCoherence', () => {
  it('requires AEROPAY credentials when ENABLE_AEROPAY=true', () => {
    const issues = checkFeatureFlagCoherence({
      ENABLE_AEROPAY: 'true',
      AEROPAY_API_BASE_URL: 'https://api.aeropay.com',
    });
    expect(findIssue(issues, 'AEROPAY_CLIENT_ID')).toBeDefined();
    expect(findIssue(issues, 'AEROPAY_CLIENT_SECRET')).toBeDefined();
    expect(findIssue(issues, 'AEROPAY_WEBHOOK_SECRET')).toBeDefined();
  });

  it('flags test-prefixed AEROPAY credentials when ENABLE_AEROPAY=true', () => {
    const issues = checkFeatureFlagCoherence({
      ENABLE_AEROPAY: 'true',
      AEROPAY_CLIENT_ID: 'test_abc123',
      AEROPAY_CLIENT_SECRET: 'sandbox_def456',
      AEROPAY_WEBHOOK_SECRET: 'whsec_real',
      AEROPAY_API_BASE_URL: 'https://api.aeropay.com',
    });
    expect(findIssue(issues, 'AEROPAY_CLIENT_ID')?.message).toMatch(/test credential/);
    expect(findIssue(issues, 'AEROPAY_CLIENT_SECRET')?.message).toMatch(/test credential/);
    expect(findIssue(issues, 'AEROPAY_WEBHOOK_SECRET')).toBeUndefined();
  });

  it('flags sandbox AEROPAY base URL when ENABLE_AEROPAY=true', () => {
    const issues = checkFeatureFlagCoherence({
      ENABLE_AEROPAY: 'true',
      AEROPAY_CLIENT_ID: 'live_id',
      AEROPAY_CLIENT_SECRET: 'live_secret',
      AEROPAY_WEBHOOK_SECRET: 'whsec_real',
      AEROPAY_API_BASE_URL: 'https://sandbox.aeropay.com',
    });
    expect(findIssue(issues, 'AEROPAY_API_BASE_URL')).toBeDefined();
  });

  it('does not flag anything when feature flag is off', () => {
    expect(
      checkFeatureFlagCoherence({
        ENABLE_AEROPAY: 'false',
        ENABLE_METRC: 'false',
        ENABLE_PERSONA: 'false',
        ENABLE_VERIFF: 'false',
      }),
    ).toEqual([]);
  });

  it('flags METRC/PERSONA/VERIFF credentials when their flags are on', () => {
    const issues = checkFeatureFlagCoherence({
      ENABLE_METRC: 'true',
      ENABLE_PERSONA: 'true',
      ENABLE_VERIFF: 'true',
      METRC_API_BASE_URL: 'https://api-mn.metrc.com',
      VERIFF_API_BASE_URL: 'https://stationapi.veriff.com',
    });
    expect(findIssue(issues, 'METRC_API_KEY')).toBeDefined();
    expect(findIssue(issues, 'METRC_USER_KEY')).toBeDefined();
    expect(findIssue(issues, 'PERSONA_API_KEY')).toBeDefined();
    expect(findIssue(issues, 'PERSONA_WEBHOOK_SECRET')).toBeDefined();
    expect(findIssue(issues, 'PERSONA_TEMPLATE_ID')).toBeDefined();
    expect(findIssue(issues, 'VERIFF_API_KEY')).toBeDefined();
    expect(findIssue(issues, 'VERIFF_WEBHOOK_SECRET')).toBeDefined();
  });

  it('flags AEROPAY_LIVE with test creds even when ENABLE_AEROPAY=false', () => {
    const issues = checkFeatureFlagCoherence({
      ENABLE_AEROPAY: 'false',
      AEROPAY_LIVE: 'true',
      AEROPAY_CLIENT_ID: 'test_abc',
      AEROPAY_CLIENT_SECRET: 'live_secret',
      AEROPAY_API_BASE_URL: 'https://sandbox.aeropay.com',
    });
    expect(findIssue(issues, 'AEROPAY_CLIENT_ID')?.message).toMatch(/AEROPAY_LIVE=true/);
    expect(findIssue(issues, 'AEROPAY_API_BASE_URL')?.message).toMatch(/AEROPAY_LIVE=true/);
  });
});

describe('checkTwilioSenderCoherence', () => {
  it('flags when both Twilio sender variables are unset', () => {
    const issues = checkTwilioSenderCoherence({});
    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toMatch(/exactly one/);
  });

  it('flags when both Twilio sender variables are set', () => {
    const issues = checkTwilioSenderCoherence({
      TWILIO_MESSAGING_SERVICE_SID: 'MG0123',
      TWILIO_FROM_NUMBER: '+15551234567',
    });
    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toMatch(/ambiguous/);
  });

  it('accepts exactly the messaging service SID', () => {
    expect(checkTwilioSenderCoherence({ TWILIO_MESSAGING_SERVICE_SID: 'MG0123' })).toEqual([]);
  });

  it('accepts exactly the from-number', () => {
    expect(checkTwilioSenderCoherence({ TWILIO_FROM_NUMBER: '+15551234567' })).toEqual([]);
  });
});

describe('checkJwtKeyPair', () => {
  let pair: TestKeyPair;

  beforeAll(() => {
    pair = generateTestPair();
  });

  it('accepts a matched JWT pair', () => {
    expect(
      checkJwtKeyPair({
        JWT_PRIVATE_KEY_BASE64: pair.privBase64,
        JWT_PUBLIC_KEY_BASE64: pair.pubBase64,
      }),
    ).toEqual([]);
  });

  it('flags a mismatched JWT pair', () => {
    const issues = checkJwtKeyPair({
      JWT_PRIVATE_KEY_BASE64: pair.privBase64,
      JWT_PUBLIC_KEY_BASE64: pair.otherPubBase64,
    });
    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toMatch(/does not match/);
  });

  it('flags non-PEM key material', () => {
    const issues = checkJwtKeyPair({
      JWT_PRIVATE_KEY_BASE64: Buffer.from('not a pem').toString('base64'),
      JWT_PUBLIC_KEY_BASE64: pair.pubBase64,
    });
    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toMatch(/not valid PEM/);
  });

  it('is a no-op when either key is absent', () => {
    expect(checkJwtKeyPair({ JWT_PRIVATE_KEY_BASE64: pair.privBase64 })).toEqual([]);
    expect(checkJwtKeyPair({ JWT_PUBLIC_KEY_BASE64: pair.pubBase64 })).toEqual([]);
    expect(checkJwtKeyPair({})).toEqual([]);
  });
});

describe('runAllChecks', () => {
  it('runs only JWT check when NODE_ENV is not production', () => {
    const pair = generateTestPair();
    const issues = runAllChecks({
      NODE_ENV: 'development',
      JWT_PRIVATE_KEY_BASE64: pair.privBase64,
      JWT_PUBLIC_KEY_BASE64: pair.otherPubBase64,
      DATABASE_URL: 'postgres://localhost/dankdash', // would fail in prod but not flagged here
    });
    expect(issues).toHaveLength(1);
    expect(issues[0]?.path).toBe('JWT_*_KEY_BASE64');
  });

  it('runs JWT + strict overlay when NODE_ENV=production', () => {
    const pair = generateTestPair();
    const issues = runAllChecks({
      ...VALID_PROD_BASE,
      JWT_PRIVATE_KEY_BASE64: pair.privBase64,
      JWT_PUBLIC_KEY_BASE64: pair.otherPubBase64,
      DATABASE_URL: 'postgres://localhost/dankdash',
    });
    expect(findIssue(issues, 'JWT_*_KEY_BASE64')).toBeDefined();
    expect(findIssue(issues, 'DATABASE_URL')).toBeDefined();
  });

  it('accepts a fully valid production env', () => {
    const pair = generateTestPair();
    const issues = runAllChecks({
      ...VALID_PROD_BASE,
      JWT_PRIVATE_KEY_BASE64: pair.privBase64,
      JWT_PUBLIC_KEY_BASE64: pair.pubBase64,
    });
    expect(issues).toEqual([]);
  });
});

describe('checkProductionBootSafety', () => {
  it('ignores non-production environments entirely', () => {
    expect(
      checkProductionBootSafety({
        NODE_ENV: 'staging',
        PAYMENTS_BYPASS_ENABLED: 'true',
        ENABLE_METRC: 'false',
        ENABLE_API_DOCS: 'true',
      }),
    ).toEqual([]);
  });

  it('refuses PAYMENTS_BYPASS_ENABLED in production with no override', () => {
    for (const value of ['true', '1', 'yes', true]) {
      const issues = checkProductionBootSafety({
        ...VALID_PROD_BASE,
        PAYMENTS_BYPASS_ENABLED: value,
        // Not an override for the bypass; must not silence it.
        ALLOW_API_DOCS_IN_PRODUCTION: 'true',
      });
      expect(findIssue(issues, 'PAYMENTS_BYPASS_ENABLED')).toBeDefined();
    }
  });

  it('refuses ENABLE_METRC=false (or unset) in production unless acknowledged', () => {
    const { ALLOW_METRC_DISABLED_IN_PRODUCTION: _ack, ...unacked } = VALID_PROD_BASE;
    expect(findIssue(checkProductionBootSafety(unacked), 'ENABLE_METRC')).toBeDefined();
    const { ENABLE_METRC: _flag, ...unset } = unacked;
    expect(findIssue(checkProductionBootSafety(unset), 'ENABLE_METRC')).toBeDefined();
    // Only the literal string "true" counts as an acknowledgement.
    expect(
      findIssue(
        checkProductionBootSafety({ ...unacked, ALLOW_METRC_DISABLED_IN_PRODUCTION: '1' }),
        'ENABLE_METRC',
      ),
    ).toBeDefined();
    expect(findIssue(checkProductionBootSafety(VALID_PROD_BASE), 'ENABLE_METRC')).toBeUndefined();
    expect(
      findIssue(checkProductionBootSafety({ ...unacked, ENABLE_METRC: 'true' }), 'ENABLE_METRC'),
    ).toBeUndefined();
  });

  it('refuses ENABLE_API_DOCS in production unless acknowledged', () => {
    const on = { ...VALID_PROD_BASE, ENABLE_API_DOCS: 'true' };
    expect(findIssue(checkProductionBootSafety(on), 'ENABLE_API_DOCS')).toBeDefined();
    expect(
      findIssue(
        checkProductionBootSafety({ ...on, ALLOW_API_DOCS_IN_PRODUCTION: 'true' }),
        'ENABLE_API_DOCS',
      ),
    ).toBeUndefined();
    expect(
      findIssue(checkProductionBootSafety(VALID_PROD_BASE), 'ENABLE_API_DOCS'),
    ).toBeUndefined();
  });

  it('is part of checkProductionStrict', () => {
    const issues = checkProductionStrict({ ...VALID_PROD_BASE, PAYMENTS_BYPASS_ENABLED: true });
    expect(findIssue(issues, 'PAYMENTS_BYPASS_ENABLED')).toBeDefined();
  });
});

describe('assertBootEnv', () => {
  it('throws EnvValidationError listing every issue in production', () => {
    expect(() =>
      assertBootEnv({ ...VALID_PROD_BASE, PAYMENTS_BYPASS_ENABLED: 'true' }),
    ).toThrowError(/PAYMENTS_BYPASS_ENABLED/u);
  });

  it('passes a clean production env and any non-production env', () => {
    expect(() => {
      assertBootEnv(VALID_PROD_BASE);
    }).not.toThrow();
    expect(() => {
      assertBootEnv({ NODE_ENV: 'development', PAYMENTS_BYPASS_ENABLED: 'true' });
    }).not.toThrow();
  });
});

describe('formatIssueReport', () => {
  it('formats a single-issue report with the path/message convention', () => {
    const report = formatIssueReport([{ path: 'SENTRY_DSN', message: 'must be set' }]);
    expect(report).toContain('env-check: FAILED');
    expect(report).toContain('  - SENTRY_DSN: must be set');
  });

  it('formats an empty list cleanly (header + trailing newline only)', () => {
    expect(formatIssueReport([])).toBe('env-check: FAILED\n');
  });
});
