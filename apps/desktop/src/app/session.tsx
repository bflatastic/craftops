import { createClient, type CraftOpsClient } from '@craftops/api-client';
import { DEFAULT_PORT, type DeviceRole, type PairResponse } from '@craftops/contracts';
import { createContext, use, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { platform } from '../platform';

const TOKEN_KEY = 'device-token';
const META_KEY = 'craftops.session';
/** Where a CraftOps server on this computer listens. */
export const LOCAL_URL = `http://127.0.0.1:${DEFAULT_PORT}`;

interface SessionMeta {
  url: string;
  role: DeviceRole | null;
  /** live-mode onboarding checklist still to be completed */
  setupPending: boolean;
  /** a live server on this computer: the desktop app starts it at launch when it is not running */
  managed: boolean;
}

/** loading: reading the keychain · unpaired: no token · setup: paired, onboarding checklist · ready: the app */
export type SessionPhase = 'loading' | 'unpaired' | 'setup' | 'ready';

export interface Session {
  client: CraftOpsClient;
  serverUrl: string;
  role: DeviceRole | null;
  phase: SessionPhase;
  /** Exchange a pairing code for a device token and store it in the OS keychain. */
  pair: (url: string, code: string) => Promise<PairResponse>;
  /** Revoke this device on the server (best effort) and forget the token. */
  signOut: () => Promise<void>;
  /** Forget the token locally without revoking it, to pair again (possibly with another server). */
  forget: () => void;
  setSetupPending: (pending: boolean) => void;
}

export const SessionContext = createContext<Session | null>(null);

export function useSession(): Session {
  const session = use(SessionContext);
  if (!session) throw new Error('useSession outside SessionProvider');
  return session;
}

/** Unauthenticated client for /health and /pair against a server we are not paired with yet. */
export const probe = (url: string) => createClient({ baseUrl: url, getToken: () => null }).api;

const devicePlatform = () => (!platform.isTauri ? 'web' : platform.isMac ? 'macos' : /win/i.test(navigator.platform) ? 'windows' : 'linux');

function readMeta(): SessionMeta {
  try {
    const meta = JSON.parse(localStorage.getItem(META_KEY) ?? 'null') as Partial<SessionMeta> | null;
    if (meta?.url) return { url: meta.url, role: meta.role ?? null, setupPending: !!meta.setupPending, managed: !!meta.managed };
  } catch {
    // corrupt entry: fall through to an unpaired session
  }
  return { url: '', role: null, setupPending: false, managed: false };
}

export function SessionProvider({ children }: { children: ReactNode }) {
  const [meta, setMetaState] = useState(readMeta);
  const [paired, setPaired] = useState<boolean | null>(null);
  const token = useRef<string | null>(null);

  const setMeta = (next: SessionMeta) => {
    localStorage.setItem(META_KEY, JSON.stringify(next));
    setMetaState(next);
  };

  const forget = () => {
    token.current = null;
    void platform.secrets.delete(TOKEN_KEY);
    setPaired(false);
  };
  const forgetRef = useRef(forget);
  forgetRef.current = forget;

  const client = useMemo(() => {
    platform.setServerUrl(meta.url || null);
    // an unpaired client never makes a request; the placeholder origin only keeps URL building valid
    return createClient({ baseUrl: meta.url || LOCAL_URL, getToken: () => token.current, onUnauthorized: () => forgetRef.current() });
  }, [meta.url]);

  useEffect(() => {
    let live = true;
    platform.secrets.get(TOKEN_KEY).then(
      async (stored) => {
        // up before the first request, so the app never opens on "server cannot be reached"; if it cannot start, that is what the app then says
        if (stored && meta.managed) await platform.localServer.start().catch(() => {});
        if (!live) return;
        token.current = stored;
        setPaired(!!stored && !!meta.url);
      },
      () => live && setPaired(false),
    );
    return () => {
      live = false;
    };
    // the keychain is read once at startup
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!paired) return;
    client.realtime.connect();
    return () => client.realtime.disconnect();
  }, [client, paired]);

  const session = useMemo<Session>(
    () => ({
      client,
      serverUrl: meta.url,
      role: meta.role,
      phase: paired === null ? 'loading' : !paired ? 'unpaired' : meta.setupPending ? 'setup' : 'ready',
      async pair(url, code) {
        const res = await probe(url).pair({ code: code.trim(), deviceName: `CraftOps Desktop (${devicePlatform()})`, platform: devicePlatform() });
        await platform.secrets.set(TOKEN_KEY, res.token);
        token.current = res.token;
        // nothing is enabled by pairing: a live server walks through the checklist first
        const live = res.server.mode === 'live';
        setMeta({ url: url.replace(/\/+$/, ''), role: res.device.role, setupPending: live, managed: live && platform.isTauri && url === LOCAL_URL });
        setPaired(true);
        return res;
      },
      async signOut() {
        await client.api
          .devices()
          .then((devices) => devices.find((d) => d.current))
          .then((me) => me && client.api.revokeDevice(me.id))
          .catch(() => {});
        forgetRef.current();
      },
      forget: () => forgetRef.current(),
      setSetupPending: (setupPending) => setMeta({ ...meta, setupPending }),
    }),
    [client, meta, paired],
  );

  return <SessionContext value={session}>{children}</SessionContext>;
}
