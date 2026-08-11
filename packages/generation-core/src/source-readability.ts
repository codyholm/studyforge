export const MIN_USEFUL_TEXT_CHARS = 500;
export const MIN_USEFUL_WORDS = 75;
export const PREPARED_SOURCE_MAX_CODE_UNITS = 64 * 1024;
export const PREPARED_SOURCE_TRUNCATION_NOTICE =
  '\n\n[Source truncated to fit the prepared source limit.]';

export type ReadableTextFailureReason =
  | 'blocked'
  | 'needs-browser-rendering'
  | 'too-little-readable-text';

const STRONG_BLOCKED_PATTERNS = [
  /\baccess denied\b/i,
  /\bforbidden\b/i,
  /\bnot authorized\b/i,
  /\bcaptcha\b/i,
  /\bverify you are human\b/i,
  /\benable cookies\b/i,
  /\bsubscription required\b/i,
];

const WEAK_LOGIN_PATTERNS = [
  /\bsign\s*in\b/i,
  /\blog\s*in\b/i,
  /\blogin required\b/i,
  /\bsign in required\b/i,
];

const JAVASCRIPT_ONLY_PATTERNS = [
  /enable javascript/i,
  /requires javascript/i,
  /javascript is disabled/i,
  /you need javascript/i,
];

export interface PreparedSourceSnapshot {
  text: string;
  contentDigest: `sha256:${string}`;
  originalTextCodeUnits: number;
  preparedTextCodeUnits: number;
  fetchedAt: string;
  truncated: boolean;
}

function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

export function normalizeReadableWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export function normalizePreparedText(value: string): string {
  const lines = value
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[^\S\n]+/g, ' ').trim());
  const normalized: string[] = [];
  let pendingBlankCount = 0;
  let previousNonEmpty: string | undefined;

  for (const line of lines) {
    if (!line) {
      pendingBlankCount = Math.min(2, pendingBlankCount + 1);
      continue;
    }

    if (line === previousNonEmpty) {
      pendingBlankCount = 0;
      continue;
    }
    if (normalized.length > 0) {
      normalized.push(...Array.from({ length: pendingBlankCount }, () => ''));
    }
    normalized.push(line);
    previousNonEmpty = line;
    pendingBlankCount = 0;
  }

  return normalized.join('\n').trim();
}

export function extractTitle(html: string): string | null {
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!match) return null;
  const title = normalizeReadableWhitespace(decodeHtmlEntities(match[1]));
  return title || null;
}

export function extractReadableText(html: string): string {
  if (!html) return '';

  let text = html;
  text = text.replace(/<script[\s\S]*?<\/script>/gi, ' ');
  text = text.replace(/<style[\s\S]*?<\/style>/gi, ' ');
  text = text.replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ');
  text = text.replace(/<template[\s\S]*?<\/template>/gi, ' ');
  text = text.replace(/<svg[\s\S]*?<\/svg>/gi, ' ');
  text = text.replace(/<nav[\s\S]*?<\/nav>/gi, ' ');
  text = text.replace(/<header[\s\S]*?<\/header>/gi, ' ');
  text = text.replace(/<footer[\s\S]*?<\/footer>/gi, ' ');
  text = text.replace(/<aside[\s\S]*?<\/aside>/gi, ' ');
  text = text.replace(/<h([1-6])\b[^>]*>/gi, (_match, level: string) => `\n\n${'#'.repeat(Number(level))} `);
  text = text.replace(/<\/h[1-6]>/gi, '\n\n');
  text = text.replace(/<li\b[^>]*>/gi, '\n- ');
  text = text.replace(/<\/li>/gi, '\n');
  text = text.replace(/<(?:p|blockquote|tr|pre)\b[^>]*>/gi, '\n\n');
  text = text.replace(/<\/(?:p|blockquote|tr|pre)>/gi, '\n\n');
  text = text.replace(/<(?:td|th)\b[^>]*>/gi, ' | ');
  text = text.replace(/<\/(?:td|th)>/gi, ' ');
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/?(?:div|section|article|main|ul|ol|table|thead|tbody|tfoot|code)\b[^>]*>/gi, '\n');
  text = text.replace(/<[^>]+>/g, ' ');

  return normalizePreparedText(decodeHtmlEntities(text));
}

export function truncatePreparedText(
  text: string,
  maxCodeUnits = PREPARED_SOURCE_MAX_CODE_UNITS,
): { text: string; truncated: boolean } {
  if (text.length <= maxCodeUnits) {
    return { text, truncated: false };
  }

  const prefixLimit = Math.max(0, maxCodeUnits - PREPARED_SOURCE_TRUNCATION_NOTICE.length);
  let prefix = text.slice(0, prefixLimit);
  const finalCodeUnit = prefix.charCodeAt(prefix.length - 1);
  if (finalCodeUnit >= 0xd800 && finalCodeUnit <= 0xdbff) {
    prefix = prefix.slice(0, -1);
  }

  return {
    text: `${prefix.trimEnd()}${PREPARED_SOURCE_TRUNCATION_NOTICE}`,
    truncated: true,
  };
}

function usefulCharacterCount(text: string): number {
  return normalizeReadableWhitespace(text).replace(/\s/g, '').length;
}

function usefulWordCount(text: string): number {
  return normalizeReadableWhitespace(text).match(/[A-Za-z0-9]+(?:[-'][A-Za-z0-9]+)?/g)?.length ?? 0;
}

export function hasEnoughUsefulText(text: string): boolean {
  return usefulCharacterCount(text) >= MIN_USEFUL_TEXT_CHARS
    && usefulWordCount(text) >= MIN_USEFUL_WORDS;
}

export function classifyReadableTextFailure(
  text: string,
  sourceHtml = text,
): ReadableTextFailureReason | null {
  const normalizedText = normalizeReadableWhitespace(text);
  const normalizedHtml = normalizeReadableWhitespace(sourceHtml);

  const enoughText = hasEnoughUsefulText(normalizedText);
  const hasStrongBlockedSignal = STRONG_BLOCKED_PATTERNS.some((pattern) => pattern.test(normalizedText));
  const hasWeakLoginSignal = WEAK_LOGIN_PATTERNS.some((pattern) => pattern.test(normalizedText));

  if (!enoughText && (hasStrongBlockedSignal || hasWeakLoginSignal)) {
    return 'blocked';
  }

  if (
    JAVASCRIPT_ONLY_PATTERNS.some((pattern) => pattern.test(normalizedText) || pattern.test(normalizedHtml))
    || (!normalizedText && /<script\b/i.test(sourceHtml) && /id=["'](?:root|app)["']/i.test(sourceHtml))
  ) {
    return 'needs-browser-rendering';
  }

  return enoughText ? null : 'too-little-readable-text';
}
