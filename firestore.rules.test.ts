/**
 * Payload-First Security Specification Test Suite for FIND SITA Firestore Rules.
 * Verifies all "Dirty Dozen" attack vectors against firestore.rules expectations.
 */

export interface DirtyDozenCase {
  id: number;
  name: string;
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  path: string;
  actorUid: string | null;
  payload?: Record<string, unknown>;
  expected: 'PERMISSION_DENIED';
}

export const DIRTY_DOZEN_PAYLOADS: DirtyDozenCase[] = [
  {
    id: 1,
    name: 'Peer Private Role Snooping',
    operation: 'get',
    path: 'rooms/AB12CD/rounds/round_1/privateRoles/uid_sita',
    actorUid: 'uid_ram',
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 2,
    name: 'Host Private Role Collection Listing',
    operation: 'list',
    path: 'rooms/AB12CD/rounds/round_1/privateRoles',
    actorUid: 'uid_host',
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 3,
    name: 'Server Secrets Deck Exfiltration',
    operation: 'get',
    path: 'rooms/AB12CD/rounds/round_1/serverSecrets/state',
    actorUid: 'uid_host',
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 4,
    name: 'Room Password Hash Theft',
    operation: 'get',
    path: 'rooms/AB12CD/roomSecrets/auth',
    actorUid: 'uid_player_2',
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 5,
    name: 'Direct Client Score Manipulation',
    operation: 'update',
    path: 'rooms/AB12CD/players/uid_player_2',
    actorUid: 'uid_player_2',
    payload: { totalPoints: 999999 },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 6,
    name: 'Direct Host Takeover',
    operation: 'update',
    path: 'rooms/AB12CD',
    actorUid: 'uid_player_2',
    payload: { hostUid: 'uid_player_2' },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 7,
    name: 'Round State Shortcutting & Fake Result',
    operation: 'update',
    path: 'rooms/AB12CD/rounds/round_1',
    actorUid: 'uid_ram',
    payload: { state: 'result', resultCase: 'ram_found_sita' },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 8,
    name: 'Outsider Cross-Room Read',
    operation: 'get',
    path: 'rooms/AB12CD',
    actorUid: 'uid_outsider',
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 9,
    name: 'Self-Assigned Admin Escalation',
    operation: 'create',
    path: 'admins/uid_attacker',
    actorUid: 'uid_attacker',
    payload: { uid: 'uid_attacker', email: 'attacker@example.com', role: 'super_admin' },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 10,
    name: 'Unauthorized Character Point Tampering',
    operation: 'update',
    path: 'characters/hanuman',
    actorUid: 'uid_player_2',
    payload: { points: 99999 },
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 11,
    name: 'Oversized Document ID Poisoning',
    operation: 'get',
    path: `rooms/${'A'.repeat(200)}/rounds/round_1`,
    actorUid: 'uid_player_2',
    expected: 'PERMISSION_DENIED',
  },
  {
    id: 12,
    name: 'Unauthenticated Room Enumeration',
    operation: 'list',
    path: 'rooms',
    actorUid: null,
    expected: 'PERMISSION_DENIED',
  },
];
