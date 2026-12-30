export const VERIFICATION_KINDS = ["bootstrap", "commit", "pr", "explore"] as const;
export type VerificationKind = (typeof VERIFICATION_KINDS)[number];
