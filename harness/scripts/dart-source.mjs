// Reads Dart source without a Dart toolchain: enough structure for checks that run on every pull request.

const OPEN = new Set(['(', '[', '{']);
const CLOSES = { ')': '(', ']': '[', '}': '{' };

/** Blanks comments and string contents, keeping offsets and line breaks. */
export function maskDart(source) {
  const out = source.split('');
  const blank = (from, to) => {
    for (let i = from; i < to; i += 1) if (out[i] !== '\n') out[i] = ' ';
  };
  const skipString = (start) => {
    const raw = source[start] === 'r';
    let i = raw ? start + 1 : start;
    const quote = source.startsWith(source[i].repeat(3), i) ? source[i].repeat(3) : source[i];
    i += quote.length;
    while (i < source.length && !source.startsWith(quote, i)) {
      if (!raw && source[i] === '\\') i += 2;
      else if (!raw && source.startsWith('${', i)) i = skipCode(i + 2);
      else i += 1;
    }
    return Math.min(source.length, i + quote.length);
  };
  // Returns the offset after the brace that closes an interpolation.
  const skipCode = (start) => {
    let depth = 1;
    let i = start;
    while (i < source.length && depth > 0) {
      if (source[i] === "'" || source[i] === '"') i = skipString(i);
      else {
        if (source[i] === '{') depth += 1;
        if (source[i] === '}') depth -= 1;
        i += 1;
      }
    }
    return i;
  };
  let i = 0;
  while (i < source.length) {
    let end = 0;
    if (source.startsWith('//', i)) {
      const newline = source.indexOf('\n', i);
      end = newline < 0 ? source.length : newline;
    } else if (source.startsWith('/*', i)) {
      // Dart block comments nest.
      let depth = 1;
      end = i + 2;
      while (end < source.length && depth > 0) {
        if (source.startsWith('/*', end)) { depth += 1; end += 2; }
        else if (source.startsWith('*/', end)) { depth -= 1; end += 2; }
        else end += 1;
      }
    } else if (source[i] === "'" || source[i] === '"' || (source[i] === 'r' && /['"]/.test(source[i + 1] || '') && !/\w/.test(source[i - 1] || ''))) {
      end = skipString(i);
    }
    if (end > i) { blank(i, end); i = end; } else i += 1;
  }
  return out.join('');
}

/** Tokens of masked source. `pair` is the matching bracket, `parent` the bracket that encloses the token (-1: none). */
export function tokenizeDart(masked) {
  const tokens = [];
  for (const match of masked.matchAll(/[A-Za-z_$][\w$]*|\?\?=|\?\.\.|\?\.|\.\.\.?|=>|==|!=|\?\?|\S/g)) {
    tokens.push({ text: match[0], offset: match.index, pair: -1, parent: -1 });
  }
  const stack = [];
  tokens.forEach((token, index) => {
    token.parent = stack.at(-1) ?? -1;
    if (OPEN.has(token.text)) stack.push(index);
    else if (CLOSES[token.text] && stack.length && tokens[stack.at(-1)].text === CLOSES[token.text]) {
      const open = stack.pop();
      token.pair = open;
      token.parent = tokens[open].parent;
      tokens[open].pair = index;
    }
  });
  return tokens;
}

const OPENS_ON_TOP = /^(?:(?:Material|Cupertino)PageRoute|PageRouteBuilder|(?:Raw)?DialogRoute|ModalBottomSheetRoute|showGeneralDialog|show(?:Adaptive|Cupertino)?Dialog|showCupertinoModalPopup|showModalBottomSheet)$/;
const ROUTER_PAGE = /^(?:GoRoute|(?:Material|Cupertino|NoTransition|CustomTransition)Page)$/;
const PAGE_NAME = /^[A-Z]\w*(?:Page|Screen)$/;
const PUBLIC_WIDGET = /\bclass\s+([A-Z]\w*)[^{;]*\bextends\s+\w*Widget\b/g;

/** Name called by the argument list that opens at `open`, past any type arguments: `MaterialPageRoute<void>(`. */
function calleeOf(tokens, open) {
  let i = open - 1;
  for (let depth = 0; tokens[i]?.text === '>' || depth > 0; i -= 1) {
    if (i < 0) return '';
    if (tokens[i].text === '>') depth += 1;
    else if (tokens[i].text === '<') depth -= 1;
  }
  return tokens[i]?.text ?? '';
}

const stringAt = (source, from) => source.slice(from).match(/^\s*r?(['"])(.*?)\1/)?.[2] ?? null;

/** The literal `path:` of the router entry whose argument list opens at `open`; null when it is not written as a string. */
function routePath(source, tokens, open) {
  for (let i = open + 1; i < tokens[open].pair; i += 1) {
    if (tokens[i].parent === open && tokens[i].text === 'path' && tokens[i + 1]?.text === ':') return stringAt(source, tokens[i + 1].offset + 1);
  }
  return null;
}

/**
 * Page widgets a file builds: `overlay` inside a pushed route or dialog, `router` inside a router entry, else `inline`.
 * `paths` are the paths of the router entries around it, innermost first.
 */
function pagesBuilt(source) {
  const tokens = tokenizeDart(maskDart(source));
  const built = [];
  tokens.forEach((token, index) => {
    if (!PAGE_NAME.test(token.text) || ROUTER_PAGE.test(token.text)) return;
    const named = tokens[index + 1]?.text === '.' && /^[a-z_]/.test(tokens[index + 2]?.text ?? '');
    if (tokens[index + (named ? 3 : 1)]?.text !== '(') return;
    let place = 'inline';
    const paths = [];
    for (let at = token.parent; at >= 0 && place !== 'overlay'; at = tokens[at].parent) {
      const callee = tokens[at].text === '(' ? calleeOf(tokens, at) : '';
      if (place === 'inline' && OPENS_ON_TOP.test(callee)) place = 'overlay';
      else if (ROUTER_PAGE.test(callee)) {
        place = 'router';
        if (callee === 'GoRoute') paths.push(routePath(source, tokens, at));
      }
    }
    built.push({ name: token.text, place, paths });
  });
  return built;
}

/** Matches the locations that open the entry. Without an absolute path of its own the entry may sit below any other. */
function locationPattern(paths) {
  const own = [];
  for (const path of paths) {
    if (path === null) return null;
    own.unshift(...path.split('/').filter(Boolean));
    if (path.startsWith('/')) break;
  }
  const absolute = paths.some(path => path?.startsWith('/'));
  const segments = own.map(part => (/^:|\$/.test(part) ? '[^/]+' : part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  return new RegExp(`^${absolute ? '' : '(?:/[^/]+)*'}/${segments.join('/')}$`);
}

/** Locations the stories name, or null when they never run the app's own router: a path in sample data then opens nothing. */
function storyLocations(app, stories, storyCode) {
  const routers = [...app.values()].filter(source => /\bGoRouter\s*\(/.test(source));
  const names = new Set(routers.flatMap((source) => {
    const code = maskDart(source);
    const before = code.slice(0, code.search(/(?<!\w\s)\bGoRouter\s*\(/));
    return [...before.matchAll(/^(?:(?:late\s+)?final\s+|[A-Z][\w<>?, ]*\s)(?:GoRouter\s+)?(\w+)\s*[=(]/gm)].slice(-1).map(([, name]) => name);
  }));
  const mentions = (code, name) => new RegExp(`\\b${name}\\b`).test(code);
  // The app widget that holds the router runs it as well.
  for (const source of app.values()) {
    if ([...names].some(name => source.includes(name)) && /\brouterConfig\b/.test(source)) {
      for (const [, widget] of maskDart(source).matchAll(PUBLIC_WIDGET)) names.add(widget);
    }
  }
  if (![...names].some(name => mentions(storyCode, name))) return null;
  const initial = routers.flatMap(source => [...source.matchAll(/\binitialLocation\s*[:=]\s*(['"])(\/[^'"\n]*)\1/g)]);
  return [...initial, ...[...stories.values()].flatMap(source => [...source.matchAll(/(['"])(\/[^'"\n]*)\1/g)])]
    .map(([, , location]) => location.replace(/\$\{[^}]*\}|\$\w+/g, 'x').split(/[?#]/)[0]);
}

/**
 * Pages that open by navigation only - on top of another screen, or at a router location - and that no story shows.
 * Listing such a page under the `sources` of a registered screen, or importing or re-exporting it from a story, shows it
 * to nobody: captures and reviews see another screen and report that nothing changed.
 * A page counts as shown when a story builds it or another widget of its file (the body without the route around it), or
 * when stories run the app's own router and name a location that opens it.
 * app, stories: Map of path -> Dart source.
 */
export function unseenPages(app, stories) {
  const openedFrom = new Map();
  const entries = new Map();
  const elsewhere = new Set();
  for (const [path, source] of app) {
    if (!/(?:Page|Screen)(?:\.\w+)?\s*\(/.test(source)) continue;
    for (const { name, place, paths } of pagesBuilt(source)) {
      if (place !== 'inline') {
        openedFrom.set(name, (openedFrom.get(name) ?? new Set()).add(path));
        if (place === 'router') entries.set(name, [...(entries.get(name) ?? []), paths]);
      // A constructor declared in the page's own file is not a use of it.
      } else if (!new RegExp(`\\bclass\\s+${name}\\b`).test(source)) elsewhere.add(name);
    }
  }
  const candidates = [...openedFrom].filter(([name]) => !elsewhere.has(name));
  if (!candidates.length) return [];
  const storyCode = [...stories.values()].map(maskDart).join('\n');
  const isBuilt = name => new RegExp(`\\b${name}(?:\\.[a-z_]\\w*)?\\s*\\(`).test(storyCode);
  const locations = storyLocations(app, stories, storyCode);
  const isReached = name => (entries.get(name) ?? []).some((paths) => {
    const pattern = locationPattern(paths);
    return locations !== null && (!pattern || locations.some(location => pattern.test(location)));
  });
  return candidates.flatMap(([name, from]) => {
    const defined = [...app].find(([, source]) => new RegExp(`\\bclass\\s+${name}\\b[^{;]*\\bextends\\s+\\w*Widget\\b`).test(source));
    if (!defined || isReached(name) || [...maskDart(defined[1]).matchAll(PUBLIC_WIDGET)].some(([, widget]) => isBuilt(widget))) return [];
    return [{ name, path: defined[0], openedFrom: [...from].sort() }];
  }).sort((a, b) => a.name.localeCompare(b.name));
}
