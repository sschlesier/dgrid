// AI chat store - one in-memory conversation per query tab, discarded with the tab

import * as api from '../api/client';
import { AiChatCancelledError } from '../api/client';
import {
  buildContext,
  buildMessages,
  firstQuery,
  type AiAccessLevel,
  type ChatContext,
  type ChatTurn,
} from '../lib/aiChat';
import { settingsStore } from './settings.svelte';

export interface ChatMessage extends ChatTurn {
  /** Documents of the loaded results that were sent with this question (Level 3). */
  resultsIncluded?: { included: number; total: number } | null;
}

export interface TabChat {
  level: AiAccessLevel;
  messages: ChatMessage[];
  /** The question being answered; it joins `messages` only once the reply arrives. */
  pendingQuestion: string | null;
  error: string | null;
  autoInsert: boolean;
  /** An auto-insert that found no editor to apply to; the tab applies it when it is shown. */
  pendingInsert: string | null;
}

// A tab has no stored chat until it is used, so an unused one shows the current defaults.
function freshChat(): TabChat {
  return {
    level: settingsStore.aiDefaultLevel,
    messages: [],
    pendingQuestion: null,
    error: null,
    autoInsert: settingsStore.aiAutoInsert,
    pendingInsert: null,
  };
}

export interface SendOptions {
  /** Called at send time so the snapshot reflects the tab's state at that moment. */
  getContext: (level: AiAccessLevel) => Omit<ChatContext, 'level'>;
  /** Called with the first tagged query of a reply when auto-insert applies. Returns false when there is no editor to insert into. */
  onAutoInsert?: (query: string) => boolean;
}

class AiChatStore {
  chats = $state<Map<string, TabChat>>(new Map());
  private requests = new Map<string, string>();
  private resets = new Map<string, number>();

  getChat(tabId: string): TabChat {
    return this.chats.get(tabId) ?? freshChat();
  }

  /** How many times the user has started a new chat in the tab. */
  resetCount(tabId: string): number {
    return this.resets.get(tabId) ?? 0;
  }

  /** Start over: the next read of the tab's chat takes the current defaults. */
  newChat(tabId: string): void {
    this.resets.set(tabId, this.resetCount(tabId) + 1);
    this.discard(tabId);
  }

  private update(tabId: string, patch: Partial<TabChat>): void {
    const next = new Map(this.chats);
    next.set(tabId, { ...this.getChat(tabId), ...patch });
    this.chats = next;
  }

  setAutoInsert(tabId: string, value: boolean): void {
    this.update(tabId, { autoInsert: value });
  }

  /** The queued auto-insert for a tab, cleared as it is taken. */
  takePendingInsert(tabId: string): string | null {
    const query = this.getChat(tabId).pendingInsert;
    if (query !== null) this.update(tabId, { pendingInsert: null });
    return query;
  }

  /** Raising the level keeps the conversation; lowering it clears it. */
  setLevel(tabId: string, level: AiAccessLevel): void {
    const chat = this.getChat(tabId);
    if (level === chat.level) return;
    if (level < chat.level) {
      this.cancel(tabId);
      this.update(tabId, { level, messages: [], pendingQuestion: null, error: null });
    } else {
      this.update(tabId, { level });
    }
  }

  async send(tabId: string, question: string, options: SendOptions): Promise<boolean> {
    const text = question.trim();
    const chat = this.getChat(tabId);
    if (!text || chat.pendingQuestion !== null) return false;
    if (!settingsStore.aiConfigured) return false;

    const requestId = crypto.randomUUID();
    this.requests.set(tabId, requestId);
    this.update(tabId, { pendingQuestion: text, error: null });

    const level = chat.level;
    const built = buildContext({ ...options.getContext(level), level });
    const messages = buildMessages([...chat.messages, { role: 'user', content: text }], built.text);

    try {
      const reply = await api.aiChat({
        baseUrl: settingsStore.aiBaseUrl,
        model: settingsStore.aiModel,
        messages,
        requestId,
      });
      if (this.requests.get(tabId) !== requestId) return false;
      const current = this.getChat(tabId);
      this.update(tabId, {
        messages: [
          ...current.messages,
          { role: 'user', content: text, resultsIncluded: built.resultsIncluded },
          { role: 'assistant', content: reply },
        ],
        pendingQuestion: null,
      });
      if (this.getChat(tabId).autoInsert) {
        const query = firstQuery(reply);
        if (query !== null) {
          const applied = options.onAutoInsert?.(query) ?? false;
          if (!applied) this.update(tabId, { pendingInsert: query });
        }
      }
      return true;
    } catch (e) {
      if (this.requests.get(tabId) !== requestId) return false;
      const message =
        e instanceof AiChatCancelledError
          ? 'Request cancelled'
          : e instanceof Error
            ? e.message
            : String(e);
      this.update(tabId, { pendingQuestion: null, error: message });
      return false;
    } finally {
      if (this.requests.get(tabId) === requestId) this.requests.delete(tabId);
    }
  }

  cancel(tabId: string): void {
    const requestId = this.requests.get(tabId);
    if (!requestId) return;
    this.requests.delete(tabId);
    this.update(tabId, { pendingQuestion: null, error: 'Request cancelled' });
    api.cancelAiChat(requestId).catch(() => {});
  }

  /** Drop the tab's conversation, e.g. when the tab closes. */
  discard(tabId: string): void {
    const requestId = this.requests.get(tabId);
    if (requestId) {
      this.requests.delete(tabId);
      api.cancelAiChat(requestId).catch(() => {});
    }
    if (!this.chats.has(tabId)) return;
    const next = new Map(this.chats);
    next.delete(tabId);
    this.chats = next;
  }
}

export const aiChatStore = new AiChatStore();
