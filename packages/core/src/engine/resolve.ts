import { compileTextMatcher } from '../internal/text.ts';
import {
  EngineError,
  type CustomLocatorExpression,
  type LocatorExpression,
  type SemanticNode,
  type SemanticQuery,
} from './contract.ts';

export interface ResolveExpressionOptions {
  /**
   * Answers a `custom` expression, the engine's own kind of node (a
   * platform selector, say): the nodes it addresses among `candidates`, in
   * document order. `candidates` are the descendants of what the node's
   * `scope` matches, or the whole range without one; `resolve` resolves
   * another expression (the node's `source`, say) over the same candidates,
   * within each scope match on its own, merged in document order.
   * Without it a custom node is `UNSUPPORTED_CAPABILITY`, since a semantic
   * tree knows no engine's own kinds.
   */
  readonly custom?: (
    expression: CustomLocatorExpression,
    candidates: readonly SemanticNode[],
    resolve: (expression: LocatorExpression) => readonly SemanticNode[],
  ) => readonly SemanticNode[];
  /**
   * What a `text` query reads. `'nameOrText'`, the default, matches what a
   * node shows (`shownText`): its text, or its name when it has no text of its
   * own, for a tree that keeps what a node says in its name (a device's).
   * `'text'` matches the text alone, as a browser's text
   * query does, for a tree that carries every element's text: a field named
   * by its label is then no second match for the label's words, and a text
   * query scoped to an element whose own text matches answers with that
   * element. A `filter`'s
   * `hasText` reads the name, the text, and the value either way.
   */
  readonly textQuery?: 'nameOrText' | 'text';
  /**
   * Whether a node is out of the accessibility tree, as one under
   * `aria-hidden` is on the web though it may render. A role query leaves
   * such a node out in addition to nodes with `states.hidden === true`; every
   * other kind still answers with it.
   */
  readonly offTree?: (node: SemanticNode) => boolean;
  /**
   * Full accessibility-tree hidden predicate for role queries. When set, a
   * role query reads hidden from this instead of `states.hidden`, so a
   * browser's accessibility tree keeps a node with no box (an empty element,
   * an option of a closed select) while still skipping `aria-hidden` and
   * CSS-hidden nodes. Every other kind still answers with such a node, and
   * `visible` reads `states.hidden` either way.
   */
  readonly roleHidden?: (node: SemanticNode) => boolean;
  /**
   * Whether a node's `checked` or `pressed` state is mixed, as an
   * indeterminate checkbox's is on the web. A role query that requires
   * either state matches a mixed node with neither `true` nor `false`, as a
   * browser's role selector does. Without it every node reads as its boolean
   * state.
   */
  readonly mixed?: (node: SemanticNode) => boolean;
  /**
   * Returns the labels for a node, or `undefined` when it has none. On the
   * web, those labels come from each `aria-labelledby` target, else
   * `aria-label`, else each associated `<label>`. When set, a `label` query
   * matches those labels instead of `name`, so a button named by its own text
   * doesn't match, and returns every match instead of only the innermost one.
   * When omitted, a `label` query matches `name`, which on a device or desktop
   * app is the accessibility label.
   */
  readonly labels?: (node: SemanticNode) => readonly string[] | undefined;
}

const NON_WHITESPACE = /\S/u;

export function shownText(node: Pick<SemanticNode, 'name' | 'text'>): string | undefined {
  return node.text !== undefined && NON_WHITESPACE.test(node.text) ? node.text : node.name;
}

function directSubtreeHasText(node: SemanticNode, matches: (text: string) => boolean): boolean {
  if (node.name !== undefined && matches(node.name)) return true;
  if (node.text !== undefined && matches(node.text)) return true;
  if (node.value !== undefined && matches(node.value)) return true;
  const children = node.children;
  if (children === undefined) return false;
  for (let i = 0; i < children.length; i += 1) {
    if (directSubtreeHasText(children[i]!, matches)) return true;
  }
  return false;
}

function directDescendantsMatch(node: SemanticNode, matchesQuery: (candidate: SemanticNode) => boolean): boolean {
  const children = node.children;
  if (children === undefined) return false;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i]!;
    if (matchesQuery(child) || directDescendantsMatch(child, matchesQuery)) return true;
  }
  return false;
}

function canWalkFilterDirectly(expression: Extract<LocatorExpression, { kind: 'filter' }>): boolean {
  if (expression.source.kind !== 'query' || expression.source.scope !== undefined) return false;
  if (expression.has !== undefined && (expression.has.kind !== 'query' || expression.has.scope !== undefined)) return false;
  if (expression.hasNot !== undefined && (expression.hasNot.kind !== 'query' || expression.hasNot.scope !== undefined)) return false;
  return true;
}

function filterTreeDirectly(
  expression: Extract<LocatorExpression, { kind: 'filter' }>,
  roots: readonly SemanticNode[],
  options: ResolveExpressionOptions,
  firstOnly: boolean,
): SemanticNode[] {
  const sourceQuery = (expression.source as Extract<LocatorExpression, { kind: 'query' }>).query;
  const { matchesQuery, innermost } = compileQueryMatcher(sourceQuery, options);
  const hasText = expression.hasText === undefined ? undefined : compileTextMatcher(expression.hasText);
  const hasNotText = expression.hasNotText === undefined ? undefined : compileTextMatcher(expression.hasNotText);
  const hasQuery =
    expression.has === undefined
      ? undefined
      : compileQueryMatcher((expression.has as Extract<LocatorExpression, { kind: 'query' }>).query, options).matchesQuery;
  const hasNotQuery =
    expression.hasNot === undefined
      ? undefined
      : compileQueryMatcher((expression.hasNot as Extract<LocatorExpression, { kind: 'query' }>).query, options).matchesQuery;
  const passes = (node: SemanticNode): boolean => {
    if (hasText !== undefined && !directSubtreeHasText(node, hasText)) return false;
    if (hasNotText !== undefined && directSubtreeHasText(node, hasNotText)) return false;
    if (hasQuery !== undefined && !directDescendantsMatch(node, hasQuery)) return false;
    if (hasNotQuery !== undefined && directDescendantsMatch(node, hasNotQuery)) return false;
    return true;
  };
  if (innermost) {
    const candidates = queryTree(sourceQuery, roots, options);
    const out: SemanticNode[] = [];
    for (let i = 0; i < candidates.length; i += 1) {
      const node = candidates[i]!;
      if (!passes(node)) continue;
      if (firstOnly) return [node];
      out.push(node);
    }
    return out;
  }
  const matches: SemanticNode[] = [];
  const walk = (node: SemanticNode): boolean => {
    if (matchesQuery(node) && passes(node)) {
      matches.push(node);
      if (firstOnly) return true;
    }
    const children = node.children;
    if (children !== undefined) {
      for (let i = 0; i < children.length; i += 1) {
        if (walk(children[i]!)) return true;
      }
    }
    return false;
  };
  for (let i = 0; i < roots.length; i += 1) {
    if (walk(roots[i]!)) break;
  }
  return matches;
}

/**
 * Resolves one expression to the nodes it currently matches, in document
 * order. `nodes` are the tree's top-level nodes (an observation root's
 * children, or the root itself); every node under them is a candidate.
 *
 * Query kinds: `role` compares the role exactly, then the name, the requested
 * states, and the heading level, and never matches a hidden node (read from
 * `roleHidden` when given, or `states.hidden` otherwise, with `offTree`
 * additive in either case); `label`
 * matches the name and `text` what the node shows (`shownText`, or the text
 * alone with `textQuery: 'text'`), and both answer with the innermost match,
 * since a container echoing a descendant's text is not a second match. With
 * `labels`, `label` matches the returned labels instead and keeps every match.
 * `placeholder`, `displayValue`, and `testId` compare their one field.
 * `visible` drops hidden nodes from any kind. `scope`, on a query or a
 * custom node, searches strict descendants of the scope's matches; `filter`
 * keeps a match whose own or descendants' name, text, or value matches
 * `hasText`, so it also keeps a node a `text` query skips (one that shows
 * other text under that name), and whose descendants answer `has`; `index`
 * picks `first`, `last`, or a position. A `custom` node goes to the
 * `custom` option, and is `UNSUPPORTED_CAPABILITY` without one.
 */
export function resolveExpression(
  expression: LocatorExpression,
  nodes: readonly SemanticNode[],
  options: ResolveExpressionOptions = {},
): SemanticNode[] {
  if (expression.kind === 'query' && expression.scope === undefined) {
    return queryTree(expression.query, nodes, options);
  }
  if (expression.kind === 'filter' && canWalkFilterDirectly(expression)) {
    return filterTreeDirectly(expression, nodes, options, false);
  }
  if (expression.kind === 'index' && expression.index === 'first' && expression.source.kind === 'filter' && canWalkFilterDirectly(expression.source)) {
    return filterTreeDirectly(expression.source, nodes, options, true);
  }
  const tree = indexTree(nodes);
  return resolve(expression, { start: 0, end: tree.all.length }, tree, options);
}

function queryTree(query: SemanticQuery, roots: readonly SemanticNode[], options: ResolveExpressionOptions): SemanticNode[] {
  const { matchesQuery, innermost } = compileQueryMatcher(query, options);
  const matches: SemanticNode[] = [];
  if (!innermost) {
    const walk = (node: SemanticNode): void => {
      if (matchesQuery(node)) matches.push(node);
      const children = node.children;
      if (children !== undefined) {
        for (let i = 0; i < children.length; i += 1) walk(children[i]!);
      }
    };
    for (let i = 0; i < roots.length; i += 1) walk(roots[i]!);
    return matches;
  }
  const walk = (node: SemanticNode): void => {
    const matched = matchesQuery(node);
    const before = matches.length;
    const children = node.children;
    if (children !== undefined) {
      for (let i = 0; i < children.length; i += 1) walk(children[i]!);
    }
    if (matched && matches.length === before) matches.push(node);
  };
  for (let i = 0; i < roots.length; i += 1) walk(roots[i]!);
  return matches;
}

interface TreeIndex {
  readonly all: readonly SemanticNode[];
  readonly subtrees: ReadonlyMap<SemanticNode, Range & { readonly enter: number }>;
}

interface Range {
  readonly start: number;
  readonly end: number;
}

function indexTree(roots: readonly SemanticNode[]): TreeIndex {
  const all: SemanticNode[] = [];
  const subtrees = new Map<SemanticNode, Range & { readonly enter: number }>();
  const walk = (node: SemanticNode): void => {
    const enter = all.length;
    all.push(node);
    for (const child of node.children ?? []) walk(child);
    subtrees.set(node, { enter, start: enter + 1, end: all.length });
  };
  for (const root of roots) walk(root);
  return { all, subtrees };
}

function compileExists(
  expression: LocatorExpression,
  tree: TreeIndex,
  options: ResolveExpressionOptions,
): (within: Range) => boolean {
  if (expression.kind === 'query' && expression.scope === undefined) {
    const { matchesQuery } = compileQueryMatcher(expression.query, options);
    return ({ start, end }) => {
      for (let index = start; index < end; index += 1) {
        if (matchesQuery(tree.all[index]!)) return true;
      }
      return false;
    };
  }
  return (within) => resolve(expression, within, tree, options).length > 0;
}

function resolveFilter(
  expression: Extract<LocatorExpression, { kind: 'filter' }>,
  within: Range,
  tree: TreeIndex,
  options: ResolveExpressionOptions,
  firstOnly: boolean,
): SemanticNode[] {
  const source = resolve(expression.source, within, tree, options);
  if (source.length === 0) return [];
  const hasText = expression.hasText === undefined ? undefined : compileTextMatcher(expression.hasText);
  const hasNotText = expression.hasNotText === undefined ? undefined : compileTextMatcher(expression.hasNotText);
  const has = expression.has === undefined ? undefined : compileExists(expression.has, tree, options);
  const hasNot = expression.hasNot === undefined ? undefined : compileExists(expression.hasNot, tree, options);
  const out: SemanticNode[] = [];
  for (let i = 0; i < source.length; i += 1) {
    const node = source[i]!;
    if (hasText !== undefined && !subtreeHasText(node, within, tree, hasText)) continue;
    if (hasNotText !== undefined && subtreeHasText(node, within, tree, hasNotText)) continue;
    if (has !== undefined || hasNot !== undefined) {
      const inside = descendantRange(node, within, tree);
      if (has !== undefined && !has(inside)) continue;
      if (hasNot !== undefined && hasNot(inside)) continue;
    }
    if (firstOnly) return [node];
    out.push(node);
  }
  return out;
}

function resolve(
  expression: LocatorExpression,
  within: Range,
  tree: TreeIndex,
  options: ResolveExpressionOptions,
): SemanticNode[] {
  switch (expression.kind) {
    case 'union': {
      const left = resolve(expression.left, within, tree, options);
      const right = resolve(expression.right, within, tree, options);
      if (left.length === 0 && right.length === 0) return [];
      const matches = new Set([...left, ...right]);
      return tree.all.slice(within.start, within.end).filter((node) => matches.has(node));
    }
    case 'query': {
      const textQuery = options.textQuery ?? 'nameOrText';
      const scope = expression.scope === undefined ? undefined : resolve(expression.scope, within, tree, options);
      const pool = scope === undefined ? [within] : descendantRanges(scope, within, tree);
      const { matchesQuery, innermost } = compileQueryMatcher(expression.query, options);
      const inside: SemanticNode[] = [];
      for (const { start, end } of pool) {
        for (let index = start; index < end; index += 1) {
          const node = tree.all[index]!;
          if (matchesQuery(node)) inside.push(node);
        }
      }
      const own = textQuery === 'text' && expression.query.kind === 'text' ? (scope ?? []).filter(matchesQuery) : [];
      const matches = own.length === 0 ? inside : inDocumentOrder([...own, ...inside], within, tree);
      return innermost ? innermostOnly(matches, tree) : matches;
    }
    case 'filter':
      return resolveFilter(expression, within, tree, options, false);
    case 'index': {
      const { index } = expression;
      if (index === 'first' && expression.source.kind === 'filter') {
        return resolveFilter(expression.source, within, tree, options, true);
      }
      const source = resolve(expression.source, within, tree, options);
      if (index === 'first') return source.slice(0, 1);
      if (index === 'last') return source.slice(-1);
      const picked = source[index];
      return picked === undefined ? [] : [picked];
    }
    case 'custom': {
      if (options.custom === undefined) {
        throw new EngineError(
          'UNSUPPORTED_CAPABILITY',
          `a custom locator of type ${JSON.stringify(expression.type)} needs the engine that made it, and this surface resolves none`,
          { retryable: false },
        );
      }
      const scopeMatches = expression.scope === undefined ? undefined : resolve(expression.scope, within, tree, options);
      const ranges = scopeMatches === undefined ? [within] : descendantRanges(scopeMatches, within, tree);
      const emptyRange: Range = { start: within.start, end: within.start };
      const resolveInner = (inner: LocatorExpression): SemanticNode[] => {
        if (scopeMatches === undefined) return resolve(inner, within, tree, options);
        const perScope = scopeMatches
          .map((match) => descendantRange(match, within, tree))
          .filter(({ start, end }) => start < end);
        if (perScope.length === 0) return resolve(inner, emptyRange, tree, options);
        if (perScope.length === 1) return resolve(inner, perScope[0]!, tree, options);
        const matches = perScope.flatMap((range) => resolve(inner, range, tree, options));
        return orderedUnique(matches, within, tree);
      };
      return [
        ...options.custom(
          expression,
          ranges.flatMap(({ start, end }) => tree.all.slice(start, end)),
          resolveInner,
        ),
      ];
    }
  }
}

function inDocumentOrder(nodes: readonly SemanticNode[], within: Range, tree: TreeIndex): SemanticNode[] {
  const wanted = new Set(nodes);
  return tree.all.slice(within.start, within.end).filter((node) => wanted.has(node));
}

function orderedUnique(nodes: readonly SemanticNode[], within: Range, tree: TreeIndex): SemanticNode[] {
  const ordered = inDocumentOrder(nodes, within, tree);
  const seen = new Set<SemanticNode>(ordered);
  for (const node of nodes) {
    if (seen.has(node)) continue;
    seen.add(node);
    ordered.push(node);
  }
  return ordered;
}

const INNERMOST_KINDS: ReadonlySet<SemanticQuery['kind']> = new Set(['text', 'label']);

function innermostOnly(matches: readonly SemanticNode[], tree: TreeIndex): SemanticNode[] {
  return matches.filter((node, index) => {
    const next = matches[index + 1];
    return next === undefined || !contains(node, next, tree);
  });
}

function contains(ancestor: SemanticNode, node: SemanticNode, tree: TreeIndex): boolean {
  const outer = tree.subtrees.get(ancestor);
  const inner = tree.subtrees.get(node);
  return outer !== undefined && inner !== undefined && inner.enter >= outer.start && inner.enter < outer.end;
}

function descendantRange(ancestor: SemanticNode, within: Range, tree: TreeIndex): Range {
  const subtree = tree.subtrees.get(ancestor);
  if (subtree === undefined) return { start: within.end, end: within.end };
  const start = Math.max(within.start, subtree.start);
  return { start, end: Math.max(start, Math.min(within.end, subtree.end)) };
}

function descendantRanges(ancestors: readonly SemanticNode[], within: Range, tree: TreeIndex): Range[] {
  const ranges = ancestors
    .map((ancestor) => descendantRange(ancestor, within, tree))
    .filter(({ start, end }) => start < end)
    .toSorted((a, b) => a.start - b.start);
  const merged: Range[] = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last !== undefined && range.start <= last.end) {
      merged[merged.length - 1] = { start: last.start, end: Math.max(last.end, range.end) };
    } else {
      merged.push(range);
    }
  }
  return merged;
}

function subtreeHasText(
  node: SemanticNode,
  within: Range,
  tree: TreeIndex,
  matches: (text: string) => boolean,
): boolean {
  const matchesAny = (entry: SemanticNode): boolean =>
    (entry.name !== undefined && matches(entry.name)) ||
    (entry.text !== undefined && matches(entry.text)) ||
    (entry.value !== undefined && matches(entry.value));
  if (matchesAny(node)) return true;
  const { start, end } = descendantRange(node, within, tree);
  for (let index = start; index < end; index += 1) {
    if (matchesAny(tree.all[index]!)) return true;
  }
  return false;
}

const STATE_KEYS = ['checked', 'disabled', 'selected', 'expanded', 'pressed'] as const satisfies readonly (keyof NonNullable<
  SemanticQuery['states']
>)[];

function roleState(node: SemanticNode, key: (typeof STATE_KEYS)[number]): boolean | undefined {
  return key === 'expanded' ? node.states?.expanded : (node.states?.[key] ?? false);
}

function compileQueryMatcher(
  query: SemanticQuery,
  { textQuery = 'nameOrText', labels, offTree, roleHidden, mixed }: ResolveExpressionOptions,
): { matchesQuery: (node: SemanticNode) => boolean; innermost: boolean } {
  const matches = compileKindMatcher(query, textQuery, labels, roleHidden === undefined, mixed);
  const visible = query.visible === true ? (node: SemanticNode) => node.states?.hidden !== true && matches(node) : matches;
  return {
    matchesQuery:
      query.kind === 'role' && (offTree !== undefined || roleHidden !== undefined)
        ? (node) => visible(node) && roleHidden?.(node) !== true && offTree?.(node) !== true
        : visible,
    innermost: INNERMOST_KINDS.has(query.kind) && !(query.kind === 'label' && labels !== undefined),
  };
}

function compileKindMatcher(
  query: SemanticQuery,
  textQuery: NonNullable<ResolveExpressionOptions['textQuery']>,
  labels: ResolveExpressionOptions['labels'],
  roleSkipsHidden: boolean,
  mixed: ResolveExpressionOptions['mixed'],
): (node: SemanticNode) => boolean {
  switch (query.kind) {
    case 'role': {
      const role = query.value;
      if (role.kind !== 'string') {
        return () => {
          throw new EngineError('ENGINE_FAILURE', 'role query value must be a string', { retryable: false });
        };
      }
      const name = query.name === undefined ? undefined : compileTextMatcher(query.name);
      const wanted = query.states;
      const stateChecks: (readonly [(typeof STATE_KEYS)[number], boolean])[] = [];
      if (wanted !== undefined) {
        for (const key of STATE_KEYS) {
          const expected = wanted[key];
          if (expected !== undefined) stateChecks.push([key, expected]);
        }
      }
      const wantedLevel = query.level;
      return (node) => {
        if ((node.role ?? '') !== role.value) return false;
        if (name !== undefined && !name(node.name ?? '')) return false;
        if (roleSkipsHidden && node.states?.hidden === true) return false;
        for (let i = 0; i < stateChecks.length; i += 1) {
          const [key, expected] = stateChecks[i]!;
          if (roleState(node, key) !== expected || ((key === 'checked' || key === 'pressed') && mixed?.(node) === true)) return false;
        }
        return wantedLevel === undefined || node.level === wantedLevel;
      };
    }
    case 'label': {
      const matches = compileTextMatcher(query.value);
      if (labels !== undefined) {
        return (node) => labels(node)?.some(matches) === true;
      }

      return (node) => node.name !== undefined && matches(node.name);
    }
    case 'placeholder': {
      const matches = compileTextMatcher(query.value);
      return (node) => {
        const placeholder = node.attributes?.['placeholder'];
        return placeholder !== undefined && matches(placeholder);
      };
    }
    case 'text': {
      const matches = compileTextMatcher(query.value);
      return (node) => {
        const shown = textQuery === 'text' ? node.text : shownText(node);
        return shown !== undefined && matches(shown);
      };
    }
    case 'displayValue': {
      const matches = compileTextMatcher(query.value);
      return (node) => node.value !== undefined && matches(node.value);
    }
    case 'testId': {
      const matches = compileTextMatcher(query.value);
      return (node) => node.testId !== undefined && matches(node.testId);
    }
  }
}
