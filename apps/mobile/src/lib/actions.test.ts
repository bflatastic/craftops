import { TASK_STATES, canTransition, isTerminal } from '@craftops/contracts';
import { describe, expect, it } from 'vitest';

import { controlBlock, legalActions } from './actions';

describe('legalActions', () => {
  it('offers nothing for a finished task', () => {
    for (const state of ['completed', 'cancelled', 'superseded', 'closed'] as const) expect(legalActions(state)).toEqual([]);
  });

  it('offers resume instead of pause for a paused task', () => {
    expect(legalActions('paused')).toEqual(['resume', 'reprioritize', 'cancel']);
    expect(legalActions('implementing')).toEqual(['pause', 'reprioritize', 'cancel']);
  });

  it('offers retry first for the states that can only go back to the queue', () => {
    expect(legalActions('failed')[0]).toBe('retry');
    expect(legalActions('blocked')[0]).toBe('retry');
    expect(legalActions('queued')).not.toContain('retry');
  });

  it('never offers an action the state machine forbids', () => {
    const target = { pause: 'paused', cancel: 'cancelled', retry: 'queued' } as const;
    for (const state of TASK_STATES) {
      const actions = legalActions(state);
      expect(actions.length === 0).toBe(isTerminal(state));
      for (const action of actions) {
        if (action === 'pause' || action === 'cancel' || action === 'retry') expect(canTransition(state, target[action]), `${action} from ${state}`).toBe(true);
      }
    }
  });
});

describe('controlBlock', () => {
  it('lets a live operator or admin act', () => {
    expect(controlBlock('operator', true)).toBeNull();
    expect(controlBlock('admin', true)).toBeNull();
  });

  it('explains that a viewer can only read, even when live', () => {
    expect(controlBlock('viewer', true)).toMatch(/viewer/);
    expect(controlBlock('viewer', false)).toMatch(/viewer/);
  });

  it('lets only an admin change what needs the admin role', () => {
    expect(controlBlock('admin', true, 'admin')).toBeNull();
    expect(controlBlock('operator', true, 'admin')).toMatch(/admin code/);
    expect(controlBlock('viewer', true, 'admin')).toMatch(/viewer/);
  });

  it('explains that actions wait for the server when offline', () => {
    expect(controlBlock('operator', false)).toMatch(/Offline/);
  });
});
