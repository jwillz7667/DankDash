/**
 * Prometheus scrape endpoint: GET /v1/metrics.
 *
 * Returns the registry contents in the Prom 0.0.4 text-exposition format.
 *
 * Access control (L-20): the scraper must present
 * `Authorization: Bearer <METRICS_TOKEN>`. The previous source-IP allowlist
 * read `req.ip`, which a client could steer through X-Forwarded-For, so it
 * is gone. The comparison is constant-time over SHA-256 digests (equal
 * length by construction). Every failure, including an unset METRICS_TOKEN,
 * answers 404 rather than 401/403 so the endpoint's existence is not
 * advertised. The route is @Public only so the global JwtAuthGuard does not
 * demand a user token; the bearer check below is the gate.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { Controller, Get, Inject, NotFoundException, Req, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Public } from '../common/decorators/public.decorator.js';
import { METRICS_REGISTRY } from './observability.module.js';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Registry } from 'prom-client';

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/**
 * True only when `header` is exactly `Bearer <expected>` and `expected` is a
 * configured, non-empty secret.
 */
export function isAuthorizedScrape(header: unknown, expected: string | undefined): boolean {
  if (expected === undefined || expected.length === 0) return false;
  if (typeof header !== 'string') return false;
  const match = /^Bearer\s+(\S+)$/u.exec(header.trim());
  const presented = match?.[1];
  if (presented === undefined) return false;
  return timingSafeEqual(digest(presented), digest(expected));
}

@Controller()
export class MetricsController {
  private readonly token: string | undefined;

  constructor(
    @Inject(METRICS_REGISTRY) private readonly registry: Registry,
    config: ConfigService,
  ) {
    this.token = config.get<string>('METRICS_TOKEN');
  }

  @Public()
  @Get('metrics')
  async metrics(@Req() req: FastifyRequest, @Res() res: FastifyReply): Promise<void> {
    if (!isAuthorizedScrape(req.headers['authorization'], this.token)) {
      throw new NotFoundException('Not Found');
    }
    const body = await this.registry.metrics();
    void res.status(200).header('content-type', this.registry.contentType).send(body);
  }
}
