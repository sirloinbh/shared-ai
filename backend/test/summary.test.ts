import assert from 'node:assert/strict';
import test from 'node:test';

import type { HubTool } from '../src/hub.js';
import { changeSummary, resultSummary } from '../src/summary.js';

const tool = (name: string, readOnlyHint: boolean): HubTool => ({ name: `workout_memo__${name}`, app: 'workout-memo', tool: name, description: '', inputSchema: {}, scope: `workout-memo:${readOnlyHint ? 'read' : 'write'}`, annotations: { readOnlyHint, destructiveHint: !readOnlyHint } });
const result = (content: unknown, is_error?: true) => ({ type: 'tool_result' as const, tool_use_id: 't1', content: is_error ? String(content) : JSON.stringify(content), ...(is_error ? { is_error } : {}) });

test('a change is summed up from its input, without the key against double writes (#125)', () => {
  const input = { date: '2026-11-21', title: 'Push day', sets: [{}, {}], total_minutes: 40, done: false, memo: '', place: null, nested: { a: 1 }, idempotency_key: 'abc' };
  const expected = 'workout-memo: add workout (date 2026-11-21, title Push day, 2 sets, total minutes 40, done false)';
  assert.equal(changeSummary('workout-memo', 'add_workout', input), expected);
  assert.equal(resultSummary({ input }, result({ id: 'x', version: 1 }), tool('add_workout', false)), expected);
  assert.equal(changeSummary('workout-memo', 'add_workout', undefined), 'workout-memo: add workout');
  assert.equal(changeSummary('a', 'b_c', { memo: 'm'.repeat(100), date: 'x' }), `a: b c (memo ${'m'.repeat(60)}…, date x)`);
  assert.equal(changeSummary('a', 'b_c', Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, 'v'.repeat(50)]))).length, 301);
});

test('a read is summed up by its count, and a failure by its reason (#125)', () => {
  const read = (content: unknown) => resultSummary({ input: {} }, result(content), tool('list_workouts', true));
  assert.deepEqual([[], [1], [1, 2], { entries: [1, 2, 3], total: 9 }, { a: [1], b: [2] }, { id: 1 }, null].map(read), ['0 results', '1 result', '2 results', '3 results', '1 result', '1 result', '0 results']);
  assert.equal(resultSummary({ input: {} }, result('The user did not allow this change.', true), tool('add_workout', false)), 'The user did not allow this change.');
  assert.equal(resultSummary({ input: {} }, result('Unknown tool x', true), undefined), 'Unknown tool x');
});
