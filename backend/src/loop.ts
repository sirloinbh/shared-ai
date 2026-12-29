// A Claude conversation turn that can call the hub's tools (the core of the AI shell, #612). Every Claude request in
// the loop goes through ClaudeCaller, so the monthly budget is checked before each one and each one leaves a usage
// row. A tool that is not read-only runs only when `approve` says yes (the shell asks the owner).
import type Anthropic from '@anthropic-ai/sdk';

import { openToAll } from './apps.js';
import type { ClaudeCaller, RequestContext } from './claude.js';
import type { CallContext, HubTool, ToolHub } from './hub.js';
import { ToolCallError } from './hub.js';

const CLAUDE_TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * The hub's tools in the Messages API shape. The tools of `firstApp` (the app the conversation began in) come first and the
 * rest keep their order, so a request that names no app meets the current app's tools before any other app's (#916).
 */
export function claudeTools(tools: readonly HubTool[], firstApp?: string): Anthropic.Tool[] {
  const ordered = firstApp ? [...tools.filter((t) => t.app === firstApp), ...tools.filter((t) => t.app !== firstApp)] : tools;
  return ordered
    .filter((t) => CLAUDE_TOOL_NAME.test(t.name))
    .map((t) => {
      // `$schema` is metadata for validators; the tool definition needs only the schema itself.
      const { $schema: _ignored, ...schema } = t.inputSchema;
      return { name: t.name, description: `[${t.app}] ${t.description}`, input_schema: { type: 'object', ...schema } as Anthropic.Tool.InputSchema };
    });
}

/** The part of the hub a turn uses, so a caller can be given a filtered view (service callers see read tools only). */
export type ToolSource = Pick<ToolHub, 'list' | 'get' | 'call'>;

/** The hub as a user who is not the owner sees it: no tool of an owner-only app is offered or found (#107). */
export function openAppsView(hub: ToolSource): ToolSource {
  const get = (name: string) => {
    const tool = hub.get(name);
    return tool && openToAll(tool.app) ? tool : undefined;
  };
  return {
    list: () => hub.list().filter((tool) => openToAll(tool.app)),
    get,
    call: (name, input, context) => {
      if (!get(name)) throw new ToolCallError(403, `Tool ${name} is not available to this user`);
      return hub.call(name, input, context);
    },
  };
}

/** Whether a turn changed data so far: `made`, `unknown` (a write got no answer from its app), or null. */
export type TurnChange = 'made' | 'unknown' | null;

/** The conversation at a point where every tool_use has its tool_result, so it can be stored and continued. */
export type TurnProgress = { messages: Anthropic.MessageParam[]; change: TurnChange };

export type ToolLoopHooks = {
  /** Every Claude answer, as it arrives. */
  onMessage?: (message: Anthropic.Message) => void;
  /** A known tool is about to run (after this, a tool that changes data waits for `approve`). */
  onToolCall?: (use: Anthropic.ToolUseBlock, tool: HubTool) => void;
  /** The tool's result, or the reason it did not run. `tool` is undefined when the hub does not know it. */
  onToolResult?: (use: Anthropic.ToolUseBlock, result: Anthropic.ToolResultBlockParam, tool: HubTool | undefined) => void;
  /** After each round of tool results. If a later request fails, this is the history to keep (#110). */
  onProgress?: (progress: TurnProgress) => void;
};

export type ToolLoopOptions = {
  caller: ClaudeCaller;
  hub: ToolSource;
  /** model, max_tokens, system, and the conversation so far (ending with the owner's message). */
  request: Omit<Anthropic.MessageCreateParamsNonStreaming, 'tools'>;
  context: RequestContext & { client: string };
  /** Asked before a tool that is not read-only runs; `id` is Claude's tool_use ID. */
  approve: (tool: HubTool, input: unknown, id: string) => Promise<boolean>;
  /** Optional observers, for streaming the turn to the AI shell. They run in order and must not throw. */
  hooks?: ToolLoopHooks;
  /** The app whose tools are listed first. Keep it the same within a conversation: another order loses the prompt cache (#111). */
  firstApp?: string;
  /** Claude requests at most per turn (default 10). The last one cannot use tools, so the turn ends with an answer (#109). */
  maxRequests?: number;
  /**
   * Nobody waits for the turn any more (#116). A running Claude request or read stops, a running change finishes, and
   * the turn throws the signal's reason. `onProgress` has the finished steps by then.
   */
  signal?: AbortSignal;
};

export type ToolLoopResult = {
  /** The last Claude answer. */
  message: Anthropic.Message;
  /** The full history: every tool_use has its tool_result, so it can be stored and continued. */
  messages: Anthropic.MessageParam[];
  /** Why the last answer stopped. Anything but `end_turn` may be an unfinished answer. */
  stopReason: Anthropic.Message['stop_reason'];
  /** The turn used its last allowed request, which had to answer without tools. */
  stepLimit: boolean;
};

/** Sent with the tool results before the last allowed request. */
const LAST_STEP = 'No more tool calls are possible in this turn. Write the final answer now from what you have read, and say what is missing.';

/** Error results for tool calls that do not run: a conversation with an open tool_use cannot continue. */
const notRun = (uses: readonly Anthropic.ToolUseBlock[], reason: string): Anthropic.MessageParam => ({
  role: 'user',
  content: uses.map((use) => ({ type: 'tool_result', tool_use_id: use.id, content: reason, is_error: true })),
});

/**
 * An answer as it goes into the history. A refusal can be empty, and an answer cut off early can end in thinking; the
 * Messages API accepts neither from a stored assistant message, so a short text closes it.
 */
function historyContent(content: Anthropic.ContentBlock[]): Anthropic.MessageParam['content'] {
  const last = content.at(-1)?.type;
  if (last !== undefined && last !== 'thinking' && last !== 'redacted_thinking') return content;
  return [...content, STOPPED];
}
const STOPPED: Anthropic.TextBlockParam = { type: 'text', text: '(The answer stopped here.)' };

/**
 * The history for a new turn, without the thinking of the earlier ones (#113). A thinking block is bound to the system
 * prompt, the tools and the messages before it, and the tools change when an app drops out of the hub; a block that no
 * longer fits can fail the request. Within a turn nothing before the thinking changes, so there it stays.
 */
export function withoutThinking(messages: readonly Anthropic.MessageParam[]): Anthropic.MessageParam[] {
  return messages.map((message) => {
    if (message.role !== 'assistant' || typeof message.content === 'string') return message;
    const content = message.content.filter((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking');
    return { ...message, content: content.length > 0 ? content : [STOPPED] };
  });
}

/** Kept for 5 minutes from the last request that used it, which is longer than the time between two steps. */
const CACHE: Anthropic.CacheControlEphemeral = { type: 'ephemeral' };

/** The system prompt with a cache breakpoint at its end, so the tools and the system prompt are cached together. */
function cachedSystem(system: Anthropic.MessageCreateParams['system']): Anthropic.TextBlockParam[] {
  const blocks = typeof system === 'string' ? [{ type: 'text' as const, text: system }] : (system ?? []);
  return blocks.map((block, i) => (i === blocks.length - 1 ? { ...block, cache_control: CACHE } : block));
}

/** Characters of one tool result in the conversation. Every later step and turn sends it again (#117). */
export const MAX_RESULT_CHARS = 40_000;

/**
 * Every step sends the whole turn again, so each one caches it for the next (#111): the top-level `cache_control` puts
 * the breakpoint on the last block. The last allowed step has no next one, and its `tool_choice` makes the cached
 * messages useless, so it only reads the tools and the system prompt. The tools stay in that request, because the
 * history names them; `none` only stops new calls.
 */
const lastOrCached = (stepLimit: boolean) => (stepLimit ? { tool_choice: { type: 'none' as const } } : { cache_control: CACHE });

/** Runs Claude and the tools it asks for until Claude stops asking. */
export async function runToolLoop(options: ToolLoopOptions): Promise<ToolLoopResult> {
  const { caller, hub, context, approve, signal } = options;
  const messages: Anthropic.MessageParam[] = [...options.request.messages];
  const tools = claudeTools(hub.list(), options.firstApp);
  const system = cachedSystem(options.request.system);
  const maxRequests = options.maxRequests ?? 10;
  let change: TurnChange = null;
  // One change that surely happened outweighs one whose outcome is unknown.
  const onChange = (next: 'made' | 'unknown') => {
    if (change !== 'made') change = next;
  };
  for (let i = 0; ; i++) {
    signal?.throwIfAborted();
    const stepLimit = i + 1 >= maxRequests;
    const message = await caller.create({ ...options.request, messages, ...(tools.length ? { tools, system, ...lastOrCached(stepLimit) } : {}) }, context, signal);
    // The whole content goes back, thinking blocks included, so the next request continues the same turn.
    messages.push({ role: 'assistant', content: historyContent(message.content) });
    options.hooks?.onMessage?.(message);
    const uses = message.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
    if (message.stop_reason !== 'tool_use' || uses.length === 0) {
      // A call in an answer that was cut off or refused may be incomplete, so it never runs (#108).
      if (uses.length > 0) messages.push(notRun(uses, 'Not run: the answer stopped before this call was complete.'));
      return { message, messages, stopReason: message.stop_reason, stepLimit };
    }
    if (stepLimit) {
      messages.push(notRun(uses, 'Stopped: too many steps in one turn.'));
      return { message, messages, stopReason: message.stop_reason, stepLimit };
    }
    const results: Anthropic.ToolResultBlockParam[] = [];
    for (const use of uses) results.push(await runTool(hub, use, { client: context.client, ...(context.userId ? { owner: context.userId } : {}), ...(signal ? { signal } : {}) }, approve, onChange, options.hooks));
    // All results in one user message, so parallel calls stay parallel.
    // Reported without LAST_STEP: after a failure the user's next message joins this one, and that turn may use tools.
    options.hooks?.onProgress?.({ messages: [...messages, { role: 'user', content: results }], change });
    const lastStep = i + 2 >= maxRequests;
    messages.push({ role: 'user', content: lastStep ? [...results, { type: 'text', text: LAST_STEP }] : results });
  }
}

/** The result of a tool call that an abort stopped. It stays in the history, where the next turn reads it. */
const GONE = 'Not finished: the user closed the connection.';

async function runTool(
  hub: ToolSource,
  use: Anthropic.ToolUseBlock,
  callContext: CallContext,
  approve: ToolLoopOptions['approve'],
  onChange: (change: 'made' | 'unknown') => void,
  hooks?: ToolLoopHooks,
): Promise<Anthropic.ToolResultBlockParam> {
  const tool = hub.get(use.name);
  const done = (result: Anthropic.ToolResultBlockParam) => {
    hooks?.onToolResult?.(use, result, tool);
    return result;
  };
  const fail = (text: string) => done({ type: 'tool_result', tool_use_id: use.id, content: text, is_error: true });
  if (callContext.signal?.aborted) return fail(GONE);
  if (!tool) return fail(`Unknown tool ${use.name}`);
  hooks?.onToolCall?.(use, tool);
  if (!tool.annotations.readOnlyHint && !(await approve(tool, use.input, use.id))) return fail('The user did not allow this change.');
  try {
    const result = await hub.call(use.name, use.input, callContext);
    // Stopped while the answer was arriving: what came is not the result.
    if (callContext.signal?.aborted && tool.annotations.readOnlyHint) return fail(GONE);
    if (!tool.annotations.readOnlyHint) onChange('made');
    const content = JSON.stringify(result);
    if (content.length <= MAX_RESULT_CHARS) return done({ type: 'tool_result', tool_use_id: use.id, content });
    // A change that was made must not look failed, or Claude would make it again.
    if (!tool.annotations.readOnlyHint) return done({ type: 'tool_result', tool_use_id: use.id, content: 'The change was made. Its answer is too long to show.' });
    return fail(`The result is too long (${content.length} characters, at most ${MAX_RESULT_CHARS}). Ask for less: a shorter date range, a lower limit, or a narrower filter.`);
  } catch (err) {
    if (callContext.signal?.aborted && tool.annotations.readOnlyHint) return fail(GONE);
    if (err instanceof ToolCallError && err.outcomeUnknown) onChange('unknown');
    return fail(err instanceof ToolCallError ? err.message : 'The tool call failed.');
  }
}
