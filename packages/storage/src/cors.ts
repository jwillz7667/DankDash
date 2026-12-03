/**
 * Pure configuration + apply step behind the `cors.cli.ts` ops CLI (see that
 * file for when and how it runs). Split out so the env parsing and the
 * PutBucketCors call are unit-testable without executing a process entry
 * point on import.
 */
import { ConfigError } from '@dankdash/types';
import { type R2Config } from './r2.js';

export const DEFAULT_CORS_ALLOWED_ORIGINS: readonly string[] = [
  'https://dankdash.business',
  'https://www.dankdash.business',
  'http://localhost:3000',
];

export interface R2CorsSettings {
  readonly config: R2Config;
  readonly allowedOrigins: readonly string[];
}

export type EnvSource = Readonly<Record<string, string | undefined>>;

function requireEnv(env: EnvSource, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === '') {
    throw new ConfigError('CONFIG_MISSING', `${name} is required to configure R2 bucket CORS.`, {
      variable: name,
    });
  }
  return value;
}

/**
 * Comma-separated `R2_CORS_ALLOWED_ORIGINS` override, else the portal's
 * production + www domains and the local dev origin.
 */
export function readAllowedOrigins(env: EnvSource): readonly string[] {
  const raw = env['R2_CORS_ALLOWED_ORIGINS'];
  if (raw === undefined || raw.trim() === '') {
    return DEFAULT_CORS_ALLOWED_ORIGINS;
  }
  return raw
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin !== '');
}

export function readR2CorsSettings(env: EnvSource): R2CorsSettings {
  return {
    config: {
      accountId: requireEnv(env, 'R2_ACCOUNT_ID'),
      accessKeyId: requireEnv(env, 'R2_ACCESS_KEY_ID'),
      secretAccessKey: requireEnv(env, 'R2_SECRET_ACCESS_KEY'),
      bucket: requireEnv(env, 'R2_BUCKET_NAME'),
    },
    allowedOrigins: readAllowedOrigins(env),
  };
}

export interface CorsTarget {
  putBucketCors(allowedOrigins: readonly string[]): Promise<void>;
}

/** Replace the bucket CORS configuration wholesale (idempotent). */
export async function applyR2Cors(
  env: EnvSource,
  connect: (config: R2Config) => CorsTarget,
): Promise<R2CorsSettings> {
  const settings = readR2CorsSettings(env);
  await connect(settings.config).putBucketCors(settings.allowedOrigins);
  return settings;
}
