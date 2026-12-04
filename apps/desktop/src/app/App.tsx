import { Router } from 'wouter';
import { Pairing } from '../screens/Pairing';
import { Setup } from '../screens/Setup';
import { Toaster, TooltipProvider } from '../ui';
import { useHashPath, useHashSearch } from './router';
import { SessionProvider, useSession } from './session';
import { Shell } from './Shell';

function Root() {
  const { phase } = useSession();
  // reading the keychain takes a moment; an empty themed window is calmer than a flash of the pairing screen
  if (phase === 'loading') return null;
  if (phase === 'unpaired') return <Pairing />;
  return <Router hook={useHashPath} searchHook={useHashSearch}>{phase === 'setup' ? <Setup /> : <Shell />}</Router>;
}

export function App() {
  return (
    <TooltipProvider delay={400}>
      <Toaster>
        <SessionProvider>
          <Root />
        </SessionProvider>
      </Toaster>
    </TooltipProvider>
  );
}
