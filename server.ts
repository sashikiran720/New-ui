import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import {
  adminDb,
  authenticateInGameAdminPassword,
  getInGameAdminPasswordStatus,
  HttpError,
  setInGameAdminPassword,
  verifyAdminRequest,
  verifyBearerToken,
  verifyRoomAdminRequest,
  writeAuditLog,
} from './server/firebaseAdmin.ts';
import {
  adminForceEndRound,
  adminPauseGame,
  adminRestartRound,
  adminResumeGame,
  buildAdminLiveRoomSnapshot,
  createRoom,
  endGame,
  ensureDefaultCharacters,
  expireGuessTimer,
  getNextRoundConfig,
  joinRoom,
  leaveRoom,
  listAdminLiveRoomSummaries,
  removePlayer,
  resolveDisconnectedPlayer,
  saveNextRoundConfig,
  selectCard,
  setPlayerPresence,
  startGame,
  startGuessing,
  startNextRound,
  submitGuess,
  transferHost,
  updateRoomTargetRounds,
  validateRoomCode,
} from './server/gameEngine.ts';
import { attachActiveRoomsStream, attachRoomLiveStream } from './server/adminLiveMonitor.ts';
import { listRoomChatMessages, sendRoomChatMessage } from './server/chatService.ts';
import {
  getAudioSettings,
  getAudioStorageStatus,
  MAX_AUDIO_UPLOAD_BYTES,
  resetAudioSettings,
  saveAudioSettings,
  uploadCustomAudioFile,
} from './server/audioService.ts';
import { attachPresenceWebSocketServer, broadcastAudioConfigUpdate } from './server/wsPresence.ts';
import type { CharacterDoc, GameSummaryDoc, PlayerDoc, RoomDoc } from './src/shared/types.ts';

const PORT = Number(process.env.PORT || 3000);
const DIST_DIR = path.resolve(process.cwd(), 'dist');
const HAS_DIST_BUILD = fs.existsSync(path.join(DIST_DIR, 'index.html'));
const IS_AZURE_APP_SERVICE = Boolean(
  process.env.WEBSITE_INSTANCE_ID || process.env.WEBSITE_SITE_NAME,
);
const IS_NPM_START = process.env.npm_lifecycle_event === 'start';
const IS_PROD =
  process.env.NODE_ENV === 'production' ||
  (process.env.NODE_ENV !== 'development' &&
    (IS_AZURE_APP_SERVICE || IS_NPM_START) &&
    HAS_DIST_BUILD);

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '512kb' }));

function asyncRoute(handler: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch(next);
  };
}

// ---------- Public Utility & Read Routes ----------

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, serverNow: Date.now() });
});

app.get('/api/time', (_req, res) => {
  res.json({ serverNow: Date.now() });
});

app.get(
  '/api/characters',
  asyncRoute(async (_req, res) => {
    const characters = await ensureDefaultCharacters();
    res.json({ characters });
  }),
);

app.get(
  '/api/audio-config',
  asyncRoute(async (_req, res) => {
    const config = await getAudioSettings();
    res.json({ config, serverNow: Date.now() });
  }),
);

app.get(
  '/api/leaderboard',
  asyncRoute(async (_req, res) => {
    const snap = await adminDb
      .collection('games')
      .orderBy('startedAt', 'desc')
      .limit(20)
      .get();
    const games = snap.docs.map((d) => d.data() as GameSummaryDoc);
    res.json({ games });
  }),
);

// ---------- Authenticated Player Room & Game Routes ----------

app.post(
  '/api/rooms',
  asyncRoute(async (req, res) => {
    const user = await verifyBearerToken(req);
    const result = await createRoom(user.uid, req.body || {});
    res.status(201).json({ ...result, serverNow: Date.now() });
  }),
);

app.post(
  '/api/rooms/join',
  asyncRoute(async (req, res) => {
    const user = await verifyBearerToken(req);
    const result = await joinRoom(user.uid, req.body || {});
    res.json({ ...result, serverNow: Date.now() });
  }),
);

app.post(
  '/api/rooms/:roomCode/leave',
  asyncRoute(async (req, res) => {
    const user = await verifyBearerToken(req);
    const result = await leaveRoom(user.uid, req.params.roomCode);
    res.json(result);
  }),
);

app.post(
  '/api/rooms/:roomCode/presence',
  asyncRoute(async (req, res) => {
    const user = await verifyBearerToken(req);
    const connected = req.body?.connected !== false;
    await setPlayerPresence(user.uid, req.params.roomCode, connected);
    res.json({ ok: true, serverNow: Date.now() });
  }),
);

app.get(
  '/api/rooms/:roomCode/chat',
  asyncRoute(async (req, res) => {
    const user = await verifyBearerToken(req);
    const messages = await listRoomChatMessages(user.uid, req.params.roomCode, req.query.limit);
    res.json({ messages, serverNow: Date.now() });
  }),
);

app.post(
  '/api/rooms/:roomCode/chat',
  asyncRoute(async (req, res) => {
    const user = await verifyBearerToken(req);
    const message = await sendRoomChatMessage(user.uid, req.params.roomCode, {
      text: req.body?.text,
      replyToMessageId: req.body?.replyToMessageId,
    });
    res.status(201).json({ message, serverNow: Date.now() });
  }),
);

app.post(
  '/api/rooms/:roomCode/start',
  asyncRoute(async (req, res) => {
    const user = await verifyBearerToken(req);
    const result = await startGame(user.uid, req.params.roomCode);
    res.json({ ...result, serverNow: Date.now() });
  }),
);

app.post(
  '/api/rooms/:roomCode/next-round',
  asyncRoute(async (req, res) => {
    const user = await verifyBearerToken(req);
    const result = await startNextRound(
      user.uid,
      req.params.roomCode,
      req.body?.targetRounds,
    );
    res.json({ ...result, serverNow: Date.now() });
  }),
);

app.post(
  '/api/rooms/:roomCode/target-rounds',
  asyncRoute(async (req, res) => {
    const user = await verifyBearerToken(req);
    const result = await updateRoomTargetRounds(
      user.uid,
      req.params.roomCode,
      req.body?.targetRounds,
    );
    res.json({ ...result, serverNow: Date.now() });
  }),
);

app.post(
  '/api/rooms/:roomCode/select-card',
  asyncRoute(async (req, res) => {
    const user = await verifyBearerToken(req);
    const result = await selectCard(user.uid, req.params.roomCode, req.body?.cardIndex);
    res.json({ ...result, serverNow: Date.now() });
  }),
);

app.post(
  '/api/rooms/:roomCode/start-guessing',
  asyncRoute(async (req, res) => {
    await verifyBearerToken(req);
    const result = await startGuessing(req.params.roomCode);
    res.json({ ...result, serverNow: Date.now() });
  }),
);

app.post(
  '/api/rooms/:roomCode/guess',
  asyncRoute(async (req, res) => {
    const user = await verifyBearerToken(req);
    const result = await submitGuess(user.uid, req.params.roomCode, req.body?.targetUid);
    res.json({ ...result, serverNow: Date.now() });
  }),
);

app.post(
  '/api/rooms/:roomCode/expire-timer',
  asyncRoute(async (req, res) => {
    await verifyBearerToken(req);
    const result = await expireGuessTimer(req.params.roomCode);
    res.json({ ...result, serverNow: Date.now() });
  }),
);

app.post(
  '/api/rooms/:roomCode/resolve-disconnected',
  asyncRoute(async (req, res) => {
    const user = await verifyBearerToken(req);
    const action = req.body?.action === 'move_to_end' ? 'move_to_end' : 'auto_pick';
    const result = await resolveDisconnectedPlayer(user.uid, req.params.roomCode, action);
    res.json({ ...result, serverNow: Date.now() });
  }),
);

app.post(
  '/api/rooms/:roomCode/transfer-host',
  asyncRoute(async (req, res) => {
    const user = await verifyBearerToken(req);
    const result = await transferHost(user.uid, req.params.roomCode, req.body?.newHostUid);
    res.json(result);
  }),
);

app.post(
  '/api/rooms/:roomCode/remove-player',
  asyncRoute(async (req, res) => {
    const user = await verifyBearerToken(req);
    const targetUid = typeof req.body?.targetUid === 'string' ? req.body.targetUid : '';
    const result = await removePlayer(user.uid, req.params.roomCode, targetUid, false);
    res.json(result);
  }),
);

app.post(
  '/api/rooms/:roomCode/end',
  asyncRoute(async (req, res) => {
    const user = await verifyBearerToken(req);
    const result = await endGame(user.uid, req.params.roomCode, false);
    res.json(result);
  }),
);

// ---------- Authenticated Administrator Routes ----------

// In-memory brute-force rate limiter for in-game admin password attempts (max 8 attempts per 15 min per IP)
const inGamePasswordAttempts = new Map<string, { count: number; resetAt: number }>();

function checkInGamePasswordRateLimit(ip: string) {
  const now = Date.now();
  const entry = inGamePasswordAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    inGamePasswordAttempts.set(ip, { count: 1, resetAt: now + 15 * 60 * 1000 });
    return;
  }
  entry.count += 1;
  if (entry.count > 8) {
    throw new HttpError(
      429,
      'Too many failed password attempts. Please wait 15 minutes and try again.',
      'RATE_LIMITED',
    );
  }
}

// Separate In-Game Admin Panel password unlock (room-scoped session token, no email login required)
app.post(
  '/api/admin/in-game/verify',
  asyncRoute(async (req, res) => {
    const ip = req.ip || 'unknown';
    checkInGamePasswordRateLimit(ip);
    const roomCode = validateRoomCode(typeof req.body?.roomCode === 'string' ? req.body.roomCode : '');
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const { token, actor } = await authenticateInGameAdminPassword(roomCode, password);
    inGamePasswordAttempts.delete(ip);
    await writeAuditLog(
      actor,
      'IN_GAME_ADMIN_UNLOCK',
      roomCode,
      `Unlocked in-game admin panel for room ${roomCode}.`,
    );
    res.json({
      token,
      roomCode,
      expiresAt: actor.tokenExpMs,
    });
  }),
);

// Dashboard-only: view/set the In-Game Admin Panel password (strictly single-admin Firebase Email/Password)
app.get(
  '/api/admin/in-game-password',
  asyncRoute(async (req, res) => {
    await verifyAdminRequest(req);
    const status = await getInGameAdminPasswordStatus();
    res.json(status);
  }),
);

app.post(
  '/api/admin/in-game-password',
  asyncRoute(async (req, res) => {
    const admin = await verifyAdminRequest(req);
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    const result = await setInGameAdminPassword(admin, password);
    await writeAuditLog(
      admin,
      'UPDATE_IN_GAME_ADMIN_PASSWORD',
      'in_game_panel',
      'Administrator set or updated the in-game admin panel password.',
    );
    res.json({ configured: true, updatedAt: result.updatedAt });
  }),
);

app.get(
  '/api/admin/me',
  asyncRoute(async (req, res) => {
    const admin = await verifyAdminRequest(req);
    res.json({
      isAdmin: true,
      uid: admin.uid,
      email: admin.email,
      displayName: admin.displayName || admin.email,
      method: admin.method,
    });
  }),
);

app.get(
  '/api/admin/dashboard',
  asyncRoute(async (req, res) => {
    await verifyAdminRequest(req);
    const [roomsSnap, gamesSnap] = await Promise.all([
      adminDb.collection('rooms').orderBy('updatedAt', 'desc').limit(50).get(),
      adminDb.collection('games').orderBy('startedAt', 'desc').limit(50).get(),
    ]);

    const rooms = roomsSnap.docs.map((d) => d.data() as RoomDoc);
    const activeRooms = rooms.filter((r) => r.status !== 'ended');
    let totalOnlinePlayers = 0;

    // Count online players across active rooms
    const playerSnapshots = await Promise.all(
      activeRooms.slice(0, 20).map((r) =>
        adminDb
          .collection('rooms')
          .doc(r.roomCode)
          .collection('players')
          .where('connected', '==', true)
          .get(),
      ),
    );
    for (const ps of playerSnapshots) {
      totalOnlinePlayers += ps.size;
    }

    const completedGames = gamesSnap.docs.filter(
      (d) => (d.data() as GameSummaryDoc).status === 'ended',
    ).length;

    res.json({
      totalAdmins: 1,
      activeRooms: activeRooms.length,
      totalOnlinePlayers,
      totalCompletedGames: completedGames,
      recentActivity: rooms.slice(0, 12).map((r) => ({
        roomCode: r.roomCode,
        status: r.status,
        playerCount: r.playerCount,
        capacity: r.capacity,
        roundCount: r.roundCount,
        hostName: r.hostName,
        updatedAt: r.updatedAt,
      })),
    });
  }),
);

app.get(
  '/api/admin/rooms',
  asyncRoute(async (req, res) => {
    await verifyAdminRequest(req);
    const snap = await adminDb.collection('rooms').orderBy('updatedAt', 'desc').limit(40).get();
    const rooms = await Promise.all(
      snap.docs.map(async (d) => {
        const room = d.data() as RoomDoc;
        const playersSnap = await d.ref.collection('players').get();
        const players = playersSnap.docs.map((p) => p.data() as PlayerDoc);
        return { ...room, players };
      }),
    );
    res.json({ rooms });
  }),
);

app.get(
  '/api/admin/rooms/live',
  asyncRoute(async (req, res) => {
    await verifyAdminRequest(req);
    const rooms = await listAdminLiveRoomSummaries();
    res.json({ rooms, serverNow: Date.now() });
  }),
);

app.get(
  '/api/admin/rooms/stream',
  asyncRoute(async (req, res) => {
    const admin = await verifyAdminRequest(req);
    attachActiveRoomsStream(req, res, admin.tokenExpMs);
  }),
);

app.get(
  '/api/admin/rooms/:roomCode/live',
  asyncRoute(async (req, res) => {
    const roomCode = validateRoomCode(req.params.roomCode);
    await verifyRoomAdminRequest(req, roomCode);
    const snapshot = await buildAdminLiveRoomSnapshot(roomCode);
    res.json(snapshot);
  }),
);

app.get(
  '/api/admin/rooms/:roomCode/stream',
  asyncRoute(async (req, res) => {
    const roomCode = validateRoomCode(req.params.roomCode);
    const admin = await verifyRoomAdminRequest(req, roomCode);
    attachRoomLiveStream(req, res, roomCode, admin.tokenExpMs);
  }),
);

app.post(
  '/api/admin/rooms/:roomCode/pause',
  asyncRoute(async (req, res) => {
    const roomCode = validateRoomCode(req.params.roomCode);
    const admin = await verifyRoomAdminRequest(req, roomCode);
    const result = await adminPauseGame(roomCode);
    await writeAuditLog(admin, 'PAUSE_GAME', roomCode, 'Administrator paused the game.');
    res.json({ ...result, serverNow: Date.now() });
  }),
);

app.post(
  '/api/admin/rooms/:roomCode/resume',
  asyncRoute(async (req, res) => {
    const roomCode = validateRoomCode(req.params.roomCode);
    const admin = await verifyRoomAdminRequest(req, roomCode);
    const result = await adminResumeGame(roomCode);
    await writeAuditLog(admin, 'RESUME_GAME', roomCode, 'Administrator resumed the game.');
    res.json({ ...result, serverNow: Date.now() });
  }),
);

app.post(
  '/api/admin/rooms/:roomCode/restart-round',
  asyncRoute(async (req, res) => {
    const roomCode = validateRoomCode(req.params.roomCode);
    const admin = await verifyRoomAdminRequest(req, roomCode);
    const result = await adminRestartRound(roomCode);
    await writeAuditLog(
      admin,
      'RESTART_ROUND',
      roomCode,
      `Administrator restarted Round ${result.round.roundNumber}.`,
    );
    res.json({ ...result, serverNow: Date.now() });
  }),
);

app.post(
  '/api/admin/rooms/:roomCode/force-end-round',
  asyncRoute(async (req, res) => {
    const roomCode = validateRoomCode(req.params.roomCode);
    const admin = await verifyRoomAdminRequest(req, roomCode);
    const result = await adminForceEndRound(roomCode);
    await writeAuditLog(
      admin,
      'FORCE_END_ROUND',
      roomCode,
      'Administrator forced current round to end.',
    );
    res.json({ ...result, serverNow: Date.now() });
  }),
);

app.get(
  '/api/admin/rooms/:roomCode/next-round-config',
  asyncRoute(async (req, res) => {
    const roomCode = validateRoomCode(req.params.roomCode);
    await verifyRoomAdminRequest(req, roomCode);
    const config = await getNextRoundConfig(roomCode);
    res.json({ config });
  }),
);

app.put(
  '/api/admin/rooms/:roomCode/next-round-config',
  asyncRoute(async (req, res) => {
    const roomCode = validateRoomCode(req.params.roomCode);
    const admin = await verifyRoomAdminRequest(req, roomCode);
    const config = await saveNextRoundConfig(
      roomCode,
      admin.email,
      req.body?.mode,
      req.body?.assignments,
    );
    await writeAuditLog(
      admin,
      config.mode === 'automatic' ? 'SET_ASSIGNMENT_MODE' : 'SET_NEXT_ROUND_ASSIGNMENTS',
      roomCode,
      config.mode === 'manual'
        ? `Configured manual character assignments for next round (${Object.keys(config.assignments).length} players).`
        : config.mode === 'ram_sita_only'
          ? 'Configured RAM & SITA manually for next round (remaining players random).'
          : 'Switched next-round assignment mode to Automatic Random Assignment.',
    );
    res.json({ config });
  }),
);

app.post(
  '/api/admin/rooms/:roomCode/end',
  asyncRoute(async (req, res) => {
    const roomCode = validateRoomCode(req.params.roomCode);
    const admin = await verifyRoomAdminRequest(req, roomCode);
    const result = await endGame(admin.uid, roomCode, true);
    await writeAuditLog(admin, 'END_ROOM', roomCode, 'Administrator ended room.');
    res.json(result);
  }),
);

app.post(
  '/api/admin/rooms/:roomCode/remove-player',
  asyncRoute(async (req, res) => {
    const roomCode = validateRoomCode(req.params.roomCode);
    const admin = await verifyRoomAdminRequest(req, roomCode);
    const targetUid = typeof req.body?.targetUid === 'string' ? req.body.targetUid : '';
    const result = await removePlayer(admin.uid, roomCode, targetUid, true);
    await writeAuditLog(
      admin,
      'REMOVE_PLAYER',
      `${roomCode}:${targetUid}`,
      'Administrator removed player from room.',
    );
    res.json(result);
  }),
);

app.get(
  '/api/admin/history',
  asyncRoute(async (req, res) => {
    await verifyAdminRequest(req);
    const limitNum = Math.min(50, Math.max(5, Number(req.query.limit) || 20));
    const cursor = typeof req.query.cursor === 'string' ? req.query.cursor : null;

    let q = adminDb.collection('games').orderBy('startedAt', 'desc').limit(limitNum);
    if (cursor) {
      q = adminDb.collection('games').orderBy('startedAt', 'desc').startAfter(cursor).limit(limitNum);
    }

    const snap = await q.get();
    const games = snap.docs.map((d) => d.data() as GameSummaryDoc);
    const nextCursor = games.length === limitNum ? games[games.length - 1].startedAt : null;
    res.json({ games, nextCursor });
  }),
);

app.get(
  '/api/admin/history/:roomCode/rounds',
  asyncRoute(async (req, res) => {
    await verifyAdminRequest(req);
    const roomCode = validateRoomCode(req.params.roomCode);
    const snap = await adminDb
      .collection('games')
      .doc(roomCode)
      .collection('roundHistory')
      .orderBy('roundNumber', 'asc')
      .limit(50)
      .get();
    res.json({ rounds: snap.docs.map((d) => d.data()) });
  }),
);

function sanitizeCharacterPayload(body: Record<string, unknown>, existing?: CharacterDoc) {
  const name = typeof body.name === 'string' ? body.name.trim() : existing?.name || '';
  if (name.length < 2 || name.length > 48) {
    throw new HttpError(400, 'Character name must be 2–48 characters.', 'INVALID_CHARACTER');
  }
  const description =
    typeof body.description === 'string' ? body.description.trim() : existing?.description || '';
  if (description.length < 4 || description.length > 360) {
    throw new HttpError(400, 'Description must be 4–360 characters.', 'INVALID_CHARACTER');
  }
  const points = Number(body.points !== undefined ? body.points : existing?.points ?? 300);
  if (!Number.isInteger(points) || points < 0 || points > 10000) {
    throw new HttpError(400, 'Points must be an integer between 0 and 10,000.', 'INVALID_POINTS');
  }
  const imageUrl = typeof body.imageUrl === 'string' ? body.imageUrl.trim() : existing?.imageUrl || '';
  if (imageUrl.length > 110_000) {
    throw new HttpError(400, 'Image payload is too large. Please use a smaller image.', 'IMAGE_TOO_LARGE');
  }
  if (
    imageUrl &&
    !imageUrl.startsWith('https://') &&
    !imageUrl.startsWith('/src/assets/') &&
    !imageUrl.startsWith('data:image/jpeg;base64,') &&
    !imageUrl.startsWith('data:image/webp;base64,') &&
    !imageUrl.startsWith('data:image/png;base64,')
  ) {
    throw new HttpError(400, 'Image must be an HTTPS URL or uploaded PNG/JPEG/WebP image.', 'INVALID_IMAGE');
  }

  const accentColor =
    typeof body.accentColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(body.accentColor)
      ? body.accentColor
      : existing?.accentColor || '#D4AF37';

  const isMandatory = existing?.mandatory === true;
  const enabled = isMandatory ? true : body.enabled !== false;

  return { name, description, points, imageUrl, accentColor, enabled };
}

app.post(
  '/api/admin/characters',
  asyncRoute(async (req, res) => {
    const admin = await verifyAdminRequest(req);
    const clean = sanitizeCharacterPayload(req.body || {});
    const slug = clean.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_|_$/g, '')
      .slice(0, 32);
    const id = slug ? `${slug}_${Date.now().toString(36)}` : `char_${Date.now().toString(36)}`;

    const doc: CharacterDoc = {
      id,
      name: clean.name,
      description: clean.description,
      imageUrl: clean.imageUrl,
      accentColor: clean.accentColor,
      points: clean.points,
      enabled: clean.enabled,
      specialRole: 'ORDINARY',
      mandatory: false,
      updatedAt: new Date().toISOString(),
    };

    await adminDb.collection('characters').doc(id).set(doc);
    await writeAuditLog(admin, 'CREATE_CHARACTER', id, `Created character ${clean.name} (${clean.points} pts).`);
    res.status(201).json({ character: doc });
  }),
);

app.put(
  '/api/admin/characters/:id',
  asyncRoute(async (req, res) => {
    const admin = await verifyAdminRequest(req);
    const charId = req.params.id;
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(charId)) {
      throw new HttpError(400, 'Invalid character ID.', 'INVALID_ID');
    }

    const ref = adminDb.collection('characters').doc(charId);
    const snap = await ref.get();
    if (!snap.exists) {
      throw new HttpError(404, 'Character not found.', 'NOT_FOUND');
    }
    const existing = snap.data() as CharacterDoc;
    const clean = sanitizeCharacterPayload(req.body || {}, existing);

    if (existing.mandatory && req.body?.enabled === false) {
      throw new HttpError(400, `${existing.name} is a mandatory special character and cannot be disabled.`, 'MANDATORY_CHARACTER');
    }

    const updated: CharacterDoc = {
      ...existing,
      name: existing.mandatory ? existing.name : clean.name,
      description: clean.description,
      imageUrl: clean.imageUrl,
      accentColor: clean.accentColor,
      points: existing.mandatory ? existing.points : clean.points,
      enabled: existing.mandatory ? true : clean.enabled,
      updatedAt: new Date().toISOString(),
    };

    await ref.set(updated);
    await writeAuditLog(
      admin,
      'UPDATE_CHARACTER',
      charId,
      `Updated ${updated.name} (${updated.points} pts, enabled=${updated.enabled}).`,
    );
    res.json({ character: updated });
  }),
);

app.delete(
  '/api/admin/characters/:id',
  asyncRoute(async (req, res) => {
    const admin = await verifyAdminRequest(req);
    const charId = req.params.id;
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(charId)) {
      throw new HttpError(400, 'Invalid character ID.', 'INVALID_ID');
    }

    const ref = adminDb.collection('characters').doc(charId);
    const snap = await ref.get();
    if (!snap.exists) {
      throw new HttpError(404, 'Character not found.', 'NOT_FOUND');
    }
    const existing = snap.data() as CharacterDoc;
    if (existing.mandatory) {
      throw new HttpError(400, 'Mandatory RAM and SITA characters cannot be deleted.', 'MANDATORY_CHARACTER');
    }

    await ref.delete();
    await writeAuditLog(admin, 'DELETE_CHARACTER', charId, `Deleted character ${existing.name}.`);
    res.json({ deleted: true });
  }),
);

app.get(
  '/api/admin/audio/config',
  asyncRoute(async (req, res) => {
    await verifyAdminRequest(req);
    const [config, storageStatus] = await Promise.all([
      getAudioSettings(),
      getAudioStorageStatus(false),
    ]);
    res.json({ config, storageStatus, serverNow: Date.now() });
  }),
);

app.put(
  '/api/admin/audio/config',
  asyncRoute(async (req, res) => {
    const admin = await verifyAdminRequest(req);
    const config = await saveAudioSettings(admin, req.body);
    broadcastAudioConfigUpdate(config);
    await writeAuditLog(
      admin,
      'UPDATE_AUDIO_SETTINGS',
      'audio',
      `Updated Find Sita audio settings (master=${config.masterEnabled ? 'ON' : 'OFF'}, volume=${Math.round(config.masterVolume * 100)}%, v${config.version}).`,
    );
    res.json({ config, serverNow: Date.now() });
  }),
);

app.post(
  '/api/admin/audio/reset',
  asyncRoute(async (req, res) => {
    const admin = await verifyAdminRequest(req);
    const eventId = req.body?.eventId;
    const { config, resetScope } = await resetAudioSettings(eventId);
    broadcastAudioConfigUpdate(config);
    await writeAuditLog(
      admin,
      'RESET_AUDIO_SETTINGS',
      String(resetScope),
      resetScope === 'all'
        ? 'Reset all Find Sita audio events and volumes to defaults.'
        : `Reset audio event "${resetScope}" to default.`,
    );
    res.json({ config, resetScope, serverNow: Date.now() });
  }),
);

app.post(
  '/api/admin/audio/upload',
  express.raw({
    type: [
      'audio/mpeg',
      'audio/mp3',
      'audio/wav',
      'audio/x-wav',
      'audio/wave',
      'audio/ogg',
      'application/ogg',
      'application/octet-stream',
    ],
    limit: `${MAX_AUDIO_UPLOAD_BYTES + 65536}b`,
  }),
  asyncRoute(async (req, res) => {
    const admin = await verifyAdminRequest(req);
    const eventId = typeof req.headers['x-audio-event-id'] === 'string'
      ? req.headers['x-audio-event-id'].trim()
      : '';
    const rawFileNameHeader = (() => {
      const h = req.headers['x-audio-filename'];
      if (typeof h !== 'string' || !h.trim()) return 'custom_audio';
      try {
        return decodeURIComponent(h);
      } catch {
        return h;
      }
    })();
    const contentType = typeof req.headers['content-type'] === 'string'
      ? req.headers['content-type']
      : undefined;

    if (!Buffer.isBuffer(req.body)) {
      throw new HttpError(
        400,
        'Expected binary audio file upload (MP3, WAV, or OGG).',
        'INVALID_AUDIO_FILE',
      );
    }

    const uploaded = await uploadCustomAudioFile(eventId, rawFileNameHeader, contentType, req.body);
    await writeAuditLog(
      admin,
      'UPLOAD_AUDIO_ASSET',
      uploaded.eventId,
      `Uploaded custom audio "${uploaded.fileName}" (${Math.round(uploaded.sizeBytes / 1024)} KB) for ${uploaded.eventId}.`,
    );
    res.status(201).json({ uploaded, serverNow: Date.now() });
  }),
);

app.get(
  '/api/admin/audit-logs',
  asyncRoute(async (req, res) => {
    await verifyAdminRequest(req);
    const snap = await adminDb
      .collection('adminAuditLogs')
      .orderBy('createdAt', 'desc')
      .limit(30)
      .get();
    res.json({ logs: snap.docs.map((d) => ({ id: d.id, ...d.data() })) });
  }),
);

// ---------- JSON API Error Handler ----------

let loggedIamWarning = false;

app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: err.message, code: err.code });
    return;
  }
  const msg = err instanceof Error ? err.message : 'Unexpected server error.';
  if (msg.includes('PERMISSION_DENIED') || msg.includes('7 PERMISSION_DENIED')) {
    if (!loggedIamWarning) {
      loggedIamWarning = true;
      console.warn(
        '[Firestore IAM] Server service account needs roles/datastore.user on sk-new-494202.',
      );
    }
    res.status(503).json({
      error:
        'Database permission denied on server. Ensure the server service account has the Cloud Datastore User (roles/datastore.user) IAM role on sk-new-494202.',
      code: 'FIRESTORE_IAM_REQUIRED',
    });
    return;
  }
  if (
    msg.includes('NO_ADC_FOUND') ||
    msg.includes('Could not load the default credentials')
  ) {
    console.error(
      '[Firebase Admin] Missing credentials: set FIREBASE_SERVICE_ACCOUNT_JSON on this host.',
    );
    res.status(503).json({
      error:
        'Server Firebase credentials are not configured. Set FIREBASE_SERVICE_ACCOUNT_JSON in the server environment.',
      code: 'FIREBASE_CREDENTIALS_REQUIRED',
    });
    return;
  }
  console.error('[API Error]', msg);
  res.status(500).json({ error: 'An unexpected server error occurred. Please try again.', code: 'INTERNAL_ERROR' });
});

// ---------- Start Server with Vite Middleware (Dev) or Static Dist (Prod) ----------

async function startServer() {
  const httpServer = http.createServer(app);
  attachPresenceWebSocketServer(httpServer);

  // Serve built-in Find Sita audio assets with full Accept-Ranges (HTTP 206) support
  // for desktop, Android Chrome, and Safari HTMLAudioElement & Web Audio playback.
  const publicAudioDir = path.resolve(process.cwd(), 'public', 'audio');
  const distAudioDir = path.join(DIST_DIR, 'audio');
  const audioStaticOpts = {
    acceptRanges: true,
    etag: true,
    maxAge: IS_PROD ? '1h' : 0,
  };
  if (IS_PROD && fs.existsSync(distAudioDir)) {
    app.use('/audio', express.static(distAudioDir, audioStaticOpts));
  }
  if (fs.existsSync(publicAudioDir)) {
    app.use('/audio', express.static(publicAudioDir, audioStaticOpts));
  }

  if (!IS_PROD) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    if (!HAS_DIST_BUILD) {
      throw new Error(
        `Production build missing at ${DIST_DIR}. Run "npm run build" before starting the production server.`,
      );
    }
    app.use(express.static(DIST_DIR));
    app.get('*', (req, res) => {
      if (req.path.startsWith('/api/')) {
        res.status(404).json({ error: 'API route not found.', code: 'NOT_FOUND' });
        return;
      }
      res.sendFile(path.join(DIST_DIR, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`FIND SITA server listening on http://0.0.0.0:${PORT} (${IS_PROD ? 'production' : 'development'})`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start FIND SITA server:', err);
  process.exit(1);
});
