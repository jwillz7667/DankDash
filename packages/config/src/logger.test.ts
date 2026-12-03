import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from './logger.js';

function capture(): { lines: string[]; stream: Writable } {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb): void {
      lines.push(chunk.toString('utf8'));
      cb();
    },
  });
  return { lines, stream };
}

describe('createLogger redaction', () => {
  it('redacts MFA enrollment, re-auth and socket-ticket secrets at every logged depth', () => {
    const { lines, stream } = capture();
    const logger = createLogger({ name: 't', level: 'info', destination: stream });
    logger.info(
      {
        currentPassword: 'hunter2-current',
        body: { secretBase32: 'JBSWY3DPEHPK3PXP', mfaCode: '123456' },
        err: { details: { otpauthUrl: 'otpauth://totp/x?secret=JBSWY3DPEHPK3PXP' } },
        res: { ticket: 'eyJ.ticket.jwt' },
      },
      'mfa',
    );
    const out = lines.join('');
    for (const secret of ['hunter2-current', 'JBSWY3DPEHPK3PXP', '123456', 'eyJ.ticket.jwt']) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain('[REDACTED]');
  });
});
