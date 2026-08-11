import { describe, expect, it } from 'vitest';
import { parseLlmJsonArray, parseLlmJsonObject } from '../json.js';

describe('safe LLM JSON parsing', () => {
  it.each([
    ['object', '{"subject":"Caching"}', []],
    ['fenced object', '```json\n{"subject":"Caching"}\n```', ['markdown-fence']],
    ['prose object', 'Plan:\n{"subject":"Caching"}\nThanks.', ['balanced-object']],
    ['object with trailing comma', '{"items":["fresh",],}', ['trailing-commas']],
  ])('repairs a %s only through bounded safe transformations', (_label, raw, repairs) => {
    const result = parseLlmJsonObject(raw);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.repairs).toEqual(repairs);
    }
  });

  it('unwraps one stringified object but bounds nested repair depth', () => {
    expect(parseLlmJsonObject(JSON.stringify('{"subject":"Caching"}')).ok).toBe(true);
    expect(parseLlmJsonObject(JSON.stringify(JSON.stringify(JSON.stringify('{"subject":"Caching"}')))).ok)
      .toBe(false);
  });

  it('does not reinterpret an object as an array or unsafe pseudo JSON', () => {
    const object = parseLlmJsonArray('{"subject":"Caching"}');

    expect(object.ok).toBe(false);
    if (!object.ok) {
      expect(object.wrongContainer).toBe(true);
    }
    expect(parseLlmJsonObject("{'subject':'Caching'}").ok).toBe(false);
  });

  it('repairs a fenced array while retaining its container type', () => {
    const result = parseLlmJsonArray('```Json\n[{"subject":"Caching"},]\n```');

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value).toEqual([{ subject: 'Caching' }]);
      expect(result.repairs).toEqual(['markdown-fence', 'trailing-commas']);
    }
  });
});
