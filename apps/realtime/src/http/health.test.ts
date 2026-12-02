import { createServer, type Server } from 'node:http';
import { createLogger } from '@dankdash/config';
import express from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { createHealthRouter } from './health.js';
import type { Redis } from 'ioredis';

let server: Server | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => {
    if (server === undefined) {
      resolve();
      return;
    }
    server.close(() => {
      resolve();
    });
  });
  server = undefined;
});

async function serve(redis: { ping(): Promise<unknown> }): Promise<string> {
  const app = express();
  app.use(
    createHealthRouter({
      redis: redis as unknown as Redis,
      logger: createLogger({ name: 'health-test', level: 'fatal' }),
    }),
  );
  server = createServer(app);
  await new Promise<void>((resolve) => {
    server?.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
  return `http://127.0.0.1:${String(port)}`;
}

describe('realtime /health/ready', () => {
  it('returns a generic reason and never the raw redis error', async () => {
    const base = await serve({
      ping: () => Promise.reject(new TypeError('connect ECONNREFUSED 10.9.8.7:6379')),
    });
    const res = await fetch(`${base}/health/ready`);
    expect(res.status).toBe(503);
    const text = await res.text();
    expect(text).not.toContain('ECONNREFUSED');
    expect(text).not.toContain('10.9.8.7');
    expect(JSON.parse(text)).toEqual({ status: 'not_ready', reason: 'redis_unavailable' });
  });

  it('is ready when redis answers', async () => {
    const base = await serve({ ping: () => Promise.resolve('PONG') });
    const res = await fetch(`${base}/health/ready`);
    expect(res.status).toBe(200);
  });
});
