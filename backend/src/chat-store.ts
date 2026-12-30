// Chat history of the AI shell (#612): one row per conversation holding the whole Messages API history. A
// conversation belongs to its owner; another user's ID never loads it.
import type Anthropic from '@anthropic-ai/sdk';

import type { Db } from './db.js';
import { logError } from './log.js';
import type { TurnProgress } from './loop.js';

export type Messages = Anthropic.MessageParam[];

export class ChatStore {
  private readonly db: Db;
  constructor(db: Db) {
    this.db = db;
  }

  /**
   * The history of this owner's conversation for a new message, or null when there is none (or it is someone else's).
   * The message counts as the last one from now on, also when its turn fails and is not saved, so the retention job
   * (chat-retention.ts) never deletes a conversation that is in use (#106).
   */
  async load(id: string, owner: string): Promise<Messages | null> {
    const { rows } = await this.db.query<{ messages: Messages }>('update chat_conversations set updated_at = now() where id = $1 and owner = $2 returning messages', [id, owner]);
    return rows[0]?.messages ?? null;
  }

  async create(id: string, owner: string): Promise<void> {
    await this.db.query('insert into chat_conversations (id, owner, messages) values ($1, $2, $3::jsonb)', [id, owner, '[]']);
  }

  async save(id: string, owner: string, messages: Messages): Promise<void> {
    await this.db.query('update chat_conversations set messages = $3::jsonb, updated_at = now() where id = $1 and owner = $2', [id, owner, JSON.stringify(messages)]);
  }

  /** Stores what a failed turn completed. Never throws: the turn's own error must still reach the client. */
  async saveFailedTurn(id: string, owner: string, progress: TurnProgress | undefined): Promise<void> {
    if (!progress) return;
    try {
      await this.save(id, owner, progress.messages);
    } catch (err) {
      logError('chat_history_not_saved', err);
    }
  }
}
