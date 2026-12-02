import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Registry } from 'prom-client';
import { describe, expect, it } from 'vitest';
import { MetricsController, isAuthorizedScrape } from './metrics.controller.js';
import type { FastifyReply, FastifyRequest } from 'fastify';

const TOKEN = 'm'.repeat(40);

function fakeReply(): { reply: FastifyReply; sent: { status?: number; body?: unknown } } {
  const sent: { status?: number; body?: unknown } = {};
  const reply = {
    status(code: number) {
      sent.status = code;
      return this;
    },
    header() {
      return this;
    },
    send(body: unknown) {
      sent.body = body;
      return this;
    },
  };
  return { reply: reply as unknown as FastifyReply, sent };
}

function req(headers: Record<string, string>, ip = '10.0.0.1'): FastifyRequest {
  return { headers, ip } as unknown as FastifyRequest;
}

describe('isAuthorizedScrape', () => {
  it('accepts only the exact bearer secret', () => {
    expect(isAuthorizedScrape(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(isAuthorizedScrape(`Bearer ${TOKEN}x`, TOKEN)).toBe(false);
    expect(isAuthorizedScrape(TOKEN, TOKEN)).toBe(false);
    expect(isAuthorizedScrape(undefined, TOKEN)).toBe(false);
  });

  it('fails closed when no token is configured', () => {
    expect(isAuthorizedScrape('Bearer ', undefined)).toBe(false);
    expect(isAuthorizedScrape('Bearer anything', '')).toBe(false);
  });
});

describe('MetricsController', () => {
  const registry = new Registry();

  it('404s an internal-looking (spoofable) source IP without the bearer secret', async () => {
    const controller = new MetricsController(registry, new ConfigService({ METRICS_TOKEN: TOKEN }));
    const { reply } = fakeReply();
    await expect(
      controller.metrics(req({ 'x-forwarded-for': '10.0.0.1' }, '10.0.0.1'), reply),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('serves the registry to a scraper presenting the secret', async () => {
    const controller = new MetricsController(registry, new ConfigService({ METRICS_TOKEN: TOKEN }));
    const { reply, sent } = fakeReply();
    await controller.metrics(req({ authorization: `Bearer ${TOKEN}` }, '203.0.113.9'), reply);
    expect(sent.status).toBe(200);
  });

  it('404s everyone when METRICS_TOKEN is unset', async () => {
    const controller = new MetricsController(registry, new ConfigService({}));
    const { reply } = fakeReply();
    await expect(
      controller.metrics(req({ authorization: 'Bearer whatever' }, '127.0.0.1'), reply),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
