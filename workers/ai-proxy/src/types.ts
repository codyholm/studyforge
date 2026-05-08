export type AuthType = 'free' | 'credits' | 'byok';

/** Minimal KV interface matching the Cloudflare Workers runtime. */
export interface KVNamespace {
  get(key: string, options?: { type?: 'text' }): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface ProxyMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
}

export interface ProxyCompletionRequest {
  stage?: 'research' | 'analysis' | 'generation' | 'quizGeneration';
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
}

export interface ProxyCompletionResponse {
  content: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
  };
  finishReason?: string;
  sources?: Array<{ url: string; title?: string }>;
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
  RATE_LIMIT?: KVNamespace;
}
