// Shape of the handoff file + ledger seed context. Plain type, shared by the server loader and rotation.ts.

export interface HandoffContext {
  slug: string;
  /** Null: this role has no handoff file (or none exists yet); the chat part then stays "since the last /clear". */
  handoffFile: { path: string; content: string; mtimeMs: number; truncated: boolean } | null;
  ledger: { path: string; text: string } | null;
}
