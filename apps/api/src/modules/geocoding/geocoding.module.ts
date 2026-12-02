/**
 * Geocoding module: binds `GEOCODING_SERVICE` to the configured provider.
 *
 *   GEOCODING_PROVIDER=google → GoogleGeocodingService (needs GOOGLE_MAPS_API_KEY)
 *   GEOCODING_PROVIDER=fake   → FakeGeocodingService (local dev / tests)
 *
 * Fails closed at boot: production refuses the fake provider (it trusts the
 * client's coordinates and is therefore no interstate guard), and the google
 * provider refuses to start without a key. This runs regardless of whether
 * the operator ran `env-check`.
 */
import { ConfigError } from '@dankdash/types';
import { Module, type FactoryProvider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FakeGeocodingService } from './fake-geocoding.service.js';
import { GEOCODING_SERVICE, type GeocodingService } from './geocoding.types.js';
import { GoogleGeocodingService } from './google-geocoding.service.js';

export interface GeocodingProviderConfig {
  readonly nodeEnv: string;
  readonly provider: 'google' | 'fake';
  readonly googleApiKey: string | undefined;
}

export function createGeocodingService(config: GeocodingProviderConfig): GeocodingService {
  if (config.provider === 'google') {
    if (config.googleApiKey === undefined || config.googleApiKey.length === 0) {
      throw new ConfigError(
        'CONFIG_MISSING',
        'GEOCODING_PROVIDER=google requires GOOGLE_MAPS_API_KEY',
        { key: 'GOOGLE_MAPS_API_KEY' },
      );
    }
    return new GoogleGeocodingService({ apiKey: config.googleApiKey });
  }
  if (config.nodeEnv === 'production') {
    throw new ConfigError(
      'CONFIG_INVALID',
      'GEOCODING_PROVIDER=fake is not allowed in production; configure the google provider',
      { key: 'GEOCODING_PROVIDER' },
    );
  }
  return new FakeGeocodingService();
}

const geocodingProvider: FactoryProvider<GeocodingService> = {
  provide: GEOCODING_SERVICE,
  inject: [ConfigService],
  useFactory: (config: ConfigService): GeocodingService =>
    createGeocodingService({
      nodeEnv: config.get<string>('NODE_ENV') ?? 'development',
      provider: config.get<'google' | 'fake'>('GEOCODING_PROVIDER') ?? 'fake',
      googleApiKey: config.get<string>('GOOGLE_MAPS_API_KEY'),
    }),
};

@Module({
  providers: [geocodingProvider],
  exports: [GEOCODING_SERVICE],
})
export class GeocodingModule {}
