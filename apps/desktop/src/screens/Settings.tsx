import { isOwnAccount, type AgentAccount, type Device, type DeviceRole, type PairingCode } from '@craftops/contracts';
import { accountName, accountsByProvider, accountStatus, planName, type AccountGroup } from '@craftops/design-tokens';
import { memo, useEffect, useMemo, useState, type ReactNode } from 'react';
import { encode } from 'uqr';
import { version as appVersion } from '../../package.json';
import { DEFAULT_NOTIFY, PREF, usePref, withNotifyDefaults, type NotifyPrefs } from '../app/prefs';
import { LOCAL_URL, useSession } from '../app/session';
import { errorMessage, useAccounts, useAction, useConnection, useGate, useQuery, useServer } from '../app/store';
import { setTheme, useTheme, type ThemeChoice } from '../app/theme';
import { formatDateTime } from '../lib/format';
import { platform } from '../platform';
import { SetupChecklist } from './Checklist';
import { ActionError, Badge, Button, ConfirmDialog, DataState, DefList, EmptyState, Mono, openLink, Page, RelativeTime, Row, Rows, Section, Select, Switch, TextField, toast } from '../ui';

const DESKTOP_ONLY = 'Available in the desktop app';

/** A setting line: what it is on the left, its control on the right. */
function Line({ title, detail, children }: { title: string; detail?: ReactNode; children: ReactNode }) {
  return (
    <Row className="justify-between">
      <span className="min-w-0 py-1">
        <span className="block">{title}</span>
        {detail && <span className="block text-sm text-muted">{detail}</span>}
      </span>
      <span className="flex shrink-0 items-center gap-2">{children}</span>
    </Row>
  );
}

/* ───────────── server ───────────── */

const CONNECTION_LABEL = { idle: 'Not connected', connecting: 'Connecting…', live: 'Live', offline: 'Offline', unauthorized: 'Not authorized' } as const;

function ServerSection() {
  const session = useSession();
  const server = useServer();
  const status = useConnection();
  const [confirmSignOut, setConfirmSignOut] = useState(false);
  const [confirmRepair, setConfirmRepair] = useState(false);
  return (
    <Section title="Server">
      <DefList
        items={[
          ['URL', <Mono key="url">{session.serverUrl}</Mono>],
          ['Connection', CONNECTION_LABEL[status]],
          ['Mode', server ? (server.mode === 'demo' ? 'Demo — simulated data, nothing is sent to GitHub' : 'Live') : null],
          ['Server version', server?.version],
          ['This device', session.role ? `Paired as ${session.role}` : null],
        ]}
      />
      {!platform.isTauri && <p className="pt-2 text-sm text-muted">Browser dev mode — token not in keychain. It is kept in this tab’s session storage only.</p>}
      <div className="flex flex-wrap gap-2 pt-3">
        <Button onClick={() => setConfirmRepair(true)}>Re-pair</Button>
        <Button variant="danger" onClick={() => setConfirmSignOut(true)}>
          Sign out this device
        </Button>
      </div>
      <ConfirmDialog
        open={confirmRepair}
        onOpenChange={setConfirmRepair}
        title="Pair this device again?"
        description="The token is removed from this computer and the app returns to pairing, where you can choose this or another server. The old token is not revoked on the server — use “Sign out this device” for that."
        confirmLabel="Re-pair"
        onConfirm={session.forget}
      />
      <ConfirmDialog
        open={confirmSignOut}
        onOpenChange={setConfirmSignOut}
        title="Sign out this device?"
        description="This device’s token is revoked on the server (when it can be reached) and removed from this computer. The app returns to pairing; you need a new pairing code to connect again. Automation on the server is not affected."
        confirmLabel="Sign out"
        danger
        onConfirm={session.signOut}
      />
    </Section>
  );
}

/* ───────────── devices ───────────── */

const ROLE_OPTIONS = [
  { value: 'viewer', label: 'Viewer — read only' },
  { value: 'operator', label: 'Operator — task and pause controls' },
  { value: 'admin', label: 'Admin — policy, repositories, devices, backups' },
] as const;

const DeviceRow = memo(function DeviceRow({ device, gate, onRevoke }: { device: Device; gate: string | null; onRevoke: (device: Device) => void }) {
  return (
    <Row>
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <span className="truncate">{device.name}</span>
        {device.current && <Badge tone="accent">This device</Badge>}
      </span>
      <span className="w-16 shrink-0 text-muted">{device.platform}</span>
      <span className="w-20 shrink-0">
        <Badge>{device.role}</Badge>
      </span>
      <span className="w-28 shrink-0 text-muted max-[1100px]:hidden">
        Seen <RelativeTime iso={device.lastSeenAt} />
      </span>
      <span className="w-44 shrink-0 truncate text-muted max-[1100px]:hidden" title={device.expiresAt ? `Expires ${formatDateTime(device.expiresAt)}` : undefined}>
        {device.expiresAt ? `Expires ${formatDateTime(device.expiresAt)}` : 'Does not expire'}
      </span>
      <Button variant="danger" disabledReason={gate} onClick={() => onRevoke(device)}>
        {/* the name is part of the accessible name, so the buttons differ; an aria-label would drop the disabled reason */}
        Revoke<span className="sr-only"> {device.name}</span>
      </Button>
    </Row>
  );
});

/** Always dark on white, also in the dark theme: phone cameras read it that way. */
const QrCode = memo(function QrCode({ value, label }: { value: string; label: string }) {
  const { size, path } = useMemo(() => {
    const { size, data } = encode(value, { border: 2 });
    return { size, path: data.map((row, y) => row.map((dark, x) => (dark ? `M${x} ${y}h1v1h-1z` : '')).join('')).join('') };
  }, [value]);
  return (
    <svg role="img" aria-label={label} viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" className="size-44 shrink-0 rounded-md">
      {/* literal colours: the theme defines no white, and this must not follow the theme */}
      <rect width={size} height={size} fill="#fff" />
      <path d={path} fill="#000" />
    </svg>
  );
});

const TAILSCALE_ADDRESS = /\.ts\.net(:\d+)?\/?$/i;

function DevicesSection() {
  const session = useSession();
  const { api } = session.client;
  const devices = useQuery((a) => a.devices(), []);
  const adminGate = useGate('admin');
  // a device may always revoke itself; only the connection can stand in the way
  const selfGate = useGate('viewer');
  const action = useAction();
  const [role, setRole] = useState<DeviceRole>('operator');
  const [code, setCode] = useState<PairingCode | null>(null);
  const [revoking, setRevoking] = useState<Device | null>(null);
  const [phoneAddress, setPhoneAddress] = usePref(PREF.phoneAddress, '');
  const address = phoneAddress.trim();

  const createCode = async () => {
    const local = session.serverUrl === LOCAL_URL;
    // The server on this computer is published through Tailscale by the app. Asked every time: another program may
    // have taken the address it had before. An address typed by hand (not a Tailscale one) is left alone.
    const published = local && (!address || TAILSCALE_ADDRESS.test(address)) ? platform.localServer.phoneAddress() : null;
    const created = await action.run('code', async () => ({ code: await api.createPairingCode(role), address: (await published) ?? (address || (local ? '' : session.serverUrl)) }));
    if (!created) return;
    setCode(created.code);
    if (created.address !== address) setPhoneAddress(created.address);
  };

  return (
    <Section title="Devices">
      <DataState query={devices} rows={3} isEmpty={(list) => list.length === 0} empty={<EmptyState title="No devices are paired with this server." />}>
        {(list) => (
          <Rows label="Paired devices">
            {list.map((d) => (
              <DeviceRow key={d.id} device={d} gate={d.current ? selfGate : adminGate} onRevoke={setRevoking} />
            ))}
          </Rows>
        )}
      </DataState>
      <div className="flex flex-wrap items-end gap-2 pt-3">
        <Select label="Role for the new device" value={role} onChange={setRole} options={ROLE_OPTIONS} className="w-80" />
        <Button pending={action.pending === 'code'} disabledReason={adminGate} onClick={createCode}>
          Create pairing code
        </Button>
        <ActionError error={action.error} />
      </div>
      {code && (
        <div className="flex flex-wrap items-start gap-4 pt-3">
          {address && <QrCode value={`craftops://pair?url=${encodeURIComponent(address)}&code=${encodeURIComponent(code.code)}`} label="QR code that pairs a phone with this server" />}
          <div className="flex min-w-64 flex-1 flex-col gap-3">
            <div aria-live="polite">
              <span className="select-all font-mono text-xl font-semibold">{code.code}</span>
              <p className="text-sm text-muted">
                Pairs one device as {code.role}. Expires {formatDateTime(code.expiresAt)}. {address ? 'Scan the QR code with the phone’s camera, or enter the code' : 'Enter it'} on the new device’s pairing screen.
              </p>
            </div>
            <TextField
              label="Address the phone reaches this server at"
              description="Goes into the QR code. With Tailscale on this computer, CraftOps publishes this server to your own devices and fills this in."
              placeholder="https://computer.example.ts.net"
              value={phoneAddress}
              onChange={setPhoneAddress}
              mono
              spellCheck={false}
              className="max-w-md"
            />
          </div>
        </div>
      )}
      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => !open && setRevoking(null)}
        title={revoking?.current ? 'Revoke this device?' : `Revoke ${revoking?.name ?? 'device'}?`}
        description={
          revoking?.current
            ? 'This is the device you are using. Its token is revoked and this app signs out and returns to pairing.'
            : 'The device’s token stops working immediately. It needs a new pairing code to connect again.'
        }
        confirmLabel="Revoke device"
        danger
        onConfirm={async () => {
          if (!revoking) return;
          if (revoking.current) return session.signOut();
          await api.revokeDevice(revoking.id);
          devices.reload();
        }}
      />
    </Section>
  );
}

/* ───────────── subscription accounts ───────────── */

const copy = (text: string, done: string) => void navigator.clipboard.writeText(text).then(() => toast.success(done));

/** A section per provider that has accounts; none on a server that runs on API keys. */
function AccountsSection() {
  const accounts = useAccounts();
  const groups = useMemo(() => accountsByProvider(accounts), [accounts]);
  return groups.map((group) => <ProviderAccounts key={group.provider} group={group} />);
}

/** One provider's subscriptions: who is signed in, the sign-in in progress, and a way to add another. */
function ProviderAccounts({ group: { provider, label, product, email: asksEmail, accounts } }: { group: AccountGroup }) {
  const { api } = useSession().client;
  const gate = useGate('admin');
  const action = useAction();
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [removing, setRemoving] = useState<AgentAccount | null>(null);
  const signingIn = accounts.find((account) => account.state === 'signing_in');
  // Enter in a field submits its form whatever the button says
  const codeGate = gate ?? (code.trim().length < 4 ? 'Paste the code first' : null);
  // only a provider whose sign-in page takes the email ahead asks for it
  const addGate = gate ?? (!asksEmail || email.includes('@') ? null : 'Enter the account’s email first');

  return (
    <Section title={`${label} accounts`}>
      <p className="pb-2 text-sm text-muted">Work runs on the first account that is signed in and has not run out. When it runs out, the next one takes over by itself, and work returns once the limit resets.</p>
      <Rows label={`${label} accounts`}>
        {accounts.map((account) => {
          const status = accountStatus(account);
          return (
            <Line key={account.id} title={accountName(account)} detail={account.detail ?? (isOwnAccount(account) ? `The login of ${product} on the server’s computer` : account.plan && planName(account.plan))}>
              <Badge tone={status.tone}>{status.label}</Badge>
              {account.state !== 'ready' && (
                <Button pending={action.pending === account.id} disabledReason={gate} onClick={() => action.run(account.id, () => api.signInAccount({ id: account.id, ...(account.email && { email: account.email }) }))}>
                  {account.state === 'signing_in' ? 'Start over' : 'Sign in'}
                </Button>
              )}
              {!isOwnAccount(account) && (
                <Button variant="ghost" disabledReason={gate} onClick={() => setRemoving(account)}>
                  Remove
                </Button>
              )}
            </Line>
          );
        })}
      </Rows>
      {signingIn?.signInCode && (
        <div aria-live="polite" className="flex flex-col gap-3 pt-3">
          <p>
            Open the sign-in page on any device, sign in to the account to add, and enter this code there. It is good for 15 minutes; this list updates by itself when it is done.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Mono>{signingIn.signInCode}</Mono>
            <Button variant="ghost" onClick={() => copy(signingIn.signInCode!, 'Code copied')}>
              Copy code
            </Button>
            {signingIn.signInUrl && <Button onClick={() => openLink(signingIn.signInUrl!)}>Open sign-in page</Button>}
            {signingIn.signInUrl && (
              <Button variant="ghost" onClick={() => copy(signingIn.signInUrl!, 'Link copied')}>
                Copy link
              </Button>
            )}
          </div>
        </div>
      )}
      {signingIn && !signingIn.signInCode && (
        <div aria-live="polite" className="flex flex-col gap-3 pt-3">
          <p>
            A browser window opened on the server’s computer. Sign in there as <span className="font-medium">{accountName(signingIn)}</span>; this list updates by itself when it is done.
          </p>
          {signingIn.signInUrl && <p className="text-sm text-muted">Signing in on another device instead? Open the sign-in page there, then paste the code it shows.</p>}
          {signingIn.signInUrl && (
            <form
              className="flex flex-wrap items-end gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (!codeGate) void action.run('code', () => api.submitAccountCode(signingIn.id, code)).then(() => setCode(''));
              }}
            >
              <TextField label="Code from the sign-in page" value={code} onChange={setCode} mono spellCheck={false} autoComplete="off" className="w-96" />
              <Button type="submit" pending={action.pending === 'code'} disabledReason={codeGate}>
                Finish sign-in
              </Button>
              <Button variant="ghost" onClick={() => openLink(signingIn.signInUrl!)}>
                Open sign-in page
              </Button>
              <Button variant="ghost" onClick={() => copy(signingIn.signInUrl!, 'Link copied')}>
                Copy link
              </Button>
            </form>
          )}
        </div>
      )}
      <form
        className="flex flex-wrap items-end gap-2 pt-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (!addGate) void action.run('add', () => api.signInAccount({ provider, ...(asksEmail && { email: email.trim() }) })).then((started) => started && setEmail(''));
        }}
      >
        {asksEmail && <TextField label={`Add another ${label} subscription`} type="email" placeholder="name@example.com" value={email} onChange={setEmail} spellCheck={false} autoComplete="off" className="w-80" />}
        <Button type="submit" pending={action.pending === 'add'} disabledReason={addGate}>
          {asksEmail ? 'Add account' : `Add another ${label} subscription`}
        </Button>
        <ActionError error={action.error} />
      </form>
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => !open && setRemoving(null)}
        title={`Remove ${removing ? accountName(removing) : 'account'}?`}
        description="It is signed out on the server and no more work runs on it. Runs that are on it now start again on another account."
        confirmLabel="Remove account"
        danger
        onConfirm={async () => {
          if (removing) await api.removeAccount(removing.id);
        }}
      />
    </Section>
  );
}

/* ───────────── appearance + notifications ───────────── */

const THEMES: ReadonlyArray<{ value: ThemeChoice; label: string }> = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'system', label: 'System' },
];

function AppearanceSection() {
  const theme = useTheme();
  return (
    <Section title="Appearance">
      <Rows>
        <Line title="Theme" detail="System follows the operating system’s light or dark setting.">
          <span role="group" aria-label="Theme" className="flex gap-1">
            {THEMES.map((t) => (
              <Button key={t.value} variant={theme === t.value ? 'secondary' : 'ghost'} aria-pressed={theme === t.value} onClick={() => setTheme(t.value)}>
                {t.label}
              </Button>
            ))}
          </span>
        </Line>
      </Rows>
    </Section>
  );
}

const NOTIFY_ITEMS: ReadonlyArray<{ key: keyof NotifyPrefs; title: string; detail: string }> = [
  { key: 'ready_for_merge', title: 'Ready for merge review', detail: 'A pull request is validated and reviewed and waits for you on GitHub.' },
  { key: 'completed', title: 'Merged', detail: 'A pull request was merged, by CraftOps or by someone on GitHub.' },
  { key: 'blocked', title: 'Blocked', detail: 'A task needs a decision from you.' },
  { key: 'failed', title: 'Failed', detail: 'A task ran out of retries.' },
];

function NotificationsSection() {
  const [stored, setPrefs] = usePref<NotifyPrefs>(PREF.notify, DEFAULT_NOTIFY);
  const prefs = withNotifyDefaults(stored);
  const action = useAction();
  return (
    <Section title="Notifications">
      <Rows>
        {NOTIFY_ITEMS.map((item) => (
          <Line key={item.key} title={item.title} detail={item.detail}>
            <Switch hideLabel label={`Notify when a task is ${item.title.toLowerCase()}`} checked={prefs[item.key]} onChange={(on) => setPrefs({ ...prefs, [item.key]: on })} />
          </Line>
        ))}
        <Line title="Test" detail={platform.isTauri ? 'The first notification asks the operating system for permission.' : 'Browser dev mode: notifications are logged to the console only.'}>
          <ActionError error={action.error} />
          <Button
            pending={action.pending === 'test'}
            onClick={() => action.run('test', () => platform.notify('CraftOps', 'This is a test notification.'), platform.isTauri ? 'Test notification sent' : 'Logged to the console (browser dev mode)')}
          >
            Send test notification
          </Button>
        </Line>
      </Rows>
    </Section>
  );
}

/* ───────────── startup, updates, backups ───────────── */

function StartupSection() {
  const [enabled, setEnabled] = useState<boolean | null>(platform.isTauri ? null : false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!platform.isTauri) return;
    let live = true;
    platform.autostart.isEnabled().then(
      (on) => live && setEnabled(on),
      (err) => live && setError(errorMessage(err)),
    );
    return () => {
      live = false;
    };
  }, []);

  const toggle = async (on: boolean) => {
    setPending(true);
    setError(null);
    try {
      await (on ? platform.autostart.enable() : platform.autostart.disable());
      // show what the operating system now reports, not what was asked for
      setEnabled(await platform.autostart.isEnabled());
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <Section title="Startup">
      <Rows>
        <Line title="Open CraftOps when you sign in" detail={!platform.isTauri ? DESKTOP_ONLY : pending ? 'Applying…' : enabled === null && !error ? 'Checking…' : 'The app starts in the background with the tray icon.'}>
          <ActionError error={error} />
          <Switch hideLabel label="Open CraftOps when you sign in" checked={enabled === true} onChange={toggle} disabled={!platform.isTauri || pending || enabled === null} />
        </Line>
      </Rows>
    </Section>
  );
}

function UpdatesSection() {
  const action = useAction();
  /** undefined: not checked yet · null: no updater here (browser) */
  const [result, setResult] = useState<{ available: boolean; version: string } | null | undefined>(undefined);
  const check = async () => {
    const found = await action.run('check', () => platform.updater.check());
    // a failed check keeps the previous answer; the error is shown next to the button
    if (found !== undefined) setResult(found);
  };
  const status =
    action.pending === 'check'
      ? 'Checking…'
      : action.pending === 'install'
        ? 'Downloading and installing — the app restarts when it is done.'
        : result === undefined
          ? 'Not checked yet.'
          : result === null
            ? 'Updates are only available in the desktop app.'
            : result.available
              ? `Version ${result.version} is available.`
              : 'CraftOps is up to date.';
  return (
    <Section title="Updates">
      <Rows>
        <Line title={`Installed version ${appVersion}`} detail={<span aria-live="polite">{status}</span>}>
          <ActionError error={action.error} />
          {result?.available && (
            <Button variant="primary" pending={action.pending === 'install'} disabled={action.pending !== null} onClick={() => action.run('install', () => platform.updater.install())}>
              Install and restart
            </Button>
          )}
          <Button pending={action.pending === 'check'} disabled={action.pending !== null} onClick={check}>
            Check now
          </Button>
        </Line>
      </Rows>
    </Section>
  );
}

const formatBytes = (bytes: number) => (bytes >= 1_048_576 ? `${(bytes / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

function BackupsSection() {
  const { api } = useSession().client;
  const gate = useGate('admin');
  const action = useAction();
  const [backup, setBackup] = useState<{ path: string; bytes: number } | null>(null);
  const create = async () => {
    const created = await action.run('backup', () => api.backup(), 'Backup created');
    if (created) setBackup(created);
  };
  return (
    <Section title="Backups">
      <Rows>
        <Line
          title="Back up the server database"
          detail={
            backup ? (
              <span aria-live="polite">
                Written on the server to <Mono className="select-all">{backup.path}</Mono> ({formatBytes(backup.bytes)}).
              </span>
            ) : (
              'The backup file is written on the server; its path is shown here.'
            )
          }
        >
          <ActionError error={action.error} />
          <Button pending={action.pending === 'backup'} disabledReason={gate} onClick={create}>
            Create backup
          </Button>
        </Line>
      </Rows>
    </Section>
  );
}

function AboutSection() {
  const server = useServer();
  return (
    <Section title="About">
      <DefList
        items={[
          ['Desktop app', appVersion],
          ['Server', server?.version],
          ['Shell', platform.isTauri ? 'Desktop app' : 'Browser (development)'],
        ]}
      />
      <p className="pt-2 text-muted">CraftOps schedules coding agents, validates their work and requests independent reviews. In Rules, you can enable automatic merges separately for CraftOps and community pull requests. Every CraftOps merge preserves the original commits.</p>
    </Section>
  );
}

export const Settings = memo(function Settings() {
  return (
    <Page>
      <ServerSection />
      <SetupChecklist />
      <AccountsSection />
      <DevicesSection />
      <AppearanceSection />
      <NotificationsSection />
      <StartupSection />
      <UpdatesSection />
      <BackupsSection />
      <AboutSection />
    </Page>
  );
});
