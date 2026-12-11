import { TASK_STATES, canTransition, isActive, isTerminal } from '@craftops/contracts';
import { describe, expect, it } from 'vitest';

import { controlBlock, legalActions } from './actions';

describe('legalActions', () => {
  it('offers only deleting for a finished task, and never for one an agent is working on', () => {
    for (const state of ['completed', 'cancelled', 'superseded', 'closed'] as const) expect(legalActions(state)).toEqual(['delete']);
    for (const state of TASK_STATES) expect(legalActions(state).includes('delete'), state).toBe(!isActive(state));
    // deleting is an admin's call
    for (const state of TASK_STATES) expect(legalActions(state, 'operator'), state).not.toContain('delete');
  });

  it('offers resume instead of pause for a paused task', () => {
    expect(legalActions('paused')).toEqual(['resume', 'reprioritize', 'cancel', 'delete']);
    expect(legalActions('implementing')).toEqual(['pause', 'reprioritize', 'cancel']);
  });

  it('offers Start first for a task that waits for the go-ahead, and only then', () => {
    expect(legalActions('discovered', 'operator', true)).toEqual(['start', 'run_now', 'pause', 'reprioritize', 'cancel']);
    for (const state of TASK_STATES) expect(legalActions(state), state).not.toContain('start');
    // a started task that waits for a free agent can be run now too
    expect(legalActions('queued', 'operator', false, false, false, true)).toEqual(['run_now', 'pause', 'reprioritize', 'cancel']);
    for (const state of TASK_STATES) expect(legalActions(state), state).not.toContain('run_now');
  });

  it('offers retry first for the states that can only go back to the queue', () => {
    expect(legalActions('failed')[0]).toBe('retry');
    expect(legalActions('blocked')[0]).toBe('retry');
    expect(legalActions('queued')).not.toContain('retry');
    // a pull request waiting for its author: only the user's own can be sent back to be fixed
    expect(legalActions('changes_requested')).not.toContain('retry');
    expect(legalActions('changes_requested', 'operator', false, true)[0]).toBe('retry');
    // someone else's pull request that waits for its author is taken over instead
    expect(legalActions('changes_requested', 'operator', false, false, false, false, true)[0]).toBe('take_over');
    expect(legalActions('changes_requested', 'operator', false, false)).not.toContain('take_over');
    // a merged pull request whose review left findings open can be followed up: the one thing a finished task still starts
    expect(legalActions('completed', 'operator', false, false, false, false, false, true)).toEqual(['follow_up']);
    expect(legalActions('completed', 'admin', false, false, false, false, false, true)).toEqual(['follow_up', 'delete']);
    expect(legalActions('completed', 'operator')).toEqual([]);
    // what waits for an approval is approved, not retried
    expect(legalActions('blocked', 'operator', false, true, true)).toEqual(['approve', 'pause', 'reprioritize', 'cancel']);
  });

  it('offers to skip CI only while a task waits for it', () => {
    expect(legalActions('waiting_ci', 'operator')).toEqual(['skip_ci', 'pause', 'reprioritize', 'cancel']);
    for (const state of TASK_STATES) expect(legalActions(state).includes('skip_ci'), state).toBe(state === 'waiting_ci');
  });

  it('never offers an action the state machine forbids', () => {
    const target = { pause: 'paused', cancel: 'cancelled', retry: 'queued' } as const;
    for (const state of TASK_STATES) {
      const actions = legalActions(state);
      expect(actions.length === 1).toBe(isTerminal(state));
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
