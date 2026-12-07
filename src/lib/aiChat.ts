// Pure helpers for the query-tab AI chat: what each access level sends, how results are
// trimmed, and which parts of a reply are insertable.

import type { AiChatMessage } from './contracts';

export type AiAccessLevel = 1 | 2 | 3;

const LOOKUPS =
  'the assistant can also look up databases, collections, fields, indexes and stats anywhere on this tab’s connection';

export const AI_LEVELS: readonly { level: AiAccessLevel; label: string; shares: string }[] = [
  { level: 1, label: 'Level 1: Query', shares: 'the query text in the editor' },
  {
    level: 2,
    label: 'Level 2: Metadata',
    shares: `the query text, collection names, and field names with types; ${LOOKUPS}`,
  },
  {
    level: 3,
    label: 'Level 3: Results',
    shares: `the query text, metadata, and the loaded results (trimmed); ${LOOKUPS}`,
  },
];

export const MAX_RESULT_DOCS = 20;
export const MAX_STRING_LENGTH = 100;
export const MAX_ARRAY_ITEMS = 5;
export const MAX_RESULTS_CHARS = 20_000;

export const CHAT_WIDTH_DEFAULT = 340;
export const CHAT_WIDTH_MIN = 280;
export const QUERY_PANEL_MIN_WIDTH = 400;

/**
 * The width to show the chat at, given the width it shares with the query panel (0 when not yet
 * measured). The chat's minimum wins when there is not room for both.
 */
export function clampChatWidth(width: number, available: number): number {
  const max = available > 0 ? available - QUERY_PANEL_MIN_WIDTH : Infinity;
  return Math.max(CHAT_WIDTH_MIN, Math.min(width, max));
}

export const QUERY_TAG = 'dgrid-query';

export const SYSTEM_PROMPT = [
  'You are an assistant inside a MongoDB GUI. The user is working on a query in a shell-syntax editor.',
  `Wrap any query you want the user to be able to insert into the editor in <${QUERY_TAG}> and </${QUERY_TAG}> tags, containing only the query text. Put anything that is not meant for insertion outside these tags.`,
  'The latest user message starts with a fresh snapshot of what the user has chosen to share. Earlier messages carry only the conversation text.',
  'You cannot run queries. When results are shared they are truncated: long strings and arrays are cut and only the first documents are included.',
].join('\n');

export function describeShared(level: AiAccessLevel): string {
  return AI_LEVELS.find((l) => l.level === level)?.shares ?? '';
}

export interface TrimmedResults {
  json: string;
  included: number;
  total: number;
}

export function trimValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.length > MAX_STRING_LENGTH
      ? `${value.slice(0, MAX_STRING_LENGTH)}…[truncated, ${value.length} chars in total]`
      : value;
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, MAX_ARRAY_ITEMS).map(trimValue);
    if (value.length > MAX_ARRAY_ITEMS) {
      items.push(`…[${value.length - MAX_ARRAY_ITEMS} more, ${value.length} items in total]`);
    }
    return items;
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) out[key] = trimValue(inner);
    return out;
  }
  return value;
}

export function trimResults(documents: Record<string, unknown>[]): TrimmedResults {
  const trimmed = documents.slice(0, MAX_RESULT_DOCS).map(trimValue);
  let included = trimmed.length;
  let json = JSON.stringify(trimmed.slice(0, included));
  while (included > 0 && json.length > MAX_RESULTS_CHARS) {
    included -= 1;
    json = JSON.stringify(trimmed.slice(0, included));
  }
  return { json, included, total: documents.length };
}

/** One result tab's loaded page. `label` is set when a tab has several result tabs. */
export interface ResultSet {
  label?: string;
  documents: Record<string, unknown>[];
}

/**
 * Trim every result set to its first 20 documents, then drop trailing documents (last set
 * first) until the whole payload fits the cap.
 */
export function trimResultSets(sets: ResultSet[]): TrimmedResults {
  if (sets.length === 1) return trimResults(sets[0].documents);

  const trimmed = sets.map((set) => ({
    label: set.label,
    documents: set.documents.slice(0, MAX_RESULT_DOCS).map(trimValue),
  }));
  const render = () => JSON.stringify(trimmed);
  let json = render();
  while (json.length > MAX_RESULTS_CHARS) {
    const last = [...trimmed].reverse().find((set) => set.documents.length > 0);
    if (!last) break;
    last.documents.pop();
    json = render();
  }
  return {
    json,
    included: trimmed.reduce((sum, set) => sum + set.documents.length, 0),
    total: sets.reduce((sum, set) => sum + set.documents.length, 0),
  };
}

export interface FieldInfo {
  name: string;
  types: string[];
}

export interface ChatContext {
  level: AiAccessLevel;
  /** The tab's connection, which the tools reach. It is not part of the message text. */
  connectionId?: string;
  queryText: string;
  database?: string;
  collectionNames?: string[];
  collection?: string;
  fields?: FieldInfo[];
  results?: ResultSet[] | null;
}

export interface BuiltContext {
  text: string;
  /** Documents included at Level 3, for display in the chat. */
  resultsIncluded: { included: number; total: number } | null;
}

/** Levels add to each other; nothing from a higher level is sent at a lower one. */
export function buildContext(ctx: ChatContext): BuiltContext {
  const parts: string[] = [`Query in the editor:\n${ctx.queryText.trim() || '(empty)'}`];
  let resultsIncluded: BuiltContext['resultsIncluded'] = null;

  if (ctx.level >= 2) {
    const names = ctx.collectionNames ?? [];
    parts.push(
      `Database "${ctx.database ?? ''}" collections: ${names.length ? names.join(', ') : '(none known)'}`
    );
    if (ctx.collection) {
      const fields = ctx.fields ?? [];
      const lines = fields.map((f) => `- ${f.name}: ${f.types.length ? f.types.join(' | ') : '?'}`);
      parts.push(
        `Fields of "${ctx.collection}" (sampled):\n${lines.length ? lines.join('\n') : '(none known)'}`
      );
    }
  }

  if (ctx.level >= 3) {
    if (ctx.results) {
      const trimmed = trimResultSets(ctx.results);
      resultsIncluded = { included: trimmed.included, total: trimmed.total };
      parts.push(
        `Loaded results (truncated: ${trimmed.included} of ${trimmed.total} documents on the current page of ${ctx.results.length} result tab(s); long strings and arrays are cut):\n${trimmed.json}`
      );
    } else {
      parts.push('Loaded results: none (the query has not been run).');
    }
  }

  return { text: parts.join('\n\n'), resultsIncluded };
}

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

/** The conversation text, plus one fresh snapshot attached to the latest user message. */
export function buildMessages(turns: ChatTurn[], context: string): AiChatMessage[] {
  const messages: AiChatMessage[] = [{ role: 'system', content: SYSTEM_PROMPT }];
  turns.forEach((turn, i) => {
    const isLast = i === turns.length - 1;
    messages.push({
      role: turn.role,
      content:
        isLast && turn.role === 'user' ? `${context}\n\nQuestion:\n${turn.content}` : turn.content,
    });
  });
  return messages;
}

export type ReplyPart = { type: 'text'; text: string } | { type: 'query'; text: string };

/** Split a reply into text and tagged query blocks. Only tagged content is insertable. */
export function parseReply(reply: string): ReplyPart[] {
  const tagRe = new RegExp(`<${QUERY_TAG}>([\\s\\S]*?)</${QUERY_TAG}>`, 'g');
  const parts: ReplyPart[] = [];
  let last = 0;
  for (const match of reply.matchAll(tagRe)) {
    const index = match.index ?? 0;
    if (index > last) parts.push({ type: 'text', text: reply.slice(last, index) });
    parts.push({ type: 'query', text: match[1].replace(/^\n+|\n+$/g, '') });
    last = index + match[0].length;
  }
  if (last < reply.length) parts.push({ type: 'text', text: reply.slice(last) });
  return parts;
}

export function firstQuery(reply: string): string | null {
  const part = parseReply(reply).find((p) => p.type === 'query');
  return part ? part.text : null;
}
