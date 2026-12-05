import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { DEMO_PAIRING_CODE, type Device, type DeviceRole, type PairRequest, type PairingCode } from '@craftops/contracts';
import { migrate, type Db } from '../db';

const TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 10 * 60 * 1000;
const SEEN_INTERVAL_MS = 60_000;
/** No 0/O, 1/I/L: codes are read off a terminal and typed on a phone. */
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

/** Append-only (see `migrate`). Only hashes of tokens and pairing codes are stored. */
const MIGRATIONS = [
  `CREATE TABLE devices (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     platform TEXT NOT NULL,
     role TEXT NOT NULL,
     token_hash TEXT NOT NULL UNIQUE,
     created_at TEXT NOT NULL,
     last_seen_at TEXT,
     expires_at TEXT,
     push_token TEXT
   );
   CREATE TABLE pairing_codes (
     code_hash TEXT PRIMARY KEY,
     role TEXT NOT NULL,
     expires_at TEXT NOT NULL,
     used_at TEXT
   );`,
];

interface DeviceRow {
  id: string;
  name: string;
  platform: string;
  role: string;
  token_hash: string;
  created_at: string;
  last_seen_at: string | null;
  expires_at: string | null;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest();
/** Codes are matched case-insensitively and without the dash. */
const hashCode = (code: string) => sha256(code.toUpperCase().replace(/[^A-Z0-9]/g, ''));
const DEMO_CODE_HASH = hashCode(DEMO_PAIRING_CODE);
const iso = (ms: number) => new Date(ms).toISOString();

const toDevice = (row: DeviceRow, currentId?: string): Device => ({
  id: row.id,
  name: row.name,
  platform: row.platform as Device['platform'],
  role: row.role as DeviceRole,
  createdAt: row.created_at,
  lastSeenAt: row.last_seen_at,
  expiresAt: row.expires_at,
  current: row.id === currentId,
});

export interface AuthOptions {
  /** accept DEMO_PAIRING_CODE: demo mode on a loopback bind only */
  demoCode?: boolean;
  /** a secret that only the user running the server can read (main.ts leaves it in the data folder): pairs an admin, from this computer only, any number of times */
  localKey?: string;
  now?: () => number;
}

/** Devices, device tokens and pairing codes, kept in the core's database under the "http" namespace. */
export function createAuth(db: Db, opts: AuthOptions = {}) {
  migrate(db, 'http', MIGRATIONS);
  const now = opts.now ?? Date.now;
  const localKeyHash = opts.localKey ? hashCode(opts.localKey) : null;

  const insertCode = db.prepare('INSERT INTO pairing_codes (code_hash, role, expires_at) VALUES (?, ?, ?)');
  const purgeCodes = db.prepare('DELETE FROM pairing_codes WHERE expires_at <= ?');
  // single use: the UPDATE itself claims the code, so two concurrent requests cannot both win
  const claimCode = db.prepare('UPDATE pairing_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND expires_at > ? RETURNING role');
  const insertDevice = db.prepare('INSERT INTO devices (id, name, platform, role, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const deviceByHash = db.prepare('SELECT * FROM devices WHERE token_hash = ?');
  const touchDevice = db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?');
  const listDevices = db.prepare('SELECT * FROM devices ORDER BY created_at');
  const deleteDevice = db.prepare('DELETE FROM devices WHERE id = ? RETURNING *');
  const activeDevice = db.prepare('SELECT 1 FROM devices WHERE id = ? AND (expires_at IS NULL OR expires_at > ?)');
  const countAdmins = db.prepare("SELECT COUNT(*) AS n FROM devices WHERE role = 'admin' AND (expires_at IS NULL OR expires_at > ?)");
  const setPush = db.prepare('UPDATE devices SET push_token = ? WHERE id = ?');
  const clearPush = db.prepare('UPDATE devices SET push_token = NULL WHERE push_token = ?');
  const pushTokens = db.prepare('SELECT DISTINCT push_token FROM devices WHERE push_token IS NOT NULL AND (expires_at IS NULL OR expires_at > ?)');

  return {
    createPairingCode(role: DeviceRole): PairingCode {
      const at = now();
      purgeCodes.run(iso(at));
      const chars = Array.from({ length: 8 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]);
      const code = `${chars.slice(0, 4).join('')}-${chars.slice(4).join('')}`;
      const expiresAt = iso(at + CODE_TTL_MS);
      insertCode.run(hashCode(code).toString('hex'), role, expiresAt);
      return { code, role, expiresAt };
    },

    /** Exchanges a pairing code for a device token. The raw token exists only in the return value. `local`: the request came from this computer. */
    pair(input: PairRequest, local = false): { token: string; device: Device } | null {
      const at = now();
      const codeHash = hashCode(input.code);
      const role =
        (opts.demoCode && timingSafeEqual(codeHash, DEMO_CODE_HASH)) || (local && localKeyHash !== null && timingSafeEqual(codeHash, localKeyHash))
          ? 'admin'
          : (claimCode.get(iso(at), codeHash.toString('hex'), iso(at)) as { role: DeviceRole } | undefined)?.role;
      if (!role) return null;
      const token = randomBytes(32).toString('base64url');
      const row: DeviceRow = {
        id: randomUUID(),
        name: input.deviceName,
        platform: input.platform,
        role,
        token_hash: sha256(token).toString('hex'),
        created_at: iso(at),
        last_seen_at: null,
        expires_at: iso(at + TOKEN_TTL_MS),
      };
      insertDevice.run(row.id, row.name, row.platform, row.role, row.token_hash, row.created_at, row.expires_at);
      return { token, device: toDevice(row, row.id) };
    },

    /** The device a token belongs to, or null when it is unknown, revoked (deleted) or expired. */
    authenticate(token: string): Device | null {
      const hash = sha256(token);
      const row = deviceByHash.get(hash.toString('hex')) as DeviceRow | undefined;
      if (!row || !timingSafeEqual(Buffer.from(row.token_hash, 'hex'), hash)) return null;
      const at = now();
      if (row.expires_at && Date.parse(row.expires_at) <= at) return null;
      if (!row.last_seen_at || at - Date.parse(row.last_seen_at) >= SEEN_INTERVAL_MS) {
        row.last_seen_at = iso(at);
        touchDevice.run(row.last_seen_at, row.id);
      }
      return toDevice(row, row.id);
    },

    devices: (currentId?: string): Device[] => (listDevices.all() as unknown as DeviceRow[]).map((row) => toDevice(row, currentId)),
    /** Revocation is deletion: the token hash is gone, so the token can never authenticate again. */
    revoke(id: string): Device | null {
      const row = deleteDevice.get(id) as DeviceRow | undefined;
      return row ? toDevice(row) : null;
    },
    /** false once the device is revoked or its token expired */
    isActive: (id: string) => activeDevice.get(id, iso(now())) !== undefined,
    hasAdmin: () => (countAdmins.get(iso(now())) as { n: number }).n > 0,

    setPushToken: (deviceId: string, expoPushToken: string) => void setPush.run(expoPushToken, deviceId),
    clearPushToken: (expoPushToken: string) => void clearPush.run(expoPushToken),
    pushTokens: () => (pushTokens.all(iso(now())) as Array<{ push_token: string }>).map((row) => row.push_token),
  };
}

export type Auth = ReturnType<typeof createAuth>;
