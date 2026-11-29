/**
 * DreamWeave F5: the credential store as step 8 provides it (onboarding/accountStore.ts), restated
 * structurally so this folder compiles without that file. `dreamweave/return/accountSourceReal.ts.example`
 * binds the real module; main.ts's single hook point (return/wiring.ts) takes an AccountSource.
 */
export interface AccountRecordLike {
  v: 1;
  server: string;
  username: string;
  password: string;
  createdAt: number;
  claimed: boolean;
  characters: Array<{ name: string; createdAt: number }>;
}

export interface AccountSource {
  getAccount(server: string): Promise<AccountRecordLike | null>;
  markClaimed(server: string): Promise<void>;
  /** Replaces the stored password; a no-op unless the record's username matches `username` case-insensitively (step 8's store). */
  updatePassword(server: string, username: string, password: string): Promise<void>;
}
