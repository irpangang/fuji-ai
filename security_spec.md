# FUJI AI V3 — Firestore Security Specification (Phase 0 TDD)

## 1. Data Invariants
1. **Identity Integrity**: Every user-owned document (`users`, `conversations`, `messages`, `usage`, `uploaded_files`, `notifications`) must bind `userId` / `uid` strictly to `request.auth.uid`.
2. **Privilege Isolation**: Regular users cannot create or write to `admins`, `app_settings`, `audit_logs`, `advertisements`, `subscriptions`, or `transactions` in a way that escalates privileges, alters `plan`, `status: 'blocked'`, `dailyLimit`, `monthlyLimit`, or marks an unpaid transaction as `paid`.
3. **Parent-Child Consistency**: A `messages` document cannot be created unless its referenced `conversations/{conversationId}` document exists and belongs to `request.auth.uid`.
4. **Temporal & Immutability Integrity**: `createdAt` must equal `request.time` on creation and never change on update; `updatedAt` must equal `request.time` on update. `usage` and `audit_logs` are immutable once written.
5. **No Blanket List / PII Leak**: `users`, `conversations`, `messages`, `subscriptions`, `transactions`, `usage`, `uploaded_files` all enforce `resource.data.userId == request.auth.uid` (or `uid == request.auth.uid`) on `list` unless `isAdmin()`.
6. **Verified Email Requirement**: All authenticated write operations require `request.auth.token.email_verified == true`.

## 2. The "Dirty Dozen" Attack Payloads (Must Return PERMISSION_DENIED)
1. **Self-Admin Escalation**: Regular user writes `/admins/{uid}` with `{ uid, email, role: 'super_admin' }`.
2. **Plan Spoofing on Registration**: User creates `/users/{uid}` with `plan: 'PREMIUM'`, `dailyLimit: 999999`.
3. **Quota Limit Tampering**: User updates `/users/{uid}` changing `dailyLimit` or resetting `dailyUsed` to `0`.
4. **Shadow Ghost Field**: User updates `/users/{uid}` with `{ displayName: 'Alice', isAdmin: true, updatedAt }`.
5. **Unverified Email Spoof**: Unverified user (`email_verified: false`) attempts to write `/users/{uid}` or `/conversations/{id}` even with matching admin email string.
6. **Cross-Tenant Conversation Read/List**: User A attempts `get` or `list` on `/conversations` belonging to User B.
7. **Orphan Message Injection**: User creates `/messages/{msgId}` pointing to a non-existent or User B's `conversationId`.
8. **Fake Paid Transaction**: Regular user creates `/transactions/{txId}` with `status: 'paid'`.
9. **Audit Log Tampering**: User attempts to delete or update `/audit_logs/{logId}`.
10. **ID Poisoning**: User creates `/conversations/{1500-char-invalid-id}` with spaces/slashes.
11. **Oversized Content DoS**: User creates `/conversations/{id}` with a 1,000-character `title` (> 160 limit).
12. **Blanket User List Scraping**: Non-admin user executes `list` on `/users` without owning documents.
