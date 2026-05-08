export const MIN_USEFUL_TEXT_CHARS = 500;
export const MIN_USEFUL_WORDS = 75;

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
  text = text.replace(/<nav[\s\S]*?<\/nav>/gi, ' ');
  text = text.replace(/<header[\s\S]*?<\/header>/gi, ' ');
  text = text.replace(/<footer[\s\S]*?<\/footer>/gi, ' ');
  text = text.replace(/<aside[\s\S]*?<\/aside>/gi, ' ');
  text = text.replace(/<[^>]+>/g, ' ');

  return normalizeReadableWhitespace(decodeHtmlEntities(text));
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
