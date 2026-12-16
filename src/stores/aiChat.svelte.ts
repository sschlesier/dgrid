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
import type { AiChatEvent, AiToolCall } from '../lib/contracts';
import { isReadOnlyScript } from '../lib/queries';
import { settingsStore } from './settings.svelte';

export interface ChatMessage extends ChatTurn {
  /** Documents of the loaded results that were sent with this question (Level 3). */
  resultsIncluded?: { included: number; total: number } | null;
  /** The tool calls made for this reply. */
  toolCalls?: AiToolCall[];
  /** Identifies the send that made them. */
  sendId?: string;
  /** The provider rejected the tools for this reply. */
  toolsUnavailable?: boolean;
}

/** What auto-run did with a suggested query that it did not run at once. */
export type RunNotice =
  /** `text` is the editor text the user is asked about. */
  { status: 'confirm'; text: string } | { status: 'not-run'; reason?: string };

export interface TabChat {
  level: AiAccessLevel;
  messages: ChatMessage[];
  /** The question being answered; it joins `messages` only once the reply arrives. */
  pendingQuestion: string | null;
  error: string | null;
  /** Of the question being answered, or of the last one if it failed or was cancelled. */
  toolCalls: AiToolCall[];
  toolsUnavailable: boolean;
  sendId?: string;
  autoInsert: boolean;
  autoRun: boolean;
  run: RunNotice | null;
  /** An auto-insert that found no editor to apply to; the tab applies it when it is shown. */
  pendingInsert: string | null;
}

/** The query panel of the tab on screen. */
export interface TabPanel {
  /** Replace the editor text. Returns false when there is no editor to insert into. */
  insert: (_query: string) => boolean;
  getText: () => string;
  isRunning: () => boolean;
  runAll: () => void;
}

// A tab has no stored chat until it is used, so an unused one shows the current defaults.
function freshChat(): TabChat {
  return {
    level: settingsStore.aiDefaultLevel,
    messages: [],
    pendingQuestion: null,
    error: null,
    toolCalls: [],
    toolsUnavailable: false,
    autoInsert: settingsStore.aiAutoInsert,
    autoRun: settingsStore.aiAutoRun,
    run: null,
    pendingInsert: null,
  };
}

/** A pending confirmation becomes "not run"; an older notice is cleared. */
function withdrawn(run: RunNotice | null): RunNotice | null {
  return run?.status === 'confirm' ? { status: 'not-run' } : null;
}

export interface SendOptions {
  /** Called at send time so the snapshot reflects the tab's state at that moment. */
  getContext: (level: AiAccessLevel) => Omit<ChatContext, 'level'>;
}

class AiChatStore {
  chats = $state<Map<string, TabChat>>(new Map());
  private requests = new Map<string, string>();
  /** The request whose progress each tab shows. It outlives a failed or cancelled send. */
  private shown = new Map<string, string>();
  private resets = new Map<string, number>();
  private panels = new Map<string, TabPanel>();
  /** Requests whose tab changed database or connection while they were in flight. */
  private retargeted = new Set<string>();

  getChat(tabId: string): TabChat {
    return this.chats.get(tabId) ?? freshChat();
  }

  /** Returns the function that detaches the panel again. */
  attachPanel(tabId: string, panel: TabPanel): () => void {
    this.panels.set(tabId, panel);
    return () => {
      if (this.panels.get(tabId) === panel) this.panels.delete(tabId);
    };
  }

  /** How many times the user has started a new chat in the tab. */
  resetCount(tabId: string): number {
    return this.resets.get(tabId) ?? 0;
  }

  /** Start over with the current defaults, which later changes no longer alter. */
  newChat(tabId: string): void {
    const run = withdrawn(this.getChat(tabId).run);
    this.resets.set(tabId, this.resetCount(tabId) + 1);
    this.discard(tabId);
    this.update(tabId, { run });
  }

  /** The tab now points at another database or connection. */
  targetChanged(tabId: string): void {
    const requestId = this.requests.get(tabId);
    if (requestId) this.retargeted.add(requestId);
    this.withdrawRun(tabId);
  }

  private update(tabId: string, patch: Partial<TabChat>): void {
    const next = new Map(this.chats);
    next.set(tabId, { ...this.getChat(tabId), ...patch });
    this.chats = next;
  }

  setAutoInsert(tabId: string, value: boolean): void {
    if (value) {
      this.update(tabId, { autoInsert: true });
    } else {
      this.update(tabId, { autoInsert: false, autoRun: false });
      this.withdrawRun(tabId);
    }
  }

  setAutoRun(tabId: string, value: boolean): void {
    if (value) {
      this.update(tabId, { autoRun: true, autoInsert: true });
    } else {
      this.update(tabId, { autoRun: false });
      this.withdrawRun(tabId);
    }
  }

  /** Withdraw a pending confirmation, e.g. when the tab runs a query or changes database. */
  withdrawRun(tabId: string): void {
    const run = this.chats.get(tabId)?.run;
    if (run?.status === 'confirm') this.update(tabId, { run: withdrawn(run) });
  }

  /** Withdraw a pending confirmation once the editor no longer holds what it asked about. */
  editorChanged(tabId: string, text: string): void {
    const run = this.chats.get(tabId)?.run;
    if (run?.status === 'confirm' && run.text !== text) this.withdrawRun(tabId);
  }

  confirmRun(tabId: string): void {
    const run = this.chats.get(tabId)?.run;
    const panel = this.panels.get(tabId);
    if (run?.status !== 'confirm' || !panel) return;
    if (panel.getText() !== run.text || panel.isRunning()) {
      this.withdrawRun(tabId);
      return;
    }
    this.update(tabId, { run: null });
    panel.runAll();
  }

  declineRun(tabId: string): void {
    this.withdrawRun(tabId);
  }

  /** The queued auto-insert for a tab, cleared as it is taken. It is never run. */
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
      this.shown.delete(tabId);
      this.update(tabId, {
        level,
        messages: [],
        pendingQuestion: null,
        error: null,
        toolCalls: [],
        toolsUnavailable: false,
        run: withdrawn(chat.run),
      });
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
    this.shown.set(tabId, requestId);
    this.update(tabId, {
      pendingQuestion: text,
      error: null,
      toolCalls: [],
      toolsUnavailable: false,
      sendId: requestId,
      run: withdrawn(chat.run),
    });

    const level = chat.level;
    const context = options.getContext(level);
    const built = buildContext({ ...context, level });
    const toolScope =
      level >= 2 && context.connectionId
        ? { connectionId: context.connectionId, errorMessages: level >= 3 }
        : undefined;
    const messages = buildMessages([...chat.messages, { role: 'user', content: text }], built.text);

    try {
      const agent = settingsStore.aiProvider === 'agent' ? settingsStore.aiAgentChoice : null;
      const { reply, toolCalls, toolsUnavailable } = await api.aiChat(
        {
          ...(agent
            ? { baseUrl: '', model: '', agent }
            : { baseUrl: settingsStore.aiBaseUrl, model: settingsStore.aiModel }),
          messages,
          requestId,
          toolScope,
        },
        (event) => this.progress(tabId, requestId, event)
      );
      if (this.requests.get(tabId) !== requestId) return false;
      const current = this.getChat(tabId);
      // The response lists every call, so events still on their way are ignored.
      this.shown.delete(tabId);
      this.update(tabId, {
        messages: [
          ...current.messages,
          { role: 'user', content: text, resultsIncluded: built.resultsIncluded },
          { role: 'assistant', content: reply, toolCalls, toolsUnavailable, sendId: requestId },
        ],
        pendingQuestion: null,
        toolCalls: [],
        toolsUnavailable: false,
        run: null,
      });
      const query = current.autoInsert ? firstQuery(reply) : null;
      if (query !== null) this.applyReply(tabId, query, this.retargeted.has(requestId));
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
      this.retargeted.delete(requestId);
      if (this.requests.get(tabId) === requestId) this.requests.delete(tabId);
    }
  }

  private progress(tabId: string, requestId: string, event: AiChatEvent): void {
    if (this.shown.get(tabId) !== requestId) return;
    const calls = this.getChat(tabId).toolCalls;
    if (event.type === 'toolsUnavailable') {
      this.update(tabId, { toolsUnavailable: true });
    } else if (event.type === 'toolStart') {
      const { id, name, arguments: args } = event;
      this.update(tabId, {
        toolCalls: [...calls, { id, name, arguments: args, ok: null, result: null }],
      });
    } else {
      const { id, ok, result } = event;
      this.update(tabId, {
        toolCalls: calls.map((call) => (call.id === id ? { ...call, ok, result } : call)),
      });
    }
  }

  /** Insert a reply's query and, with auto-run on, run it if it only reads. */
  private applyReply(tabId: string, query: string, retargeted: boolean): void {
    const panel = this.panels.get(tabId);
    if (!panel?.insert(query)) {
      this.update(tabId, { pendingInsert: query });
      return;
    }
    if (!this.getChat(tabId).autoRun) return;

    const text = panel.getText();
    if (!text.trim()) return;
    const reason = retargeted
      ? 'the database or connection changed while waiting for the reply'
      : panel.isRunning()
        ? 'a query is already running in this tab'
        : null;
    if (reason) {
      this.update(tabId, { run: { status: 'not-run', reason } });
    } else if (isReadOnlyScript(text)) {
      panel.runAll();
    } else {
      this.update(tabId, { run: { status: 'confirm', text } });
    }
  }

  cancel(tabId: string): void {
    const requestId = this.requests.get(tabId);
    if (!requestId) return;
    this.requests.delete(tabId);
    this.update(tabId, { pendingQuestion: null, error: 'Request cancelled' });
    api.cancelAiChat(requestId).catch(() => {});
  }

  /** Stop every question in flight, e.g. when the provider or agent changes. */
  cancelAll(): void {
    for (const tabId of [...this.requests.keys()]) this.cancel(tabId);
  }

  /** Drop the tab's conversation, e.g. when the tab closes. */
  discard(tabId: string): void {
    this.shown.delete(tabId);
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
