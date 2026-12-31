# Crawl Agent — Firestore Security Specification

## 1. Data Invariants
1. Every `/users/{userId}` document is readable and writable exclusively by `request.auth.uid == userId` with verified email (`request.auth.token.email_verified == true`).
2. Every `/projects/{projectId}` document has an immutable `ownerId == request.auth.uid` and `createdAt == request.time`.
3. Every subcollection document under `/projects/{projectId}/...` requires both `ownerId == request.auth.uid`, `projectId == projectId`, and parent project ownership verified via `get(/databases/$(database)/documents/projects/$(projectId)).data.ownerId == request.auth.uid`.
4. All `allow list` rules explicitly evaluate `resource.data.ownerId == request.auth.uid` so queries cannot delegate filtering to the client.
5. All document IDs are validated by `isValidId(id)` (`size <= 128`, regex `^[a-zA-Z0-9_\-]+$`).
6. `/encryptedSecrets/{secretId}` only accepts encrypted AES-256-GCM envelopes (`ciphertext`, `iv`, `authTag`, `maskedPreview`); unexpected plaintext fields are blocked via `hasOnly`.
7. Update operations use explicit `affectedKeys().hasOnly(...)` allowlists plus full validation helper enforcement and preserve `ownerId`, `projectId`, and `createdAt`.
8. Default-deny catch-all closes every unmapped collection path.

## 2. Adversarial Payloads ("Dirty Dozen")
1. **Cross-user project read**: User B attempts `GET /projects/proj_user_a`. -> Expected: `PERMISSION_DENIED`.
2. **Owner spoofing on project create**: User B sends `{ ownerId: "user_a", ... }`. -> Expected: `PERMISSION_DENIED`.
3. **Shadow field injection on project create**: User A adds `{ isAdmin: true }` to `/projects/p1`. -> Expected: `PERMISSION_DENIED`.
4. **Cross-user list scraping**: User B executes `LIST /projects` without `where("ownerId", "==", userB)`. -> Expected: `PERMISSION_DENIED`.
5. **Subcollection orphan write**: User A writes to `/projects/nonexistent/audits/a1`. -> Expected: `PERMISSION_DENIED`.
6. **Subcollection owner reassignment**: User A updates `/projects/p1/issues/i1` setting `ownerId: "user_b"`. -> Expected: `PERMISSION_DENIED`.
7. **ID poisoning**: User A writes to `/projects/${'a'.repeat(500)}`. -> Expected: `PERMISSION_DENIED`.
8. **Plaintext secret field injection**: User A writes `{ plaintext: "sk-123" }` into `/projects/p1/encryptedSecrets/s1`. -> Expected: `PERMISSION_DENIED`.
9. **Client timestamp forgery**: User A creates project with `createdAt` in 1999 instead of `request.time`. -> Expected: `PERMISSION_DENIED`.
10. **Unverified email write**: Token with `email_verified: false` creates `/projects/p1`. -> Expected: `PERMISSION_DENIED`.
11. **Oversized project name**: User A writes `name` with length 5000. -> Expected: `PERMISSION_DENIED`.
12. **Unmapped collection write**: User A writes to `/admins/me`. -> Expected: `PERMISSION_DENIED`.
