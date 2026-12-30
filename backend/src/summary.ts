// The short text about a tool call that the AI shell and quick capture show to the user (#125). Claude gets the raw result.
import type Anthropic from '@anthropic-ai/sdk';

import type { HubTool } from './hub.js';

const MAX_CHARS = 300;
/** Characters of one value, so a long memo does not hide the other values. */
const MAX_VALUE_CHARS = 60;

const cut = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

/** What a change did, from its input: `workout-memo: add workout (date 2026-11-21, title Push day, 3 sets)`. */
export function changeSummary(app: string, tool: string, input: unknown): string {
  const values = Object.entries(typeof input === 'object' && input !== null ? input : {}).flatMap(([key, value]: [string, unknown]) => {
    const name = key.replaceAll('_', ' ');
    // A key against double writes says nothing to a person.
    if (key === 'idempotency_key') return [];
    if (Array.isArray(value)) return [`${value.length} ${name}`];
    return (typeof value === 'string' && value) || typeof value === 'number' || typeof value === 'boolean' ? [`${name} ${cut(String(value), MAX_VALUE_CHARS)}`] : [];
  });
  return cut(`${app}: ${tool.replaceAll('_', ' ')}${values.length ? ` (${values.join(', ')})` : ''}`, MAX_CHARS);
}

/** How many records a read returned: a list, or an object that holds one list, such as `{ entries, total }`. */
function countOf(result: unknown): number {
  if (result === null) return 0;
  if (Array.isArray(result)) return result.length;
  const lists = typeof result === 'object' ? Object.values(result).filter(Array.isArray) : [];
  return lists.length === 1 ? lists[0]!.length : 1;
}

/** The `summary` of a `tool_result` event: the reason of a failure, what a change did, or how much a read returned. */
export function resultSummary(use: Pick<Anthropic.ToolUseBlock, 'input'>, result: Anthropic.ToolResultBlockParam, tool: HubTool | undefined): string {
  const text = typeof result.content === 'string' ? result.content : '';
  if (result.is_error || !tool) return cut(text, MAX_CHARS);
  if (!tool.annotations.readOnlyHint) return changeSummary(tool.app, tool.tool, use.input);
  const count = countOf(JSON.parse(text));
  return `${count} ${count === 1 ? 'result' : 'results'}`;
}
