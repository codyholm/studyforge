// Transport, request-body, persisted-input, and source-verification limits are
// operational guardrails. They are intentionally separate from AI output and
// reasoning policy in ai-stage-policy.ts.
export const AI_INFRASTRUCTURE_LIMITS = {
  requestTimeoutMs: 600_000,
  // Same-request retries poll the DeviceGuard after it reports in-progress.
  inProgressPollMs: 5_000,
  proxyRequestBodyMaxChars: 350_000,
  analysisRequestBodyReserveChars: 10_000,
  generationInputMaxChars: 250_000,
  maxVerificationUrls: 25,
  // Provider retries are owned by the durable mobile lifecycle instead.
  providerSdkMaxRetries: 0,
} as const;

// Historical thresholds whose behavior must remain stable but which are not
// enforced model or infrastructure ceilings.
export const AI_COMPATIBILITY_THRESHOLDS = {
  legacyLongInputWarningTokenEstimate: 12_000,
} as const;
