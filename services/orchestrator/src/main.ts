import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { constants, setPriority } from 'node:os';
import { join, resolve } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { API_PREFIX, DEFAULT_PORT, DEMO_PAIRING_CODE, DeviceRole, ROUTES } from '@craftops/contracts';
import pkg from '../package.json' with { type: 'json' };
import { ConfigError, automationNotice, isLoopback, knownSecrets, loadConfig, resolveDataDir, resolveMode } from './config';
import { openDb, type Db } from './db';
import { createAuth } from './http/auth';
import { createServer } from './http/server';

const DB_FILE = 'craftops.db';
/** Read by the desktop app (src-tauri/src/lib.rs `local_pairing_key`), which looks in the default data directory only. */
const LOCAL_KEY_FILE = 'local-pairing.key';
const SHUTDOWN_GRACE_MS = 10_000;

const USAGE = `CraftOps server ${pkg.version}

  craftops [serve] [--demo]         run the server (demo mode unless CRAFTOPS_MODE=live)
  craftops pair-code [--role R]     print a one-time pairing code (admin | operator | viewer; default admin)
  craftops devices                  list paired devices
  craftops revoke <device-id>       remove a device; its token stops working at once
  craftops backup [--out DIR]       write a consistent copy of the database
  craftops restore <file> --yes     replace the database with a backup (stop the server first)

Maintenance commands act on the data directory selected by CRAFTOPS_MODE / --demo and CRAFTOPS_DATA_DIR.`;

/** A problem to show the user as-is, without a stack trace. */
class CliError extends Error {}

function crash(what: string, err: unknown): never {
  console.error(`[craftops] fatal: ${what}`);
  console.error(err);
  process.exit(1);
}
process.on('uncaughtException', (err) => crash('uncaught exception', err));
process.on('unhandledRejection', (err) => crash('unhandled promise rejection', err));

async function backupDb(db: Db, destDir: string): Promise<string> {
  mkdirSync(destDir, { recursive: true });
  const path = join(destDir, `craftops-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
  await backup(db, path);
  return path;
}

async function serve(argv: string[]) {
  const config = loadConfig(process.env, argv);
  // Agents, and the builds and tests they start, inherit this: the computer stays usable while they work.
  setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
  mkdirSync(config.dataDir, { recursive: true });
  const live = config.mode === 'live' ? (await import('./live')).createLivePorts(config) : null;
  const ports = live?.ports ?? (await import('@craftops/test-fixtures')).createDemoPorts({ speed: config.demoSpeed });
  // imported here so the maintenance commands never load the scheduler and pipeline
  const { createCore } = await import('./core');
  const core = createCore({ dbPath: join(config.dataDir, DB_FILE), mode: config.mode, ports, version: pkg.version, secrets: [...knownSecrets(process.env), ...(live?.secrets ?? [])] });
  // live only: the desktop app on this computer pairs with this instead of a typed code. Whoever can read the data folder could mint a code anyway.
  const localKey = config.mode === 'live' ? randomBytes(32).toString('hex') : undefined;
  const localKeyPath = join(config.dataDir, LOCAL_KEY_FILE);
  const server = createServer(core, {
    mode: config.mode,
    localKey,
    version: pkg.version,
    host: config.host,
    dataDir: config.dataDir,
    allowedOrigins: config.allowedOrigins,
    webhookSecret: config.github?.webhookSecret ?? null,
    tls: config.tls && { cert: readFileSync(config.tls.certPath), key: readFileSync(config.tls.keyPath) },
    logger: true,
  });

  let stopping = false;
  const shutdown = (signal: string) => {
    if (stopping) return;
    stopping = true;
    console.log(`${signal} received: closing connections and stopping runs`);
    if (localKey) rmSync(localKeyPath, { force: true });
    setTimeout(() => crash('shutdown timed out', new Error(`still busy after ${SHUTDOWN_GRACE_MS} ms`)), SHUTDOWN_GRACE_MS).unref();
    void server
      .close()
      .then(() => core.stop())
      .then(
        () => process.exit(0),
        (err) => crash('shutdown failed', err),
      );
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  try {
    await server.listen({ host: config.host, port: config.port });
  } catch (err) {
    await core.stop();
    throw new CliError(`Could not listen on ${config.host}:${config.port}: ${err instanceof Error ? err.message : String(err)}`);
  }
  core.start();
  // only once the port is ours: a second start that fails to listen must not replace the running server's key
  if (localKey) writeFileSync(localKeyPath, localKey, { mode: 0o600 });

  const { port } = server.server.address() as AddressInfo;
  const pairing =
    config.mode === 'demo' && isLoopback(config.host)
      ? `${DEMO_PAIRING_CODE}  (demo data; accepted on this machine only)`
      : server.auth.hasAdmin()
        ? 'run "craftops pair-code" to add a device'
        : `${server.auth.createPairingCode('admin').code}  (admin, single use, valid for 10 minutes)`;
  console.log(
    [
      '',
      `CraftOps ${pkg.version} (${config.mode} mode)`,
      `  URL        ${config.tls ? 'https' : 'http'}://${config.host.includes(':') ? `[${config.host}]` : config.host}:${port}`,
      `  Data       ${config.dataDir}`,
      `  Pair with  ${pairing}`,
      ...(localKey ? ['  This PC    the desktop app pairs without a code: choose "Local server"'] : []),
      ...(live ? [...live.notes, automationNotice(core.snapshot().server.paused)].map((line) => `  ${line}`) : []),
      '',
    ].join('\n'),
  );
}

async function maintain(command: string, argv: string[], args: string[], flags: { role?: string; out?: string; yes?: boolean }) {
  const dataDir = resolveDataDir(process.env, resolveMode(process.env, argv));
  const dbPath = join(dataDir, DB_FILE);
  const open = () => {
    if (!existsSync(dbPath)) throw new CliError(`No CraftOps database at ${dbPath}. Start the server once, or check CRAFTOPS_MODE and CRAFTOPS_DATA_DIR.`);
    return openDb(dbPath);
  };

  switch (command) {
    case 'pair-code': {
      const role = DeviceRole.safeParse(flags.role ?? 'admin');
      if (!role.success) throw new CliError(`--role must be one of ${DeviceRole.options.join(', ')}`);
      const code = createAuth(open()).createPairingCode(role.data);
      return console.log(`Pairing code ${code.code} (${code.role}, single use, expires ${code.expiresAt})`);
    }
    case 'devices': {
      const devices = createAuth(open()).devices();
      return devices.length ? console.table(devices.map(({ current: _current, ...device }) => device)) : console.log('No devices are paired.');
    }
    case 'revoke': {
      if (!args[0]) throw new CliError('Usage: craftops revoke <device-id>  (see "craftops devices")');
      const removed = createAuth(open()).revoke(args[0]);
      if (!removed) throw new CliError(`No device with id ${args[0]}.`);
      // the running server notices within a minute and drops the device's live connection
      return console.log(`Revoked "${removed.name}" (${removed.role}). Its token no longer works.`);
    }
    case 'backup': {
      const path = await backupDb(open(), flags.out ? resolve(flags.out) : join(dataDir, 'backups'));
      return console.log(`Backup written to ${path} (${statSync(path).size} bytes)`);
    }
    case 'restore': {
      const source = args[0] && resolve(args[0]);
      if (!source || !existsSync(source)) throw new CliError('Usage: craftops restore <backup-file> --yes');
      const from = new DatabaseSync(source, { readOnly: true });
      const healthy = () => {
        try {
          return (from.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined)?.quick_check === 'ok';
        } catch {
          return false;
        }
      };
      if (!healthy()) throw new CliError(`${source} is not a healthy SQLite database; nothing was changed.`);
      if (!flags.yes) throw new CliError(`This replaces ${dbPath} with ${source}.\nStop the server, then run the command again with --yes. The current database is backed up first.`);
      const health = `http${process.env.CRAFTOPS_TLS_CERT ? 's' : ''}://${process.env.CRAFTOPS_HOST?.trim() || '127.0.0.1'}:${process.env.CRAFTOPS_PORT?.trim() || DEFAULT_PORT}${API_PREFIX}${ROUTES.health}`;
      if (await fetch(health, { signal: AbortSignal.timeout(1500) }).then((res) => res.ok, () => false)) throw new CliError('The server is still running. Stop it before restoring; nothing was changed.');
      mkdirSync(dataDir, { recursive: true });
      if (existsSync(dbPath)) {
        const current = openDb(dbPath);
        console.log(`Current database saved to ${await backupDb(current, join(dataDir, 'backups'))}`);
        current.close();
      }
      // SQLite's own backup copies page by page under its locks, so a stale WAL can never be paired with the new file
      await backup(from, dbPath);
      from.close();
      return console.log(`Restored ${dbPath} from ${source}`);
    }
    default:
      throw new CliError(`Unknown command "${command}".\n\n${USAGE}`);
  }
}

async function main(argv: string[]) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { demo: { type: 'boolean' }, role: { type: 'string' }, out: { type: 'string' }, yes: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } },
  });
  const [command = 'serve', ...args] = positionals;
  if (values.help || command === 'help') return console.log(USAGE);
  return command === 'serve' ? serve(argv) : maintain(command, argv, args, values);
}

main(process.argv.slice(2)).catch((err) => {
  if (err instanceof ConfigError) console.error(`CraftOps cannot start:\n${err.problems.map((problem) => `  - ${problem}`).join('\n')}`);
  else if (err instanceof CliError || String((err as { code?: unknown }).code).startsWith('ERR_PARSE_ARGS')) console.error((err as Error).message);
  else crash('startup failed', err);
  process.exit(1);
});
