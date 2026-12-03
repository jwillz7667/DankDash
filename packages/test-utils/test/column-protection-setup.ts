/**
 * Per-file setup: install the repository column cipher with fixed test keys
 * (migration 0034, audit M-17), as apps/workers main() does at boot.
 */
import { installTestColumnProtection } from '@dankdash/db/testing';

installTestColumnProtection();
