import { ConfigError } from '@dankdash/types';
import { describe, expect, it, vi } from 'vitest';
import {
  applyR2Cors,
  DEFAULT_CORS_ALLOWED_ORIGINS,
  readAllowedOrigins,
  readR2CorsSettings,
} from '../src/cors.js';

const ENV = {
  R2_ACCOUNT_ID: 'acct',
  R2_ACCESS_KEY_ID: 'key',
  R2_SECRET_ACCESS_KEY: 'secret',
  R2_BUCKET_NAME: 'bucket',
};

describe('readAllowedOrigins', () => {
  it('defaults to the portal and local dev origins', () => {
    expect(readAllowedOrigins({})).toEqual(DEFAULT_CORS_ALLOWED_ORIGINS);
    expect(readAllowedOrigins({ R2_CORS_ALLOWED_ORIGINS: '  ' })).toEqual(
      DEFAULT_CORS_ALLOWED_ORIGINS,
    );
  });

  it('parses a comma-separated override, dropping blanks', () => {
    expect(
      readAllowedOrigins({ R2_CORS_ALLOWED_ORIGINS: ' https://a.example , ,https://b.example' }),
    ).toEqual(['https://a.example', 'https://b.example']);
  });
});

describe('readR2CorsSettings', () => {
  it('reads the R2 credentials and bucket', () => {
    expect(readR2CorsSettings(ENV)).toEqual({
      config: {
        accountId: 'acct',
        accessKeyId: 'key',
        secretAccessKey: 'secret',
        bucket: 'bucket',
      },
      allowedOrigins: DEFAULT_CORS_ALLOWED_ORIGINS,
    });
  });

  it.each(Object.keys(ENV))(
    'fails closed with a ConfigError when %s is missing or blank',
    (name) => {
      const err = (() => {
        try {
          readR2CorsSettings({ ...ENV, [name]: ' ' });
        } catch (caught) {
          return caught;
        }
        return undefined;
      })();
      expect(err).toBeInstanceOf(ConfigError);
      expect(err).toMatchObject({ code: 'CONFIG_MISSING', details: { variable: name } });
    },
  );
});

describe('applyR2Cors', () => {
  it('connects with the env credentials and replaces the bucket CORS policy', async () => {
    const putBucketCors = vi.fn(() => Promise.resolve());
    const connect = vi.fn(() => ({ putBucketCors }));

    const settings = await applyR2Cors(
      { ...ENV, R2_CORS_ALLOWED_ORIGINS: 'https://a.example' },
      connect,
    );

    expect(connect).toHaveBeenCalledWith(settings.config);
    expect(putBucketCors).toHaveBeenCalledWith(['https://a.example']);
  });

  it('does not connect when the env is incomplete', async () => {
    const connect = vi.fn();
    await expect(applyR2Cors({}, connect)).rejects.toBeInstanceOf(ConfigError);
    expect(connect).not.toHaveBeenCalled();
  });
});
