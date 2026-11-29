/** DreamWeave F5: the login text file. Pure; the Blob download itself is in claimScreen.ts. */
import type { AccountRecordLike } from './types.js';

/** "DreamWeave login", then server, account name and password, one per line, ending in a newline. */
export function loginFileText(r: Pick<AccountRecordLike, 'server' | 'username' | 'password'>): string {
  return [
    'DreamWeave login',
    `Server: ${r.server}`,
    `Account name: ${r.username}`,
    `Password: ${r.password}`,
  ].join('\n') + '\n';
}
