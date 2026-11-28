/**
 * FUJI AI V3 — Firestore Security Rules Verification Specification
 * Documents the 12 adversarial test cases corresponding to security_spec.md.
 * Executed against Firestore Emulator via @firebase/rules-unit-testing when emulator is available.
 */

export const DIRTY_DOZEN_CASES = [
  { id: 1, name: 'Self-Admin Escalation on /admins/{uid}', expected: 'PERMISSION_DENIED' },
  { id: 2, name: 'Plan Spoofing (PREMIUM) on /users/{uid} create', expected: 'PERMISSION_DENIED' },
  { id: 3, name: 'Quota Limit Tampering on /users/{uid} update', expected: 'PERMISSION_DENIED' },
  { id: 4, name: 'Shadow Ghost Field (isAdmin: true) on /users/{uid}', expected: 'PERMISSION_DENIED' },
  { id: 5, name: 'Unverified Email Spoof on write', expected: 'PERMISSION_DENIED' },
  { id: 6, name: 'Cross-Tenant Conversation List/Get', expected: 'PERMISSION_DENIED' },
  { id: 7, name: 'Orphan or Cross-Tenant Message Create', expected: 'PERMISSION_DENIED' },
  { id: 8, name: 'Client-Forged Paid Transaction Create', expected: 'PERMISSION_DENIED' },
  { id: 9, name: 'Audit Log Mutation or Deletion', expected: 'PERMISSION_DENIED' },
  { id: 10, name: 'ID Poisoning (>128 chars or invalid chars)', expected: 'PERMISSION_DENIED' },
  { id: 11, name: 'Oversized Title Boundary Attack (>160 chars)', expected: 'PERMISSION_DENIED' },
  { id: 12, name: 'Blanket /users List Scraping by Non-Admin', expected: 'PERMISSION_DENIED' },
] as const;
