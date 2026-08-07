import type {
  BeginGenerationOperationInput,
  BeginGenerationOperationResult,
  BeginRequestInput,
  BeginRequestResult,
  CompleteGenerationOperationInput,
  CompleteRequestInput,
  GuardRateInput,
  GuardRateVerdict,
  SealGenerationManifestInput,
  SealGenerationManifestResult,
} from './device-guard-do.js';
import type { StructuredOutputContract } from '../../../data/schema/structured-output-contract.js';
import type { PreparedSourceSnapshot } from './source-readability.js';
import type { AIStagePolicyRevision } from '../../../constants/ai-stage-policy.js';

export type AuthType = 'free' | 'credits' | 'byok';

/** Minimal ExecutionContext interface matching the Cloudflare Workers runtime. */
export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface QueueSendResponse {
  metadata: {
    metrics: {
      backlogCount: number;
      backlogBytes: number;
      oldestMessageTimestamp?: Date;
    };
  };
}

export interface Queue<Body = unknown> {
  send(message: Body): Promise<QueueSendResponse>;
}

export interface QueueMessage<Body = unknown> {
  readonly id: string;
  readonly timestamp: Date;
  readonly body: Body;
  readonly attempts: number;
  retry(options?: { delaySeconds?: number }): void;
  ack(): void;
}

export interface MessageBatch<Body = unknown> {
  readonly messages: readonly QueueMessage<Body>[];
  readonly queue: string;
  retryAll(options?: { delaySeconds?: number }): void;
  ackAll(): void;
}

// ---------------------------------------------------------------------------
// Hand-rolled minimal Durable Object types — only what DeviceGuardDO's
// caller and storage adapter use. Deliberately NOT @cloudflare/workers-types
// (mirrors the KVNamespace pattern this replaces).
// ---------------------------------------------------------------------------

export interface SqlStorageCursor<T = Record<string, unknown>> {
  toArray(): T[];
  one(): T;
}

/** Minimal shape of `ctx.storage.sql` — synchronous, embedded SQLite. */
export interface SqlStorage {
  exec<T = Record<string, unknown>>(query: string, ...bindings: unknown[]): SqlStorageCursor<T>;
}

export interface DurableObjectStorage {
  sql: SqlStorage;
  transactionSync<T>(closure: () => T): T;
}

/** Minimal shape of the `ctx` a Durable Object constructor receives. */
export interface DurableObjectState {
  storage: DurableObjectStorage;
}

export interface DurableObjectId {
  toString(): string;
}

/** RPC surface exposed by DeviceGuardDO — only the methods callers invoke. */
export interface DurableObjectStub {
  beginRequest(input: BeginRequestInput): Promise<BeginRequestResult>;
  beginGenerationOperation(
    input: BeginGenerationOperationInput,
  ): Promise<BeginGenerationOperationResult>;
  sealGenerationManifest(
    input: SealGenerationManifestInput,
  ): Promise<SealGenerationManifestResult>;
  completeRequest(input: CompleteRequestInput): Promise<void>;
  completeGenerationOperation(input: CompleteGenerationOperationInput): Promise<void>;
  checkRateLimit(input: GuardRateInput): Promise<GuardRateVerdict>;
  recordUsage(input: GuardRateInput): Promise<void>;
  checkAndRecordSourceVerification(input: GuardRateInput): Promise<GuardRateVerdict>;
}

export interface DurableObjectNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): DurableObjectStub;
}

export interface ProxyMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
}

export interface PlanningGenerationOperationContext {
  phase: 'planning';
  generationId: string;
  requestId: string;
  planningOrdinal: number;
  attempt: number;
  maxAttempts: number;
  courseId?: string;
}

export interface MilestoneGenerationOperationContext {
  phase: 'milestone';
  generationId: string;
  requestId: string;
  manifestHash: string;
  milestoneId: string;
  milestoneOrdinal: number;
  milestoneCount: number;
  attempt: number;
  maxAttempts: number;
  courseId?: string;
}

export type GenerationOperationContext =
  | PlanningGenerationOperationContext
  | MilestoneGenerationOperationContext;

export type KnownStage =
  | 'research'
  | 'analysis'
  | 'generation'
  | 'quizGeneration'
  | 'diagnostic';

// Compile-time-bound to KnownStage: this Record type has exactly KnownStage's
// members as keys, so adding/removing a stage from KnownStage without updating
// this literal fails tsc (missing- or excess-property error) rather than
// silently drifting. See KNOWN_PROVIDER_IDS in providers.ts for the sibling
// idiom (providerId allowlist), which binds the same way in the other direction.
const STAGE_MEMBERSHIP: Record<KnownStage, true> = {
  research: true,
  analysis: true,
  generation: true,
  quizGeneration: true,
  diagnostic: true,
};

export const KNOWN_STAGES = Object.keys(STAGE_MEMBERSHIP) as KnownStage[];

export function isKnownStage(value: unknown): value is KnownStage {
  return typeof value === 'string' && (KNOWN_STAGES as string[]).includes(value);
}

export interface ProxyCompletionRequest {
  stage?: KnownStage;
  policyRevision?: AIStagePolicyRevision;
  providerId: string;
  modelId: string;
  request: {
    system?: string;
    messages: ProxyMessage[];
    maxTokens?: number;
    temperature?: number;
    responseFormat?: 'text' | 'json';
    tools?: string[];
  };
  stream?: boolean;
  structured?: boolean;
  structuredOutput?: StructuredOutputContract;
  operation?: GenerationOperationContext;
}

export interface ProxyCompletionResponse {
  content: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
    reasoningTokens?: number;
  };
  finishReason?: string;
  failureKind?: 'output-length-exhaustion';
  sources?: Array<{ url: string; title?: string }>;
  stepCount?: number;
  toolCallCount?: number;
}

export type SourceOrigin = 'user' | 'research';

export interface SourceVerifySource {
  sourceId: string;
  url: string;
  title?: string;
  origin: SourceOrigin;
}

export interface SourceVerifyRequest {
  sources: SourceVerifySource[];
}

export type SourceVerifyFailureReason =
  | 'unreachable'
  | 'blocked'
  | 'unsupported-content-type'
  | 'too-little-readable-text'
  | 'needs-browser-rendering'
  | 'too-large'
  | 'unsafe-url'
  // Upstream fetch or response-body read exceeded its per-source timeout,
  // or the source was skipped because the whole-batch verify budget was exhausted.
  | 'timeout';

export interface SourceVerifiedMetadata {
  status: 'verified';
  finalUrl: string;
  fetchedTitle?: string;
  contentType?: string;
  textPreviewChars: number;
}

export interface SourceVerifyFailure extends SourceVerifySource {
  reason: SourceVerifyFailureReason;
  message: string;
  relatedVerifiedSourceIds: string[];
}

export interface SourceVerifySuccessResult {
  sourceId: string;
  ok: true;
  verified: SourceVerifiedMetadata;
  prepared?: PreparedSourceSnapshot;
}

export interface SourceVerifyFailureResult {
  sourceId: string;
  ok: false;
  failure: SourceVerifyFailure;
}

export type SourceVerifyResult = SourceVerifySuccessResult | SourceVerifyFailureResult;

export interface SourceVerifyResponse {
  results: SourceVerifyResult[];
}

export interface ProxyEnv {
  SYNTHETIC_API_KEY?: string;
  SYNTHETIC_BASE_URL?: string;
  ANTHROPIC_KEY?: string;
  ANTHROPIC_BASE_URL?: string;
  GOOGLE_KEY?: string;
  GOOGLE_BASE_URL?: string;
  OPENAI_KEY?: string;
  OPENAI_BASE_URL?: string;
  PROXY_DISABLE_STREAMING?: string;
  PROXY_DISABLE_RESEARCH?: string;
  TRANSPORT_OVERRIDE?: string;
  APP_SECRET?: string;
  ADMIN_SECRET?: string;
  // Same DSN as the mobile app's EXPO_PUBLIC_SENTRY_DSN. Set out-of-band via
  // `wrangler secret put SENTRY_DSN`. When unset, Sentry emission is a no-op.
  SENTRY_DSN?: string;
  // SQLite-backed Durable Object, one instance per device, providing
  // atomic concurrency/idempotency/quota accounting. Absent in local Express
  // dev (no wrangler runtime) — see rate-limit.ts's in-memory fallback.
  DEVICE_GUARD?: DurableObjectNamespace;
  // Credential-scrubbed full AI request/outcome chunks. The same Worker
  // consumes this queue one message per invocation and writes Workers Logs.
  AI_DEBUG_LOG_QUEUE?: Queue<import('./debug-capture.js').DebugCaptureChunk>;
}
