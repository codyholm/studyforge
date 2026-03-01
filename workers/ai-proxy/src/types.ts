export type AuthType = 'free' | 'credits' | 'byok';

export interface ProxyMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
}

export interface ProxyCompletionRequest {
  providerId: string;
  modelId: string;
  request: {
    system?: string;
    messages: ProxyMessage[];
    maxTokens?: number;
    temperature?: number;
    responseFormat?: 'text' | 'json';
  };
  stream?: boolean;
}

export interface ProxyCompletionResponse {
  content: string;
  usage: {
    inputTokens: number;
    outputTokens: number;
  };
  finishReason?: string;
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
}
