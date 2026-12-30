import {
  EngineError,
  matchesText,
  type LocatorExpression,
  type SemanticNode,
  type SemanticQuery,
  type TextPattern,
} from '@e2e-dev/core/engine';
import type { ProjectedNode } from './nodes.ts';
import type { MobilePlatform } from './options.ts';
import { compileSelector } from './selector.ts';

const NON_SINGLE_SPACE_WS = /\s\s|[^\S ]/u;

function normalizeText(text: string): string {
  if (text.length === 0) return '';
  if (!NON_SINGLE_SPACE_WS.test(text)) {
    return text.charCodeAt(0) > 32 && text.charCodeAt(text.length - 1) > 32 ? text : text.trim();
  }
  return text.replace(/\s+/gu, ' ').trim();
}

function compileTextMatcher(pattern: TextPattern): (actual: string) => boolean {
  if (pattern.kind === 'regexp') {
    return (actual) => matchesText(actual, pattern);
  }
  if (!pattern.exact) {
    const needle = normalizeText(pattern.value).toLowerCase();
    return (actual) => normalizeText(actual).toLowerCase().includes(needle);
  }
  const expected = normalizeText(pattern.value);
  return (actual) => normalizeText(actual) === expected;
}

interface SubtreeIndex {
  readonly ends: Int32Array;
  readonly positions: ReadonlyMap<ProjectedNode, number>;
}

const subtreeIndices = new WeakMap<readonly ProjectedNode[], SubtreeIndex>();

function subtreeIndexOf(index: readonly ProjectedNode[]): SubtreeIndex {
  const cached = subtreeIndices.get(index);
  if (cached !== undefined) return cached;
  const count = index.length;
  const ends = new Int32Array(count);
  const positions = new Map<ProjectedNode, number>();
  const stack: number[] = [];
  for (let i = 0; i < count; i += 1) {
    const entry = index[i]!;
    positions.set(entry, i);
    const parent = entry.parent;
    while (stack.length > 0 && index[stack[stack.length - 1]!] !== parent) {
      ends[stack.pop()!] = i;
    }
    stack.push(i);
  }
  while (stack.length > 0) ends[stack.pop()!] = count;
  const built: SubtreeIndex = { ends, positions };
  subtreeIndices.set(index, built);
  return built;
}

interface Range {
  readonly start: number;
  readonly end: number;
}

function descendantRangesOf(ancestors: readonly ProjectedNode[], tree: SubtreeIndex): Range[] {
  const ranges: Range[] = [];
  for (let i = 0; i < ancestors.length; i += 1) {
    const pos = tree.positions.get(ancestors[i]!);
    if (pos === undefined) continue;
    const start = pos + 1;
    const end = tree.ends[pos]!;
    if (start < end) ranges.push({ start, end });
  }
  if (ranges.length <= 1) return ranges;
  const merged: Range[] = [];
  let current = ranges[0]!;
  for (let i = 1; i < ranges.length; i += 1) {
    const next = ranges[i]!;
    if (next.start <= current.end) {
      if (next.end > current.end) current = { start: current.start, end: next.end };
    } else {
      merged.push(current);
      current = next;
    }
  }
  merged.push(current);
  return merged;
}

export function resolveExpression(
  expression: LocatorExpression,
  index: readonly ProjectedNode[],
  platform: MobilePlatform,
): ProjectedNode[] {
  const tree = subtreeIndexOf(index);
  return resolve(expression, index, tree, 0, index.length, platform);
}

function resolve(
  expression: LocatorExpression,
  index: readonly ProjectedNode[],
  tree: SubtreeIndex,
  start: number,
  end: number,
  platform: MobilePlatform,
): ProjectedNode[] {
  switch (expression.kind) {
    case 'union': {
      const left = resolve(expression.left, index, tree, start, end, platform);
      const right = resolve(expression.right, index, tree, start, end, platform);
      if (left.length === 0) return right;
      if (right.length === 0) return left;
      const matches = new Set([...left, ...right]);
      const out: ProjectedNode[] = [];
      for (let i = start; i < end; i += 1) {
        const entry = index[i]!;
        if (matches.has(entry)) out.push(entry);
      }
      return out;
    }
    case 'query': {
      const ranges: readonly Range[] =
        expression.scope === undefined
          ? [{ start, end }]
          : descendantRangesOf(resolve(expression.scope, index, tree, start, end, platform), tree);
      if (ranges.length === 0) return [];
      const matches = collectMatches(ranges, index, compileQueryMatcher(expression.query, false));
      const resolved =
        matches.length === 0 && platform === 'android' && expression.query.kind === 'testId'
          ? collectMatches(ranges, index, compileQueryMatcher(expression.query, true))
          : matches;
      return ECHOED_QUERY_KINDS.has(expression.query.kind) ? innermostOnly(resolved, tree) : resolved;
    }
    case 'filter': {
      const source = resolve(expression.source, index, tree, start, end, platform);
      if (source.length === 0) return [];
      const hasText = expression.hasText === undefined ? undefined : compileTextMatcher(expression.hasText);
      const hasNotText = expression.hasNotText === undefined ? undefined : compileTextMatcher(expression.hasNotText);
      const has = expression.has;
      const hasNot = expression.hasNot;
      const out: ProjectedNode[] = [];
      for (let i = 0; i < source.length; i += 1) {
        const entry = source[i]!;
        const pos = tree.positions.get(entry);
        if (pos === undefined) continue;
        const subStart = pos + 1;
        const subEnd = Math.min(end, tree.ends[pos]!);
        if (hasText !== undefined && !subtreeHasText(entry, index, subStart, subEnd, hasText)) continue;
        if (hasNotText !== undefined && subtreeHasText(entry, index, subStart, subEnd, hasNotText)) continue;
        if (has !== undefined && resolve(has, index, tree, subStart, subEnd, platform).length === 0) continue;
        if (hasNot !== undefined && resolve(hasNot, index, tree, subStart, subEnd, platform).length > 0) continue;
        out.push(entry);
      }
      return out;
    }
    case 'index': {
      const source = resolve(expression.source, index, tree, start, end, platform);
      const { index: position } = expression;
      const edge = position === 'first' ? 0 : source.length - 1;
      const picked = source[typeof position === 'number' ? position : edge];
      return picked === undefined ? [] : [picked];
    }
    case 'custom': {
      if (expression.type !== 'selector' || typeof expression.value !== 'string' || expression.source !== undefined) {
        throw new EngineError('UNSUPPORTED_CAPABILITY', `a device surface resolves agent-device selectors only, not a custom "${expression.type}" node`, {
          retryable: false,
        });
      }
      const matcher = compileSelector(expression.value, platform);
      if (expression.scope === undefined) {
        return matcher(start === 0 && end === index.length ? index : index.slice(start, end));
      }
      const ranges = descendantRangesOf(resolve(expression.scope, index, tree, start, end, platform), tree);
      const candidates: ProjectedNode[] = [];
      for (let r = 0; r < ranges.length; r += 1) {
        const range = ranges[r]!;
        for (let i = range.start; i < range.end; i += 1) candidates.push(index[i]!);
      }
      return matcher(candidates);
    }
  }
}

function collectMatches(
  ranges: readonly Range[],
  index: readonly ProjectedNode[],
  matchesQuery: (entry: ProjectedNode) => boolean,
): ProjectedNode[] {
  const out: ProjectedNode[] = [];
  for (let r = 0; r < ranges.length; r += 1) {
    const range = ranges[r]!;
    for (let i = range.start; i < range.end; i += 1) {
      const entry = index[i]!;
      if (matchesQuery(entry)) out.push(entry);
    }
  }
  return out;
}

const ANDROID_RESOURCE_ID = /^([A-Za-z][\w.]*):id\/(.+)$/;

const ECHOED_QUERY_KINDS: ReadonlySet<SemanticQuery['kind']> = new Set(['text', 'label']);

function innermostOnly(matches: readonly ProjectedNode[], tree: SubtreeIndex): ProjectedNode[] {
  if (matches.length <= 1) return [...matches];
  const out: ProjectedNode[] = [];
  for (let i = 0; i < matches.length; i += 1) {
    const entry = matches[i]!;
    const next = matches[i + 1];
    if (next === undefined) {
      out.push(entry);
      continue;
    }
    const pos = tree.positions.get(entry);
    const nextPos = tree.positions.get(next);
    if (pos === undefined || nextPos === undefined || nextPos >= tree.ends[pos]!) out.push(entry);
  }
  return out;
}

function nodeMatchesText(node: SemanticNode, matches: (text: string) => boolean): boolean {
  return (
    (node.name !== undefined && matches(node.name)) ||
    (node.text !== undefined && matches(node.text)) ||
    (node.value !== undefined && matches(node.value))
  );
}

function subtreeHasText(
  entry: ProjectedNode,
  index: readonly ProjectedNode[],
  subStart: number,
  subEnd: number,
  matches: (text: string) => boolean,
): boolean {
  if (nodeMatchesText(entry.node, matches)) return true;
  for (let i = subStart; i < subEnd; i += 1) {
    if (nodeMatchesText(index[i]!.node, matches)) return true;
  }
  return false;
}

const STATE_KEYS = ['checked', 'disabled', 'selected', 'expanded', 'pressed'] as const;

function roleState(node: SemanticNode, key: (typeof STATE_KEYS)[number]): boolean | undefined {
  return key === 'expanded' ? node.states?.expanded : (node.states?.[key] ?? false);
}

function compileQueryMatcher(query: SemanticQuery, withoutPackage: boolean): (entry: ProjectedNode) => boolean {
  const onlyVisible = query.visible === true;
  switch (query.kind) {
    case 'role': {
      if (query.value.kind !== 'string') {
        return () => {
          throw new EngineError('ENGINE_FAILURE', 'role query value must be a string', { retryable: false });
        };
      }
      const wantedRole = query.value.value;
      const nameMatcher = query.name === undefined ? undefined : compileTextMatcher(query.name);
      const wanted = query.states;
      const stateChecks: (readonly [(typeof STATE_KEYS)[number], boolean])[] = [];
      if (wanted !== undefined) {
        for (const key of STATE_KEYS) {
          const expected = wanted[key];
          if (expected !== undefined) stateChecks.push([key, expected]);
        }
      }
      const wantedLevel = query.level;
      return (entry) => {
        const node = entry.node;
        if ((node.role ?? '') !== wantedRole) return false;
        if (node.states?.hidden === true) return false;
        if (nameMatcher !== undefined && !nameMatcher(node.name ?? '')) return false;
        for (let i = 0; i < stateChecks.length; i += 1) {
          const [key, expected] = stateChecks[i]!;
          if (roleState(node, key) !== expected || (key === 'checked' && node.states?.checked === undefined && entry.raw.checked === 'mixed')) return false;
        }
        return wantedLevel === undefined || node.level === wantedLevel;
      };
    }
    case 'label': {
      const matcher = compileTextMatcher(query.value);
      return (entry) => {
        const node = entry.node;
        if (onlyVisible && node.states?.hidden === true) return false;
        return node.name !== undefined && matcher(node.name);
      };
    }
    case 'placeholder': {
      const matcher = compileTextMatcher(query.value);
      return (entry) => {
        const node = entry.node;
        if (onlyVisible && node.states?.hidden === true) return false;
        const placeholder = node.attributes?.['placeholder'];
        return placeholder !== undefined && matcher(placeholder);
      };
    }
    case 'text': {
      const matcher = compileTextMatcher(query.value);
      return (entry) => {
        const node = entry.node;
        if (onlyVisible && node.states?.hidden === true) return false;
        const shown = shownText(node);
        return shown !== undefined && matcher(shown);
      };
    }
    case 'displayValue': {
      const matcher = compileTextMatcher(query.value);
      return (entry) => {
        const node = entry.node;
        if (onlyVisible && node.states?.hidden === true) return false;
        return node.value !== undefined && matcher(node.value);
      };
    }
    case 'testId': {
      const matcher = compileTextMatcher(query.value);
      if (withoutPackage) {
        return (entry) => {
          const node = entry.node;
          if (onlyVisible && node.states?.hidden === true) return false;
          if (node.testId === undefined) return false;
          const match = ANDROID_RESOURCE_ID.exec(node.testId);
          return match !== null && match[1] !== 'android' && match[2] !== undefined && matcher(match[2]);
        };
      }
      return (entry) => {
        const node = entry.node;
        if (onlyVisible && node.states?.hidden === true) return false;
        return node.testId !== undefined && matcher(node.testId);
      };
    }
  }
}

const NON_WHITESPACE = /\S/u;

function shownText(node: Pick<SemanticNode, 'name' | 'text'>): string | undefined {
  return node.text !== undefined && NON_WHITESPACE.test(node.text) ? node.text : node.name;
}
