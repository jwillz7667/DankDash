/**
 * In-memory SessionsRepository slice for auth unit tests. Mirrors the real
 * repository's rotation semantics (a predecessor already rotated or revoked
 * yields `null`) and revocation return values. Test-only.
 */
import { randomUUID } from 'node:crypto';
import type { NewSession, RotateSessionInput, Session, SessionsRepository } from '@dankdash/db';

type Slice = Pick<
  SessionsRepository,
  | 'create'
  | 'findById'
  | 'findByRefreshTokenHash'
  | 'rotate'
  | 'revoke'
  | 'revokeFamily'
  | 'revokeAllForUser'
  | 'listIdsForFamily'
  | 'findRevocationState'
>;

export class InMemorySessions implements Slice {
  public readonly rows = new Map<string, Session>();

  create(input: Omit<NewSession, 'id'> & { readonly id?: string }): Promise<Session> {
    const id = input.id ?? randomUUID();
    const row: Session = {
      id,
      userId: input.userId,
      familyId: input.familyId,
      refreshTokenHash: input.refreshTokenHash,
      deviceId: input.deviceId ?? null,
      deviceFingerprint: input.deviceFingerprint ?? null,
      ipAddress: input.ipAddress ?? null,
      userAgent: input.userAgent ?? null,
      expiresAt: input.expiresAt,
      rotatedAt: null,
      rotatedTo: null,
      revokedAt: null,
      amr: input.amr ?? ['pwd'],
      createdAt: new Date(),
      lastUsedAt: new Date(),
    };
    this.rows.set(id, row);
    return Promise.resolve(row);
  }

  findById(id: string): Promise<Session | null> {
    return Promise.resolve(this.rows.get(id) ?? null);
  }

  findByRefreshTokenHash(hash: Uint8Array): Promise<Session | null> {
    for (const row of this.rows.values()) {
      if (Buffer.compare(Buffer.from(row.refreshTokenHash), Buffer.from(hash)) === 0) {
        return Promise.resolve(row);
      }
    }
    return Promise.resolve(null);
  }

  async rotate(input: RotateSessionInput): Promise<Session | null> {
    const pred = this.rows.get(input.predecessorId);
    if (pred?.rotatedAt !== null || pred.revokedAt !== null) return null;
    const successor = await this.create(input.successor);
    this.rows.set(pred.id, { ...pred, rotatedAt: new Date(), rotatedTo: successor.id });
    return successor;
  }

  revoke(id: string): Promise<void> {
    const row = this.rows.get(id);
    if (row !== undefined) this.rows.set(id, { ...row, revokedAt: new Date() });
    return Promise.resolve();
  }

  revokeFamily(familyId: string): Promise<number> {
    let n = 0;
    for (const row of this.rows.values()) {
      if (row.familyId === familyId && row.revokedAt === null) {
        this.rows.set(row.id, { ...row, revokedAt: new Date() });
        n++;
      }
    }
    return Promise.resolve(n);
  }

  revokeAllForUser(userId: string): Promise<readonly string[]> {
    const ids: string[] = [];
    for (const row of this.rows.values()) {
      if (row.userId === userId && row.revokedAt === null) {
        this.rows.set(row.id, { ...row, revokedAt: new Date() });
        ids.push(row.id);
      }
    }
    return Promise.resolve(ids);
  }

  listIdsForFamily(familyId: string): Promise<readonly string[]> {
    return Promise.resolve(
      [...this.rows.values()].filter((r) => r.familyId === familyId).map((r) => r.id),
    );
  }

  findRevocationState(
    id: string,
  ): Promise<{ readonly userId: string; readonly revoked: boolean } | null> {
    const row = this.rows.get(id);
    return Promise.resolve(
      row === undefined ? null : { userId: row.userId, revoked: row.revokedAt !== null },
    );
  }
}
