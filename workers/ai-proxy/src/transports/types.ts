import type { ZodSchema } from 'zod';
import type { AIStagePolicyRevision } from '../../../../constants/ai-stage-policy.js';
import type { StructuredOutputContract } from '../../../../data/schema/structured-output-contract.js';

export interface TransportMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
}

export interface TransportUsage {
  inputTokens: number;
  outputTokens: number;
  reasoningTokens?: number;
}

export interface TransportSearchMetadata {
  provider: 'synthetic';
  queryCount: number;
  resultCount: number;
  durationMs: number;
  error?: string;
}

export interface TransportResearchMetadata {
  searchQueryCount: number;
  searchResultCount: number;
  inspectedSuccessCount: number;
  inspectedFailureCount: number;
  evidenceBytes: number;
}

export interface ResearchAgentOptions {
  internalSearchKey: string;
  internalSearchBaseURL: string;
  timeoutMs: number;
  contract?: Extract<StructuredOutputContract, { kind: 'research-report-draft' }>;
}

export interface TransportRequest {
  providerId: string;
  policyRevision?: AIStagePolicyRevision;
  apiKey: string;
  modelId: string;
  baseURL: string;
  system?: string;
  messages: TransportMessage[];
  maxTokens?: number;
  temperature?: number;
  responseFormat?: 'text' | 'json';
  tools?: string[];
  builtInProvider?: boolean;
}

export interface TransportResult {
  content: string;
  usage: TransportUsage;
  finishReason?: string;
  sources?: Array<{ url: string; title?: string }>;
  search?: TransportSearchMetadata;
  research?: TransportResearchMetadata;
  stepCount?: number;
  toolCallCount?: number;
  raw?: unknown;
}

export type ResearchAgentResult = TransportResult & {
  research: TransportResearchMetadata;
};

export interface StreamChunk {
  done: boolean;
  delta: string;
  usage?: TransportUsage;
  finishReason?: string;
  search?: TransportSearchMetadata;
  stepCount?: number;
  toolCallCount?: number;
}

export interface Transport {
  readonly name: string;
  complete(request: TransportRequest): Promise<TransportResult>;
  stream(request: TransportRequest): AsyncGenerator<StreamChunk>;
  generateStructured?<T>(
    request: TransportRequest,
    schema: ZodSchema<T>,
    contract?: StructuredOutputContract,
  ): Promise<TransportResult>;
  runResearch?(request: TransportRequest, options: ResearchAgentOptions): Promise<ResearchAgentResult>;
}
