import { DEMO_PAIRING_CODE } from '@craftops/contracts';
import { ArrowLeft, ChevronRight, CircleCheck, FlaskConical, Globe, Server } from 'lucide-react';
import { memo, useState, type ReactNode } from 'react';
import { LOCAL_URL, probe, useSession } from '../app/session';
import { errorMessage } from '../app/store';
import { platform } from '../platform';
import { Button, Mono, TextField } from '../ui';
import { CraftOpsIcon } from '../ui/CraftOpsIcon';

type Mode = 'demo' | 'local' | 'remote';
type Health = Awaited<ReturnType<ReturnType<typeof probe>['health']>>;

/** Returns the reason a server URL cannot be used, or null. Exported for tests. */
export function validateServerUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    return 'Enter a full URL, for example https://craftops.example.com';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'The URL must start with http:// or https://';
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  // the device token must never cross a network unencrypted
  if (url.protocol === 'http:' && !loopback) return 'A server on another machine must use https://';
  return null;
}

const CHOICES: ReadonlyArray<{ mode: Mode; icon: ReactNode; title: string; detail: string }> = [
  { mode: 'demo', icon: <FlaskConical size={16} aria-hidden />, title: 'Try the demo', detail: 'Simulated agents on fictional data. Nothing is sent to GitHub.' },
  { mode: 'local', icon: <Server size={16} aria-hidden />, title: 'Local server', detail: 'A CraftOps server running on this computer.' },
  { mode: 'remote', icon: <Globe size={16} aria-hidden />, title: 'Remote server', detail: 'A CraftOps server on another machine, over https.' },
];

function DemoStep() {
  const { pair } = useSession();
  const [state, setState] = useState<{ pending: boolean; error: string | null; down: boolean }>({ pending: false, error: null, down: false });
  const connect = async () => {
    setState({ pending: true, error: null, down: false });
    try {
      const health = await probe(LOCAL_URL).health();
      if (health.mode !== 'demo') return setState({ pending: false, down: false, error: `The server at ${LOCAL_URL} runs in live mode, not demo mode. Go back and choose “Local server” to pair with it.` });
      await pair(LOCAL_URL, DEMO_PAIRING_CODE);
    } catch (err) {
      const network = (err as { network?: boolean }).network === true;
      setState({ pending: false, down: network, error: network ? null : errorMessage(err) });
    }
  };
  return (
    <div className="flex flex-col gap-3">
      <p className="text-muted">
        Connects to <Mono>{LOCAL_URL}</Mono> with the built-in demo code. The demo server uses seeded fictional data and simulated agents.
      </p>
      {state.down && (
        <div role="alert" className="flex flex-col gap-2">
          <p className="text-danger">The demo server is not running at {LOCAL_URL}.</p>
          <p className="text-muted">Start it from the repository root, then retry:</p>
          <pre className="rounded-md bg-raised px-3 py-2 font-mono text-sm">pnpm demo</pre>
        </div>
      )}
      {state.error && (
        <p role="alert" className="text-danger">
          {state.error}
        </p>
      )}
      <div>
        <Button variant="primary" size="md" pending={state.pending} onClick={connect}>
          {state.down || state.error ? 'Retry' : 'Connect to the demo'}
        </Button>
      </div>
    </div>
  );
}

function ServerStep({ remote }: { remote: boolean }) {
  const { pair } = useSession();
  const [url, setUrl] = useState(remote ? '' : LOCAL_URL);
  const [code, setCode] = useState('');
  const [health, setHealth] = useState<Health | null>(null);
  const [pending, setPending] = useState<'test' | 'pair' | null>(null);
  const [urlError, setUrlError] = useState<string | null>(null);
  const [pairError, setPairError] = useState<string | null>(null);

  const test = async () => {
    const invalid = validateServerUrl(url);
    setUrlError(invalid);
    setHealth(null);
    if (invalid) return;
    setPending('test');
    try {
      setHealth(await probe(url.trim()).health());
    } catch (err) {
      setUrlError((err as { network?: boolean }).network ? `No CraftOps server answered at ${url.trim()}. Check the address and that the server is running.` : errorMessage(err));
    } finally {
      setPending(null);
    }
  };

  const submit = async () => {
    // checked here, not by disabling the button: a disabled button would not say what is missing
    if (code.trim().length < 4) return setPairError('Enter the pairing code the server printed.');
    setPairError(null);
    setPending('pair');
    try {
      await pair(url.trim(), code);
    } catch (err) {
      setPairError(errorMessage(err));
      setPending(null);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          void test();
        }}
      >
        <TextField
          label="Server URL"
          type="url"
          value={url}
          onChange={(v) => {
            setUrl(v);
            // a changed address invalidates the earlier test
            setHealth(null);
          }}
          error={urlError}
          description={remote ? 'For example https://craftops.example.com' : `The default local address is ${LOCAL_URL}`}
          mono
          autoFocus
        />
        <div className="flex items-center gap-3">
          <Button type="submit" variant={health ? 'secondary' : 'primary'} size="md" pending={pending === 'test'} disabled={!url.trim()}>
            Test connection
          </Button>
          <span aria-live="polite" className="flex min-w-0 items-center gap-1.5">
            {health && (
              <>
                <CircleCheck size={14} aria-hidden className="shrink-0 text-success" />
                <span className="truncate">
                  CraftOps {health.version} · {health.mode} mode
                </span>
              </>
            )}
          </span>
        </div>
      </form>
      {health && (
        <form
          className="flex flex-col gap-3 border-t border-line pt-4"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <TextField
            label="Pairing code"
            value={code}
            onChange={setCode}
            error={pairError}
            description={
              <>
{remote || !platform.isTauri ? 'Run' : 'No server on this computer offered to pair by itself. Run'} <Mono>craftops pair-code</Mono> on the server and enter the code it prints. Codes are short-lived and work once.
              </>
            }
            mono
            autoComplete="off"
            autoFocus
          />
          <div>
            <Button type="submit" variant="primary" size="md" pending={pending === 'pair'}>
              Pair this device
            </Button>
          </div>
        </form>
      )}
    </div>
  );
}

export const Pairing = memo(function Pairing() {
  const { pair } = useSession();
  const [mode, setMode] = useState<Mode | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const choice = CHOICES.find((c) => c.mode === mode);
  const choose = async (next: Mode) => {
    if (next === 'local' && platform.isTauri) {
      // the desktop app runs the server itself and pairs with the key it leaves: the form is only for when that does not work
      setStarting(true);
      const failed = await platform.localServer.start().then(() => null, String);
      const key = await platform.localServer.pairingKey();
      if (key && (await pair(LOCAL_URL, key).then(() => true, () => false))) return;
      setStarting(false);
      setStartError(failed);
    }
    setMode(next);
  };
  return (
    <main className="flex h-full justify-center overflow-y-auto px-6 py-[10vh]">
      <div className="flex w-full max-w-md flex-col gap-6">
        <header className="flex flex-col gap-1">
          <h1 className="flex items-center gap-2.5 text-xl font-semibold"><CraftOpsIcon size={28} />Connect to CraftOps</h1>
          <p className="text-muted">This app is a client of a CraftOps server. Pairing gives this device its own token{platform.isTauri ? ', stored in the system keychain' : ''}. Nothing is enabled by pairing.</p>
        </header>
        {!choice ? (
          <ul aria-label="How do you want to connect?" className="divide-y divide-line border-y border-line">
            {CHOICES.map((c) => (
              <li key={c.mode}>
                <button type="button" disabled={starting} aria-busy={starting && c.mode === 'local'} onClick={() => void choose(c.mode)} className="focus-inset flex w-full items-center gap-3 px-1 py-3 text-left hover:bg-raised">
                  <span className="shrink-0 text-muted">{c.icon}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block font-medium">{c.title}</span>
                    <span className="block text-muted" aria-live="polite">
                      {starting && c.mode === 'local' ? 'Starting the server on this computer…' : c.detail}
                    </span>
                  </span>
                  <ChevronRight size={16} aria-hidden className="shrink-0 text-faint" />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <section aria-label={choice.title} className="flex flex-col gap-4">
            <div className="flex items-center gap-2">
              <Button variant="ghost" icon={<ArrowLeft size={14} aria-hidden />} onClick={() => setMode(null)}>
                Back
              </Button>
              <h2 className="font-semibold">{choice.title}</h2>
            </div>
            {choice.mode === 'local' && startError && (
              <div role="alert" className="flex flex-col gap-1">
                <p className="text-danger">The server could not be started on this computer.</p>
                <pre className="rounded-md bg-raised px-3 py-2 font-mono text-sm whitespace-pre-wrap">{startError}</pre>
              </div>
            )}
            {/* keyed so switching between local and remote starts from a clean form */}
            {choice.mode === 'demo' ? <DemoStep /> : <ServerStep key={choice.mode} remote={choice.mode === 'remote'} />}
          </section>
        )}
        {!platform.isTauri && <p className="text-sm text-muted">Browser dev mode — token not in keychain. It is kept in this tab’s session storage only.</p>}
      </div>
    </main>
  );
});
