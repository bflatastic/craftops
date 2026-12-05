import { describe, expect, it } from 'vitest';

import { decodeCache, encodeCache } from './cache';
import { snapshot } from './test-data';

const SERVER = 'http://192.168.1.20:7420';

describe('offline snapshot cache', () => {
  it('round-trips a snapshot and the time it was synced', () => {
    const data = snapshot();
    expect(decodeCache(encodeCache(SERVER, data, 1_764_000_000_000), SERVER)).toEqual({ snapshot: data, syncedAt: 1_764_000_000_000 });
  });

  it('never returns a cache written for another server', () => {
    expect(decodeCache(encodeCache(SERVER, snapshot(), 1), 'http://10.0.0.5:7420')).toBeNull();
  });

  it('rejects missing, corrupt, outdated and schema-invalid data instead of showing it', () => {
    expect(decodeCache(null, SERVER)).toBeNull();
    expect(decodeCache('{not json', SERVER)).toBeNull();
    expect(decodeCache(JSON.stringify({ v: 0, serverUrl: SERVER, syncedAt: 1, snapshot: snapshot() }), SERVER)).toBeNull();
    expect(decodeCache(JSON.stringify({ v: 1, serverUrl: SERVER, syncedAt: 'yesterday', snapshot: snapshot() }), SERVER)).toBeNull();
    expect(decodeCache(JSON.stringify({ v: 1, serverUrl: SERVER, syncedAt: 1, snapshot: { ...snapshot(), tasks: [{ id: 't1' }] } }), SERVER)).toBeNull();
  });
});
