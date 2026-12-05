import { lazy, Suspense } from 'react';
import { Router } from 'wouter';
import { Toaster, TooltipProvider } from '../ui';
import { useHashPath, useHashSearch } from './router';
import { SessionProvider, useSession } from './session';
import { Shell } from './Shell';
import { TitleBar } from './TitleBar';

// shown once per pairing: kept out of the first chunk, which a paired device loads on every start
const Pairing = lazy(() => import('../screens/Pairing').then((m) => ({ default: m.Pairing })));
const Setup = lazy(() => import('../screens/Setup').then((m) => ({ default: m.Setup })));

function Root() {
  const { phase } = useSession();
  // reading the keychain takes a moment; an empty themed window is calmer than a flash of the pairing screen
  if (phase === 'loading') return null;
  if (phase === 'ready') {
    return (
      <Router hook={useHashPath} searchHook={useHashSearch}>
        <Shell />
      </Router>
    );
  }
  return (
    <Suspense fallback={null}>
      {phase === 'unpaired' ? (
        <Pairing />
      ) : (
        <Router hook={useHashPath} searchHook={useHashSearch}>
          <Setup />
        </Router>
      )}
    </Suspense>
  );
}

export function App() {
  return (
    <TooltipProvider delay={400}>
      <Toaster>
        <div className="flex h-full flex-col">
          <TitleBar />
          {/* its own stacking context: nothing inside competes with the title bar or the floating layers */}
          <div className="isolate min-h-0 flex-1">
            <SessionProvider>
              <Root />
            </SessionProvider>
          </div>
        </div>
      </Toaster>
    </TooltipProvider>
  );
}
