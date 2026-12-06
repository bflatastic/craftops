import { OWN_ACCOUNT, type AccountSignIn, type AgentAccount } from '@craftops/contracts';
import { accountName, space } from '@craftops/design-tokens';
import { useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';

import { AccountUsage } from '@/components/AccountUsage';
import { StatusStrip } from '@/components/StatusStrip';
import { ActionSheet, Button, Input, Note, SectionHeader, useRefresh, type Choice } from '@/components/ui';
import { controlBlock } from '@/lib/actions';
import { confirm, confirmed, openExternal } from '@/lib/perform';
import { selectAccounts, selectLive } from '@/lib/selectors';
import { getActive, resync, useRealtime } from '@/lib/session';

const ADD = 'add';
const CODE = 'code';

export default function AccountsScreen() {
  const accounts = useRealtime(selectAccounts);
  const block = controlBlock(getActive().session.device.role, useRealtime(selectLive), 'admin');
  const { refreshControl } = useRefresh(resync);
  /** what is in flight: an account's id, ADD or CODE */
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [editing, setEditing] = useState<AgentAccount | null>(null);
  const signingIn = accounts.find((account) => account.state === 'signing_in');
  const { api } = getActive().client;

  const run = async (id: string, call: () => Promise<unknown>, done?: string) => {
    setPending(id);
    setError(null);
    const failure = await confirmed(call, done);
    setError(failure);
    setPending(null);
    return failure === null;
  };
  const signIn = (id: string, input: AccountSignIn) => run(id, () => api.signInAccount(input), 'Sign-in started.');
  const remove = async (account: AgentAccount) => {
    const name = accountName(account);
    if (await confirm(`Remove ${name}?`, 'It is signed out on the server and no more work runs on it. Runs that are on it now start again on another account.', 'Remove account', 'Keep it', true)) await run(account.id, () => api.removeAccount(account.id), `Removed ${name}.`);
  };

  const choices: Choice[] = editing
    ? [
        { id: 'sign-in', label: editing.state === 'ready' ? 'Sign in again' : editing.state === 'signing_in' ? 'Start the sign-in over' : 'Sign in', onPress: () => void signIn(editing.id, { id: editing.id, ...(editing.email && { email: editing.email }) }) },
        ...(editing.id === OWN_ACCOUNT ? [] : [{ id: 'remove', label: 'Remove account', destructive: true, onPress: () => void remove(editing) }]),
      ]
    : [];

  return (
    <>
      {editing ? <ActionSheet title={accountName(editing)} message={block ?? editing.detail} choices={block ? [] : choices} onClose={() => setEditing(null)} /> : null}
      <ScrollView contentInsetAdjustmentBehavior="automatic" keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled" stickyHeaderIndices={[0]} contentContainerStyle={styles.content} refreshControl={refreshControl}>
        <StatusStrip />
        <View style={styles.block}>
          {error ? (
            <Note tone="danger" icon="warning">
              {error}
            </Note>
          ) : null}
          <Note quiet tone={block ? 'warning' : 'neutral'} icon={block ? 'lock' : 'info'}>
            {block ?? 'Work runs on the first account that is signed in and has not run out. When it runs out, the next one takes over by itself, and work returns once the limit resets.'}
          </Note>
        </View>
        {accounts.map((account) => (
          <AccountUsage key={account.id} account={account} onPress={setEditing} hint="Opens the actions for this account." />
        ))}
        {signingIn ? (
          <>
            <SectionHeader title="Finish the sign-in" />
            <View style={styles.block}>
              <Note quiet>{`A browser window opened on the server’s computer for ${accountName(signingIn)}. To sign in on this phone instead, open the sign-in page here and paste the code it shows.`}</Note>
              {signingIn.signInUrl ? (
                <>
                  <Button label="Open sign-in page" hint="Opens Claude’s sign-in page in the browser." onPress={() => openExternal(signingIn.signInUrl)} />
                  <Input label="Code from the sign-in page" value={code} onChangeText={setCode} mono autoCapitalize="none" autoCorrect={false} editable={!block} />
                  <Button variant="primary" label="Finish sign-in" pending={pending === CODE} disabled={!!block || code.trim().length < 4} onPress={() => void run(CODE, () => api.submitAccountCode(signingIn.id, code)).then((ok) => ok && setCode(''))} />
                </>
              ) : null}
            </View>
          </>
        ) : null}
        <SectionHeader title="Add an account" />
        <View style={styles.block}>
          <Input label="Email of another Claude subscription" helper="Its sign-in page opens next: sign in with that account." value={email} onChangeText={setEmail} placeholder="name@example.com" keyboardType="email-address" autoCapitalize="none" autoCorrect={false} editable={!block} />
          <Button label="Add account" pending={pending === ADD} disabled={!!block || !email.includes('@')} onPress={() => void signIn(ADD, { email: email.trim() }).then((ok) => ok && setEmail(''))} />
        </View>
      </ScrollView>
    </>
  );
}

const styles = StyleSheet.create({
  content: { paddingBottom: space[10] },
  block: { gap: space[5], paddingHorizontal: space[6], paddingVertical: space[5] },
});
