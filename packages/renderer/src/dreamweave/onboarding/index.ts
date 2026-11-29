/** DreamWeave onboarding (plan r2 step 8): the dat-free creator, its headless session, and the stored account. */
export { getAccount, markClaimed, updatePassword, saveNewAccountIfMissing, replaceAccountWithoutCharacters, addCharacter, parseAccountRecord, ACCOUNT_DB_NAME, ACCOUNT_STORE } from './accountStore.js';
export type { DreamWeaveAccountRecord, DreamWeaveCharacterRecord } from './accountStore.js';
export { parseCatalog, fetchCatalog, CATALOG_VERSION } from './catalog.js';
export type { ChargenCatalog, ChargenPreset, ChargenRules, ChargenHeritage } from './catalog.js';
export { createCharacterHeadless } from './headlessSession.js';
export type { CreateOutcome, FailureReason } from './headlessSession.js';
export { creatorCharacterCreate } from './encode.js';
export { showCreatorScreen } from './creatorUi.js';
export { makeOnboarding } from './entry.js';
export { CREATOR_COPY, CREATOR_PLACEHOLDER_COPY } from './copy.js';
