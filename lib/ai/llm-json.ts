export type LlmJsonRepair =
  | 'markdown-fence'
  | 'balanced-object'
  | 'balanced-array'
  | 'trailing-commas'
  | 'stringified-json';

export type LlmJsonParseResult<T> =
  | {
      ok: true;
      value: T;
      candidate: string;
      repairs: LlmJsonRepair[];
    }
  | {
      ok: false;
      error: Error;
      candidate: string;
      repairs: LlmJsonRepair[];
      /**
       * Set only by parseLlmJsonArray when the content was confirmed-valid JSON
       * (JSON.parse succeeded) whose top-level value simply wasn't an array —
       * i.e. a "wrong container" response rather than malformed/unparsable JSON.
       * parseLlmJsonObject never sets this field.
       */
      wrongContainer?: boolean;
    };

const MAX_STRINGIFIED_JSON_DEPTH = 2;

function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isJsonArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function trimBom(value: string): string {
  return value.replace(/^\uFEFF/, '').trim();
}

function stripMarkdownFence(value: string): { value: string; changed: boolean } {
  const match = value.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (!match) {
    return { value, changed: false };
  }

  return { value: match[1].trim(), changed: true };
}

function removeTrailingCommas(value: string): { value: string; changed: boolean } {
  let result = '';
  let inString = false;
  let escaped = false;
  let changed = false;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];

    if (inString) {
      result += char;
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      result += char;
      continue;
    }

    if (char === ',') {
      let lookahead = index + 1;
      while (lookahead < value.length && /\s/.test(value[lookahead])) {
        lookahead += 1;
      }
      if (value[lookahead] === '}' || value[lookahead] === ']') {
        changed = true;
        continue;
      }
    }

    result += char;
  }

  return { value: result, changed };
}

function firstBalancedObject(value: string): string | null {
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }

    if (char === '{') {
      if (depth === 0) {
        start = index;
      }
      depth += 1;
      continue;
    }

    if (char === '}') {
      if (depth === 0) {
        continue;
      }
      depth -= 1;
      if (depth === 0 && start >= 0) {
        return value.slice(start, index + 1);
      }
    }
  }

  return null;
}

function firstBalancedArray(value: string): string | null {
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }

    if (char === '[') {
      if (depth === 0) {
        start = index;
      }
      depth += 1;
      continue;
    }

    if (char === ']') {
      if (depth === 0) {
        continue;
      }
      depth -= 1;
      if (depth === 0 && start >= 0) {
        return value.slice(start, index + 1);
      }
    }
  }

  return null;
}

function firstJsonContainerKind(value: string): 'object' | 'array' | null {
  let inString = false;
  let escaped = false;

  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }

    if (char === '{') {
      return 'object';
    }

    if (char === '[') {
      return 'array';
    }
  }

  return null;
}

function tryParseObject<T>(candidate: string): LlmJsonParseResult<T> {
  try {
    const parsed = JSON.parse(candidate) as unknown;
    if (!isJsonObject(parsed)) {
      return {
        ok: false,
        error: new Error('Expected a JSON object response.'),
        candidate,
        repairs: [],
      };
    }
    return {
      ok: true,
      value: parsed as T,
      candidate,
      repairs: [],
    };
  } catch (error) {
    return {
      ok: false,
      error: normalizeError(error),
      candidate,
      repairs: [],
    };
  }
}

function isValidJsonNonStringNonObject(candidate: string): boolean {
  try {
    const parsed = JSON.parse(candidate) as unknown;
    return typeof parsed !== 'string' && !isJsonObject(parsed);
  } catch {
    return false;
  }
}

function tryParseArray<T>(candidate: string): LlmJsonParseResult<T> {
  try {
    const parsed = JSON.parse(candidate) as unknown;
    if (!isJsonArray(parsed)) {
      return {
        ok: false,
        error: new Error('Expected a JSON array response.'),
        candidate,
        repairs: [],
        wrongContainer: true,
      };
    }
    return {
      ok: true,
      value: parsed as T,
      candidate,
      repairs: [],
    };
  } catch (error) {
    return {
      ok: false,
      error: normalizeError(error),
      candidate,
      repairs: [],
    };
  }
}

function isValidJsonNonStringNonArray(candidate: string): boolean {
  try {
    const parsed = JSON.parse(candidate) as unknown;
    return typeof parsed !== 'string' && !isJsonArray(parsed);
  } catch {
    return false;
  }
}

function withRepairs<T>(
  result: LlmJsonParseResult<T>,
  repairs: LlmJsonRepair[],
): LlmJsonParseResult<T> {
  return { ...result, repairs };
}

export function parseLlmJsonObject<T = Record<string, unknown>>(
  raw: string,
): LlmJsonParseResult<T> {
  return parseLlmJsonObjectAtDepth<T>(raw, 0);
}

function parseLlmJsonObjectAtDepth<T>(
  raw: string,
  depth: number,
): LlmJsonParseResult<T> {
  const base = trimBom(raw);
  let lastFailure = tryParseObject<T>(base);
  if (lastFailure.ok) {
    return lastFailure;
  }
  if (isValidJsonNonStringNonObject(base)) {
    return lastFailure;
  }

  const fenced = stripMarkdownFence(base);
  const fenceRepairs: LlmJsonRepair[] = fenced.changed ? ['markdown-fence'] : [];
  if (fenced.changed) {
    const parsed = tryParseObject<T>(fenced.value);
    if (parsed.ok) {
      return withRepairs(parsed, fenceRepairs);
    }
    lastFailure = withRepairs(parsed, fenceRepairs);
    if (isValidJsonNonStringNonObject(fenced.value)) {
      return lastFailure;
    }
  }

  if (firstJsonContainerKind(fenced.value) === 'array') {
    return withRepairs({
      ok: false,
      error: new Error('Expected a JSON object response.'),
      candidate: fenced.value,
      repairs: [],
    }, fenceRepairs);
  }

  const balanced = firstBalancedObject(fenced.value);
  const balancedCandidate = balanced ?? fenced.value;
  const didExtractObject = balanced !== null && balanced !== fenced.value;
  const balancedRepairs: LlmJsonRepair[] = didExtractObject
    ? [...fenceRepairs, 'balanced-object']
    : fenceRepairs;
  if (balanced !== null) {
    const parsed = tryParseObject<T>(balancedCandidate);
    if (parsed.ok) {
      return withRepairs(parsed, balancedRepairs);
    }
    lastFailure = withRepairs(parsed, balancedRepairs);
  }

  const commaFixed = removeTrailingCommas(balancedCandidate);
  if (commaFixed.changed) {
    const repairs: LlmJsonRepair[] = [...balancedRepairs, 'trailing-commas'];
    const parsed = tryParseObject<T>(commaFixed.value);
    if (parsed.ok) {
      return withRepairs(parsed, repairs);
    }
    lastFailure = withRepairs(parsed, repairs);
  }

  const stringCandidate = commaFixed.changed ? commaFixed.value : balancedCandidate;
  const stringRepairs = commaFixed.changed
    ? ([...balancedRepairs, 'trailing-commas'] as LlmJsonRepair[])
    : balancedRepairs;

  try {
    const parsed = JSON.parse(stringCandidate) as unknown;
    if (typeof parsed === 'string') {
      const repairs: LlmJsonRepair[] = [...stringRepairs, 'stringified-json'];
      if (depth >= MAX_STRINGIFIED_JSON_DEPTH) {
        lastFailure = {
          ok: false,
          error: new Error('Exceeded JSON string repair depth.'),
          candidate: stringCandidate,
          repairs,
        };
        return lastFailure;
      }

      const nested = parseLlmJsonObjectAtDepth<T>(parsed, depth + 1);
      if (nested.ok) {
        return {
          ...nested,
          repairs: [...repairs, ...nested.repairs],
        };
      }
      lastFailure = {
        ...nested,
        repairs: [...repairs, ...nested.repairs],
      };
    }
  } catch {
    // Keep the most specific parse failure already collected above.
  }

  return lastFailure;
}

export function parseLlmJsonArray<T = unknown[]>(
  raw: string,
): LlmJsonParseResult<T> {
  return parseLlmJsonArrayAtDepth<T>(raw, 0);
}

function parseLlmJsonArrayAtDepth<T>(
  raw: string,
  depth: number,
): LlmJsonParseResult<T> {
  const base = trimBom(raw);
  let lastFailure = tryParseArray<T>(base);
  if (lastFailure.ok) {
    return lastFailure;
  }
  if (isValidJsonNonStringNonArray(base)) {
    return lastFailure;
  }

  const fenced = stripMarkdownFence(base);
  const fenceRepairs: LlmJsonRepair[] = fenced.changed ? ['markdown-fence'] : [];
  if (fenced.changed) {
    const parsed = tryParseArray<T>(fenced.value);
    if (parsed.ok) {
      return withRepairs(parsed, fenceRepairs);
    }
    lastFailure = withRepairs(parsed, fenceRepairs);
    if (isValidJsonNonStringNonArray(fenced.value)) {
      return lastFailure;
    }
  }

  if (firstJsonContainerKind(fenced.value) === 'object') {
    return withRepairs({
      ok: false,
      error: new Error('Expected a JSON array response.'),
      candidate: fenced.value,
      repairs: [],
    }, fenceRepairs);
  }

  const balanced = firstBalancedArray(fenced.value);
  const balancedCandidate = balanced ?? fenced.value;
  const didExtractArray = balanced !== null && balanced !== fenced.value;
  const balancedRepairs: LlmJsonRepair[] = didExtractArray
    ? [...fenceRepairs, 'balanced-array']
    : fenceRepairs;
  if (balanced !== null) {
    const parsed = tryParseArray<T>(balancedCandidate);
    if (parsed.ok) {
      return withRepairs(parsed, balancedRepairs);
    }
    lastFailure = withRepairs(parsed, balancedRepairs);
  }

  const commaFixed = removeTrailingCommas(balancedCandidate);
  if (commaFixed.changed) {
    const repairs: LlmJsonRepair[] = [...balancedRepairs, 'trailing-commas'];
    const parsed = tryParseArray<T>(commaFixed.value);
    if (parsed.ok) {
      return withRepairs(parsed, repairs);
    }
    lastFailure = withRepairs(parsed, repairs);
  }

  const stringCandidate = commaFixed.changed ? commaFixed.value : balancedCandidate;
  const stringRepairs = commaFixed.changed
    ? ([...balancedRepairs, 'trailing-commas'] as LlmJsonRepair[])
    : balancedRepairs;

  try {
    const parsed = JSON.parse(stringCandidate) as unknown;
    if (typeof parsed === 'string') {
      const repairs: LlmJsonRepair[] = [...stringRepairs, 'stringified-json'];
      if (depth >= MAX_STRINGIFIED_JSON_DEPTH) {
        lastFailure = {
          ok: false,
          error: new Error('Exceeded JSON string repair depth.'),
          candidate: stringCandidate,
          repairs,
        };
        return lastFailure;
      }

      const nested = parseLlmJsonArrayAtDepth<T>(parsed, depth + 1);
      if (nested.ok) {
        return {
          ...nested,
          repairs: [...repairs, ...nested.repairs],
        };
      }
      lastFailure = {
        ...nested,
        repairs: [...repairs, ...nested.repairs],
      };
    }
  } catch {
    // Keep the most specific parse failure already collected above.
  }

  return lastFailure;
}
