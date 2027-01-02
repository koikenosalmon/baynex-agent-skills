// Finds a state this change gives the app, that a screen shows differently, and that no story ever builds.
// A screen passes its review in the states its stories draw. One more kind of plan, permission or progress changes what
// people see without changing any photograph, so the reviewers report "no change" and the first viewer is the customer.
// Also finds words a change prepares for people that no screen shows: the behaviour they explain then ships in silence.
import { maskDart } from './dart-source.mjs';

const CLOSING = { '(': ')', '[': ']', '{': '}' };
const WIDGET = /\bextends\s+(?:\w*Widget\b|\w*State\s*<|CustomPainter\b)|\bWidget\??\s+\w+\s*\(/;

/** Offset of the bracket that closes the one at `start`, in masked code. */
function closingAt(code, start) {
  let depth = 0;
  for (let i = start; i < code.length; i += 1) {
    if (code[i] in CLOSING) depth += 1;
    else if (')]}'.includes(code[i]) && (depth -= 1) === 0) return i;
  }
  return code.length;
}

/** What stands between the bracket at `start` and its partner, split at the commas of that level. */
function partsAt(code, start) {
  const end = closingAt(code, start);
  const parts = [];
  let from = start + 1;
  for (let i = start + 1; i < end; i += 1) {
    if (code[i] in CLOSING) i = closingAt(code, i);
    else if (code[i] === ',') { parts.push(code.slice(from, i).trim()); from = i + 1; }
  }
  return [...parts, code.slice(from, end).trim()].filter(Boolean);
}

/** Masked code, then the expressions inside its strings: the mask blanks them together with the text around them. */
const readable = source => `${maskDart(source)}\n${[...source.matchAll(/\$\{([^{}]*)\}/g)].map(([, expression]) => `;${expression};`).join('\n')}`;

const blocks = (code, pattern) => [...code.matchAll(pattern)].map((match) => {
  const open = match.index + match[0].length - 1;
  return { name: match[1], body: code.slice(open + 1, closingAt(code, open)) };
});

/** Public enums: name -> its values. A private one is a detail of one screen that no story could name. */
function enumsOf(source) {
  return new Map(/\benum\s/.test(source) ? blocks(maskDart(source), /\benum\s+([A-Z]\w*)[^{;]*\{/g)
    .map(({ name, body }) => [name, partsAt(`{${body.split(';')[0]}}`, 0).map(value => /^(?:@\w+(?:\([^)]*\))?\s*)*(\w+)/.exec(value)?.[1]).filter(Boolean)]) : []);
}

/** Classes with yes/no fields: name -> field -> the value a constructor gives when the caller says nothing. */
function switchesOf(source) {
  return new Map(/\bfinal\s+bool\s/.test(source) ? blocks(maskDart(source), /\bclass\s+([A-Z]\w*)[^{;]*\{/g)
    .map(({ name, body }) => [name, new Map([...body.matchAll(/\bfinal\s+bool\s+(\w+)\s*;/g)]
      .map(([, field]) => [field, new RegExp(`\\bthis\\.${field}\\s*=\\s*(true|false)\\b`).exec(body)?.[1] ?? null]))]) : []);
}

/** True when the value read at `at` picks between two things: the condition of an `if`, or of a `? :`. */
function decides(code, at) {
  for (let i = at - 1, depth = 0; i >= 0; i -= 1) {
    if (')]}'.includes(code[i])) depth += 1;
    else if (code[i] in CLOSING) {
      if (depth > 0) { depth -= 1; continue; }
      const before = code.slice(Math.max(0, i - 12), i);
      if (code[i] === '(' && /\bif\s*$/.test(before)) return true;
      // A bracket that only groups a condition is looked through. The argument of a call is not its condition.
      if (code[i] !== '(' || /[\w>]\s*$/.test(before)) break;
    } else if (depth === 0 && ',;'.includes(code[i])) break;
  }
  for (let i = at; i < code.length; i += 1) {
    if (code[i] in CLOSING) i = closingAt(code, i);
    else if (',;]}:'.includes(code[i])) return false;
    else if (code[i] === '?') {
      if (code[i + 1] === '?') i += 1;
      else if (code[i + 1] !== '.') return true;
    }
  }
  return false;
}

/** Members (`label`, `displayName`) that turn a value of the enum into something to draw. */
function membersOf(name, codes) {
  return codes.flatMap(code => blocks(code, new RegExp(`\\b(enum\\s+${name}|extension\\s+\\w*\\s*on\\s+${name})\\b[^{;]*\\{`, 'g')))
    .flatMap(({ body }) => [...body.matchAll(/\bget\s+(\w+)|\bfinal\s+[\w<>?]+\s+(\w+)\s*;/g)].map(([, getter, field]) => getter ?? field));
}

/** Variables, fields and parameters declared with this type. */
const holdersOf = (name, code) => [...code.matchAll(new RegExp(`\\b${name}\\??\\s+(\\w+)\\b`, 'g'))].map(([, holder]) => holder).filter(holder => holder !== 'get');

/** Matches a screen that prints the text the enum gives for its value: `billing.provider.displayName`. */
function labelReads(app, name) {
  const codes = [...app.values()].filter(source => source.includes(name)).map(maskDart);
  const [members, holders] = [membersOf(name, codes), codes.flatMap(code => holdersOf(name, code))].map(names => [...new Set(names)].join('|'));
  return members && holders ? new RegExp(`\\b(?:${holders})[?!]?\\.(?:${members})\\b`) : null;
}

/** Whether a screen draws this value: by name, by a `switch` over the enum, or by the text the enum gives for it. */
function drawsValue(code, name, value, labels) {
  if (new RegExp(`\\b${name}\\.${value}\\b`).test(code)) return true;
  if (labels?.test(code)) return true;
  return [...code.matchAll(/\bswitch\s*\(/g)].some((match) => {
    const open = code.indexOf('{', closingAt(code, match.index + match[0].length - 1));
    return open > 0 && new RegExp(`\\b${name}\\.\\w`).test(code.slice(open, closingAt(code, open)));
  });
}

/** Every value the stories give a yes/no field, as written. Null when they never build the class themselves. */
function storyValues(name, field, fallback, storyCodes) {
  const values = new Set();
  let built = false;
  for (const code of storyCodes) {
    if (!new RegExp(`\\b${name}\\b`).test(code)) continue;
    // A named constructor or a subclass can hold any value.
    if (new RegExp(`\\b${name}\\.\\w+\\s*\\(|\\b(?:extends|implements)\\s+${name}\\b`).test(code)) return null;
    for (const call of code.matchAll(new RegExp(`\\b(${name}|copyWith)\\s*\\(`, 'g'))) {
      const given = partsAt(code, call.index + call[0].length - 1).find(part => new RegExp(`^${field}\\s*:`).test(part));
      if (call[1] === name) built = true;
      if (given) values.add(given.slice(given.indexOf(':') + 1).trim());
      else if (call[1] === name) values.add(String(fallback));
    }
  }
  return built ? values : null;
}

const snake = value => value.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);

/**
 * States a change adds: values of public enums, and yes/no fields of classes. Each is { name, value } or { name, field, fallback }.
 * now, before: the Dart sources the change touched, after and before it. Something moved between files is not new.
 * Only what is new is judged later, so an old gap never stops a change that leaves it alone.
 */
export function statesAdded(now, before) {
  const enums = new Map(before.flatMap(source => [...enumsOf(source)]));
  const switches = new Map(before.flatMap(source => [...switchesOf(source)]));
  return now.flatMap(source => [
    ...[...enumsOf(source)].flatMap(([name, values]) => values.filter(value => !enums.get(name)?.includes(value)).map(value => ({ name, value, isNewEnum: !enums.has(name) }))),
    ...[...switchesOf(source)].flatMap(([name, fields]) => [...fields].filter(([field]) => !switches.get(name)?.has(field)).map(([field, fallback]) => ({ name, field, fallback }))),
  ]);
}

/**
 * The added states that some screen draws and no story builds: [{ path: the screen, state: how to build it }].
 * app, stories: Map of path -> Dart source; stories without comments. isScreen(path): whether the file draws the product.
 * A class or a new enum the stories never name (they may decode it from a sample response) gives no answer.
 */
export function undrawnStates(added, { app, stories, isScreen }) {
  const screens = [...app].filter(([path, source]) => isScreen(path) && WIDGET.test(source)).map(([path, source]) => ({ path, code: readable(source) }));
  const storyText = [...stories.values()].join('\n');
  const storyCodes = [...stories.values()].map(maskDart);
  const found = [];
  for (const { name, value, isNewEnum, field, fallback } of added) {
    const screen = field ? screenDecidingOn(screens, name, field, fallback, storyCodes) : screenDrawing(screens, app, name, value, isNewEnum, storyText);
    if (screen) found.push(screen);
  }
  return found;
}

function screenDrawing(screens, app, name, value, isNewEnum, storyText) {
  if (isNewEnum && !new RegExp(`\\b${name}\\.\\w`).test(storyText)) return null;
  // A story may also hold it as the server writes it.
  if (new RegExp(`\\b${name}\\.(?:values|${value})\\b|(['"])(?:${value}|${snake(value)})\\1`).test(storyText)) return null;
  // `size: AvatarSize.large` is written into the screen and is on every photograph of it. A state comes from data.
  const fixed = new RegExp(`(?:[(,{]\\s*\\w+\\s*:|\\()\\s*${name}\\.${value}\\s*[,)]`);
  if (screens.some(({ code }) => fixed.test(code))) return null;
  const labels = labelReads(app, name);
  const screen = screens.find(({ code }) => drawsValue(code, name, value, labels));
  return screen ? { path: screen.path, state: `${name}.${value}` } : null;
}

function screenDecidingOn(screens, name, field, fallback, storyCodes) {
  const given = storyValues(name, field, fallback, storyCodes);
  if (given?.size !== 1 || !/^(?:true|false)$/.test([...given][0])) return null;
  const screen = screens.find(({ code }) => {
    const holders = new Set(holdersOf(name, code));
    return [...code.matchAll(new RegExp(`\\b(\\w+)[?!]?\\.${field}\\b(?!\\s*:)`, 'g'))].some(read => holders.has(read[1]) && decides(code, read.index));
  });
  return screen ? { path: screen.path, state: `${name}(${field}: ${[...given][0] === 'true' ? 'false' : 'true'})` } : null;
}

const JAPANESE = /[\u3041-\u309f\u30a1-\u30fa\u4e00-\u9fff]/;

/** Where the expression that starts at `from` ends, in masked code. */
function expressionEnd(code, from, stops) {
  let i = from;
  while (i < code.length && !stops.includes(code[i])) i = code[i] in CLOSING ? closingAt(code, i) + 1 : i + 1;
  return i;
}

/**
 * Fields that running code sets to words for people, in place or through a local variable: `view.copyWith(notice: '…')`.
 * Only an update of something already held counts. A constructor fills catalogs and samples too, and those explain no behaviour.
 */
function wordsSet(source) {
  if (!JAPANESE.test(source)) return new Set();
  const code = maskDart(source);
  const hasWords = (from, to) => JAPANESE.test(source.slice(from, to).replace(/\/\/.*$/gm, ''));
  const fields = new Set();
  for (const call of code.matchAll(/\.copy(?:With)?\s*\(/g)) {
    const open = call.index + call[0].length - 1;
    const close = closingAt(code, open);
    for (let at = open + 1, end; at < close; at = end + 1) {
      end = Math.min(close, expressionEnd(code, at, ',)'));
      const [given, field, local] = /^\s*([a-z]\w*)\s*:\s*(?:([a-z_]\w*)\s*$)?/.exec(code.slice(at, end)) ?? [];
      if (!field) continue;
      const declared = local ? [...code.matchAll(new RegExp(`\\b(?:final|var|String\\??)\\s+${local}\\s*=(?!=)`, 'g'))].map(({ index }) => index) : [];
      if (hasWords(at + given.length, end) || declared.some(index => hasWords(index, expressionEnd(code, index, ';')))) fields.add(field);
    }
  }
  return fields;
}

/** Whether the field's text goes anywhere: read by a screen, or handed on by other code. Copying, comparing and asking whether it is empty are not. */
function textUsed(source, field) {
  const code = readable(source);
  if (WIDGET.test(source)) return new RegExp(`\\b${field}\\b(?!\\s*:)`).test(code);
  const own = new RegExp(`\\bfinal\\s+String\\??\\s+${field}\\s*;`).test(code);
  const rest = code
    .replace(new RegExp(`\\bhash(?:All)?\\s*\\([^;]*;`, 'g'), ';')
    .replace(new RegExp(`\\b${field}\\s*\\?\\?\\s*this\\.${field}\\b|\\b(?:required\\s+)?this\\.${field}\\b|\\bString\\??\\s+${field}\\b`, 'g'), ' ')
    .replace(new RegExp(`\\b${field}\\s*[!=]=\\s*(?:\\w+\\.)?${field}\\b`, 'g'), ' ')
    .replace(new RegExp(`\\.${field}[?!]?\\.is(?:Not)?Empty\\b|\\.${field}\\s*[!=]=`, 'g'), ' ');
  // Outside its own class a bare name is some other variable; inside, it is the field being sent or turned into something.
  return new RegExp(`${own ? '\\b' : '\\.'}${field}\\b(?!\\s*:)`).test(rest);
}

/**
 * Text fields that a change starts to set to words for people while nothing ever shows them: [{ path: who sets them, text: `Class.field` }].
 * The field itself may be older: one change often prepares it, and a later one sets it together with the behaviour it explains.
 * edited: Map of path -> Dart source of the changed files. before: the same files before the change. app: Map of path -> Dart source.
 */
export function unshownTexts(edited, before, app) {
  const old = new Set([...before.values()].flatMap(source => [...wordsSet(source)]));
  const added = new Map([...edited].flatMap(([path, source]) => [...wordsSet(source)].map(field => [field, path])));
  return [...added].filter(([field]) => !old.has(field)).flatMap(([field, path]) => {
    const near = [...app.values()].filter(source => source.includes(field));
    const owner = near.flatMap(source => blocks(maskDart(source), /\bclass\s+([A-Z]\w*)[^{;]*\{/g))
      .find(({ body }) => new RegExp(`\\bfinal\\s+String\\??\\s+${field}\\s*;`).test(body));
    return owner && !near.some(source => textUsed(source, field)) ? [{ path, text: `${owner.name}.${field}` }] : [];
  });
}
