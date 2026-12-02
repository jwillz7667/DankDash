/**
 * Structural guard for M-1: every controller that uses VendorContextGuard
 * must (a) declare it at class level before RolesGuard, so RolesGuard sees
 * the per-dispensary staff role, and (b) carry an explicit @Roles allow-list,
 * so VendorContextGuard has a staff-role rule to enforce. New vendor
 * controllers that forget either fail here rather than in production.
 */
import { readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { GUARDS_METADATA } from '@nestjs/common/constants.js';
import { describe, expect, it } from 'vitest';
import { ROLES_KEY } from '../../auth/decorators/roles.decorator.js';
import { RolesGuard } from '../../auth/guards/roles.guard.js';
import { VendorContextGuard } from './vendor-context.guard.js';

const MODULES_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function controllerFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...controllerFiles(full));
    else if (name.endsWith('.controller.ts')) out.push(full);
  }
  return out;
}

async function vendorControllers(): Promise<
  Array<{ name: string; guards: unknown[]; roles: unknown }>
> {
  const found: Array<{ name: string; guards: unknown[]; roles: unknown }> = [];
  for (const file of controllerFiles(MODULES_DIR)) {
    const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
    for (const exported of Object.values(mod)) {
      if (typeof exported !== 'function') continue;
      const guards =
        (Reflect.getMetadata(GUARDS_METADATA, exported) as unknown[] | undefined) ?? [];
      if (!guards.includes(VendorContextGuard)) continue;
      found.push({
        name: exported.name,
        guards,
        roles: Reflect.getMetadata(ROLES_KEY, exported) as unknown,
      });
    }
  }
  return found;
}

describe('vendor controllers', () => {
  it('declare VendorContextGuard before RolesGuard and an explicit @Roles list', async () => {
    const controllers = await vendorControllers();
    expect(controllers.length).toBeGreaterThanOrEqual(10);
    for (const c of controllers) {
      const vendorIdx = c.guards.indexOf(VendorContextGuard);
      const rolesIdx = c.guards.indexOf(RolesGuard);
      expect(rolesIdx, `${c.name} must use RolesGuard`).toBeGreaterThan(-1);
      expect(vendorIdx, `${c.name} guard order`).toBeLessThan(rolesIdx);
      expect(Array.isArray(c.roles) && c.roles.length > 0, `${c.name} @Roles`).toBe(true);
    }
  }, 60_000);
});
