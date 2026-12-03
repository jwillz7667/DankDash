export {
  setupTestDb,
  type AppRoleConnection,
  type SetupTestDbOptions,
  type TestDatabase,
} from './postgres-container.js';
export {
  installTestColumnProtection,
  TEST_COLUMN_ENCRYPTION_KEY_BASE64,
  TEST_DOCUMENT_HASH_PEPPER_BASE64,
} from './column-protection.js';
