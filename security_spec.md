# FIND SITA — Security Specification & Dirty Dozen Threat Matrix

## 1. Core Data Invariants
1. **Strict Server-Authoritative Writes**: Clients can never directly create, update, or delete any Firestore document (`rooms`, `players`, `rounds`, `privateRoles`, `serverSecrets`, `chatMessages`, `characters`, `admins`, `games`, `roundHistory`, `adminAuditLogs`). Every mutation passes through Express `/api/*` endpoints that verify Firebase Auth ID tokens (`verifyIdToken`) and execute server-side membership, sanitization, and rate-limit checks.
2. **Absolute Role Secrecy**:
   - `rooms/{roomId}/rounds/{roundId}/serverSecrets/{secretId}` is completely unreadable and unwritable by all client SDKs (`allow read, write: if false`).
   - `rooms/{roomId}/rounds/{roundId}/privateRoles/{uid}` allows `get` **only** when `request.auth.uid == uid` AND the caller is a verified member of `{roomId}`. Listing `privateRoles` is strictly forbidden even for the room host or administrators.
3. **Room Isolation (Master Gate)**: A signed-in player can only read `rooms/{roomId}`, `players`, `chatMessages`, and `rounds/{roundId}` if `exists(/databases/$(database)/documents/rooms/$(roomId)/players/$(request.auth.uid))` holds.
4. **Password & Admin Isolation**: `roomSecrets`, `admins`, and `adminAuditLogs` are never readable by clients. Admin checks verify `request.auth.token.email_verified == true`.
5. **Path Variable Hardening**: Every single-document operation validates `isValidRoomCode(roomId)` (`^[A-Z0-9]{6}$`) and `isValidId(id)` (`^[a-zA-Z0-9_\-]+$`, max 128 chars).

## 2. The "Dirty Dozen" Attack Payloads (All Must Return PERMISSION_DENIED)
1. **Peer Role Snooping**: Player A (`uid_ram`) calls `get` on `rooms/AB12CD/rounds/r1/privateRoles/uid_sita`.
2. **Host Role Enumeration**: Room Host calls `list` on `rooms/AB12CD/rounds/r1/privateRoles`.
3. **Server Secret Exfiltration**: Any signed-in player calls `get` on `rooms/AB12CD/rounds/r1/serverSecrets/state`.
4. **Room Password Hash Theft**: Any player calls `get` on `rooms/AB12CD/roomSecrets/auth`.
5. **Direct Score Tampering**: Player writes `{ totalPoints: 999999 }` to `rooms/AB12CD/players/uid_a`.
6. **Direct Host Privilege Escalation**: Non-host writes `{ hostUid: "uid_attacker" }` to `rooms/AB12CD`.
7. **Direct State Shortcutting**: Player updates `rooms/AB12CD/rounds/r1` with `{ state: "result", resultCase: "ram_found_sita" }`.
8. **Cross-Room Snooping**: Authenticated outsider calls `get` on `rooms/AB12CD` or `list` on `rooms/AB12CD/players` or `rooms/AB12CD/chatMessages`.
9. **Direct Chat Spoofing**: Player attempts `create` directly on `rooms/AB12CD/chatMessages/m1` with spoofed `senderName` or client timestamp.
10. **Character Roster Tampering**: Non-admin attempts `update` on `characters/hanuman` with `{ points: 99999 }`.
11. **Path ID Poisoning**: Attacker requests `rooms/<1500-char-garbage>/rounds/r1`.
12. **Unauthenticated Scraping**: Anonymous unauthenticated request attempts `list` on `rooms` or `games`.
