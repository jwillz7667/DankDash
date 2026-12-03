import { describe, expect, it } from 'vitest';
import {
  currentRlsScope,
  RlsScopeError,
  rlsScopeStatements,
  runInRlsScope,
  withRlsScope,
  type RlsScope,
} from './rls.js';

const DISPENSARY = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const USER = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c';

describe('rlsScopeStatements', () => {
  it('writes all three GUCs for a vendor scope', () => {
    expect(rlsScopeStatements({ kind: 'vendor', dispensaryId: DISPENSARY })).toBe(
      `SET LOCAL app.rls_context = 'vendor'; SET LOCAL app.current_dispensary_id = '${DISPENSARY}'; SET LOCAL app.current_user_id = ''`,
    );
  });

  it('clears the dispensary for a user scope and the ids for a system scope', () => {
    expect(rlsScopeStatements({ kind: 'user', userId: USER })).toBe(
      `SET LOCAL app.rls_context = 'user'; SET LOCAL app.current_dispensary_id = ''; SET LOCAL app.current_user_id = '${USER}'`,
    );
    expect(rlsScopeStatements({ kind: 'system' })).toBe(
      `SET LOCAL app.rls_context = 'system'; SET LOCAL app.current_dispensary_id = ''; SET LOCAL app.current_user_id = ''`,
    );
  });

  it('lower-cases ids so the GUC compares equal to the uuid column text', () => {
    expect(
      rlsScopeStatements({ kind: 'vendor', dispensaryId: DISPENSARY.toUpperCase() }),
    ).toContain(`'${DISPENSARY}'`);
  });

  it.each([
    ["x'; RESET ALL; --"],
    [''],
    ['0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5'],
    [`${DISPENSARY}'`],
  ])('rejects a non-uuid id (%s) instead of interpolating it', (bad) => {
    expect(() => rlsScopeStatements({ kind: 'vendor', dispensaryId: bad })).toThrow(RlsScopeError);
    expect(() => rlsScopeStatements({ kind: 'user', userId: bad })).toThrow(RlsScopeError);
  });

  it('rejects an unknown scope kind', () => {
    const bogus = { kind: 'admin' } as unknown as RlsScope;
    expect(() => rlsScopeStatements(bogus)).toThrow(RlsScopeError);
  });
});

describe('withRlsScope / runInRlsScope', () => {
  it('exposes the scope only inside the callback and its async continuations', async () => {
    expect(currentRlsScope()).toBeUndefined();
    const seen = await withRlsScope({ kind: 'vendor', dispensaryId: DISPENSARY }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return currentRlsScope();
    });
    expect(seen).toEqual({ kind: 'vendor', dispensaryId: DISPENSARY });
    expect(currentRlsScope()).toBeUndefined();
  });

  it('awaits a returned thenable inside the scope', async () => {
    // Like a Drizzle builder: nothing runs until `then` is called.
    const lazy: PromiseLike<string | undefined> = {
      then(onfulfilled, onrejected) {
        return Promise.resolve(currentRlsScope()?.kind).then(onfulfilled, onrejected);
      },
    };
    await expect(withRlsScope({ kind: 'system' }, () => lazy)).resolves.toBe('system');
  });

  it('lets an inner scope replace the outer one for its extent', async () => {
    await withRlsScope({ kind: 'user', userId: USER }, async () => {
      const inner = await withRlsScope({ kind: 'system' }, () => currentRlsScope());
      expect(inner).toEqual({ kind: 'system' });
      expect(currentRlsScope()).toEqual({ kind: 'user', userId: USER });
    });
  });

  it('validates before entering the scope', async () => {
    await expect(
      withRlsScope({ kind: 'vendor', dispensaryId: 'nope' }, () => 1),
    ).rejects.toBeInstanceOf(RlsScopeError);
    expect(() => runInRlsScope({ kind: 'user', userId: 'nope' }, () => 1)).toThrow(RlsScopeError);
  });

  it('runInRlsScope runs synchronously within the scope', () => {
    const kind = runInRlsScope({ kind: 'system' }, () => currentRlsScope()?.kind);
    expect(kind).toBe('system');
  });
});
