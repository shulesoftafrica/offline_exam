import { describe, expect, it } from 'vitest';
import { parseMatching, serializeMatching } from './QuestionView';

describe('matching answers', () => {
  it('round-trips in item order, numerically, and drops empties', () => {
    const text = serializeMatching({ '10': 'A', '2': 'B', '1': 'C' });
    expect(text).toBe('{"1":"C","2":"B","10":"A"}');
    expect(parseMatching(text)).toEqual({ '1': 'C', '2': 'B', '10': 'A' });
  });

  it('stores nothing when nothing is matched, and survives garbage', () => {
    expect(serializeMatching({})).toBe('');
    expect(parseMatching('')).toEqual({});
    expect(parseMatching('not json')).toEqual({});
    expect(parseMatching('["A"]')).toEqual({});
    expect(parseMatching('{"1":"","2":"B"}')).toEqual({ '2': 'B' });
  });
});
