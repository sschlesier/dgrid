// API contracts - Single source of truth for types used by both frontend and backend

// Connection Management
export interface CreateConnectionRequest {
  name: string;
  uri: string; // full URI (may contain credentials — backend strips them)
  savePassword?: boolean; // default true — when false, password is not stored in keyring
}

export interface UpdateConnectionRequest {
  name?: string;
  uri?: string; // full URI (may contain credentials — backend strips them)
  savePassword?: boolean;
}

export interface ConnectionResponse {
  id: string;
  name: string;
  uri: string; // credential-stripped URI
  username?: string;
  savePassword: boolean;
  isConnected: boolean;
  createdAt: string;
  updatedAt: string;
  error?: string; // set when connection uses old format
}

export interface ConnectRequest {
  password?: string; // supplied at runtime when savePassword=false
  savePassword?: boolean; // if true + password provided, persist to keyring ("Remember" flow)
}

export interface TestConnectionRequest {
  uri: string; // full URI (may contain credentials)
  operationId?: string; // optional request id for cancellation
}

export interface TestConnectionResponse {
  success: boolean;
  message: string;
  latencyMs?: number;
}

// Database and Collections
export interface DatabaseInfo {
  name: string;
  sizeOnDisk: number;
  empty: boolean;
}

export interface ServerInfoSection {
  data?: Record<string, unknown>;
  error?: string;
}

export interface ServerInfoResponse {
  build: ServerInfoSection;
  runtime: ServerInfoSection;
  topology: ServerInfoSection;
}

export interface CollectionInfo {
  name: string;
  type: 'collection' | 'view';
  documentCount: number;
  avgDocumentSize: number;
  totalSize: number;
}

// Indexes
export interface IndexInfo {
  name: string;
  key: Record<string, unknown>;
  unique: boolean;
  sparse: boolean;
  expireAfterSeconds?: number | null;
}

// Query Execution
export interface ExecuteQueryRequest {
  query: string;
  database: string;
  page?: number;
  pageSize?: 50 | 100 | 250 | 500;
}

export interface ExecuteQueryResponse {
  documents: Record<string, unknown>[];
  page: number;
  pageSize: number;
  hasMore: boolean;
  executionTimeMs: number;
}

// CSV Export
export interface ExportCsvRequest {
  query: string;
  database: string;
}

export interface ExportCsvStringResponse {
  csv: string;
  exportedCount: number;
  truncated: boolean;
}

// Document Field Updates
export interface UpdateFieldRequest {
  database: string;
  collection: string;
  documentId: unknown;
  fieldPath: string;
  value: unknown;
  type: string;
}

export interface UpdateFieldResponse {
  success: boolean;
  modifiedCount: number;
}

// Full Document Update (replace)
export interface UpdateDocumentRequest {
  database: string;
  collection: string;
  documentId: unknown;
  document: unknown;
}

export interface UpdateDocumentResponse {
  success: boolean;
  modifiedCount: number;
}

// Document Insertion
export interface InsertDocumentRequest {
  database: string;
  collection: string;
  document: unknown;
}

export interface InsertDocumentResponse {
  success: boolean;
  insertedId: unknown;
}

// Document Deletion
export interface DeleteDocumentRequest {
  database: string;
  collection: string;
  documentId: unknown;
}

export interface DeleteDocumentResponse {
  success: boolean;
  deletedCount: number;
}

// Schema Sampling
export interface CollectionSchemaResponse {
  fields: string[];
  sampleSize: number;
  /** Types seen per field in the sample, keyed like `fields`. */
  fieldTypes?: Record<string, string[]>;
}

// AI provider chat
export type AiChatRole = 'system' | 'user' | 'assistant';

export interface AiChatMessage {
  role: AiChatRole;
  content: string;
}

/** A local ACP agent to answer with instead of an API provider. */
export type AiAgentChoice = { kind: 'known'; id: string } | { kind: 'custom'; command: string };

export interface AiChatRequest {
  /** Not used when `agent` is set. */
  baseUrl: string;
  /** Not used when `agent` is set. */
  model: string;
  /** Answer with this local agent; the API provider is not contacted. */
  agent?: AiAgentChoice;
  messages: AiChatMessage[];
  /** Used instead of the saved key, e.g. a key typed but not yet saved. */
  apiKey?: string;
  /** Identifies the request so cancelAiChat can stop it. */
  requestId?: string;
  /** Offers the metadata tools for this connection; without it no tools are offered. */
  toolScope?: {
    connectionId: string;
    /** Tool errors carry MongoDB's message, which can quote document values. */
    errorMessages: boolean;
  };
}

export interface AiToolCall {
  /** Numbers the calls of one send, matching their events. */
  id: number;
  name: string;
  /** As the model sent them. */
  arguments: string;
  /** Null while the call has not finished. */
  ok: boolean | null;
  /** What was sent back to the model. */
  result: string | null;
}

/** Progress of a send, reported as it happens. */
export type AiChatEvent =
  | { type: 'toolStart'; id: number; name: string; arguments: string }
  | { type: 'toolEnd'; id: number; ok: boolean; result: string }
  | { type: 'toolsUnavailable' };

export interface AiChatResponse {
  reply: string;
  toolCalls: AiToolCall[];
  /** The provider rejected the tools, so the reply was made without them. */
  toolsUnavailable: boolean;
}

/** An agent DGrid knows, found on this computer or not. */
export interface AiAgentInfo {
  id: string;
  name: string;
  installed: boolean;
  version: string | null;
  path: string | null;
  installCommand: string;
  loginCommands: string[];
}

export interface AiAgentTestResult {
  /** `signInRequired`: the agent wants the user to sign in first. */
  status: 'ready' | 'signInRequired';
  agentName: string | null;
  agentVersion: string | null;
  /** The agent's own words when it said it is not signed in. */
  message: string | null;
  loginCommands: string[];
}

export interface AiModelsRequest {
  baseUrl: string;
  /** Used instead of the saved key, e.g. a key typed but not yet saved. */
  apiKey?: string;
}

export interface AiModelsResponse {
  /** Sorted by ID, without duplicates. */
  models: string[];
  /** The provider reported further pages that could not be followed. */
  incomplete: boolean;
}

// Version / Update Check
export interface VersionResponse {
  version: string;
  installMethod: string;
  update?: { version: string; url: string };
}

// Error Response
export interface ErrorResponse {
  error: string;
  message: string;
  statusCode: number;
  details?: Record<string, unknown>;
}
