import { ValidationError } from '@dankdash/types';
import { describe, expect, it } from 'vitest';
import {
  REALTIME_CONTROL_CHANNEL,
  decodeRealtimeControl,
  publishRealtimeControl,
} from '../src/index.js';

const SID = '01936f3e-1111-7000-8000-000000000001';
const USER = '01936f3e-2222-7000-8000-000000000002';
const DISP = '01936f3e-3333-7000-8000-000000000003';

describe('realtime control channel', () => {
  it('publishes validated JSON on the control channel', async () => {
    const sent: Array<[string, string]> = [];
    const redis = {
      publish: (channel: string, message: string): Promise<number> => {
        sent.push([channel, message]);
        return Promise.resolve(1);
      },
    };
    await publishRealtimeControl(redis, { type: 'session_revoked', sessionIds: [SID] });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.[0]).toBe(REALTIME_CONTROL_CHANNEL);
    expect(decodeRealtimeControl(sent[0]![1])).toEqual({
      type: 'session_revoked',
      sessionIds: [SID],
    });
  });

  it('round-trips staff_removed', () => {
    const raw = JSON.stringify({ type: 'staff_removed', dispensaryId: DISP, userId: USER });
    expect(decodeRealtimeControl(raw)).toEqual({
      type: 'staff_removed',
      dispensaryId: DISP,
      userId: USER,
    });
  });

  it('rejects malformed and unknown messages', () => {
    expect(() => decodeRealtimeControl('not json')).toThrow(ValidationError);
    expect(() => decodeRealtimeControl(JSON.stringify({ type: 'nuke_everything' }))).toThrow(
      ValidationError,
    );
    expect(() =>
      decodeRealtimeControl(JSON.stringify({ type: 'session_revoked', sessionIds: [] })),
    ).toThrow(ValidationError);
  });
});
