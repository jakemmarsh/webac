// DreamWeave F5: the one place that binds step 8's credential store (onboarding/accountStore.ts) to F5's AccountSource.
import { getAccount, markClaimed, updatePassword } from '../onboarding/accountStore.js';
import type { AccountSource } from './types.js';

export const realAccountSource: AccountSource = { getAccount, markClaimed, updatePassword };
