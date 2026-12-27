// Evaluates the GitHub Actions expression subset used by `if`, `runs-on`, `with` and `matrix`, keeping every value an
// expression may take. A value nobody can know before the run stays UNKNOWN, so callers can fail closed on it.
export const UNKNOWN = Symbol('unknown');
/** Unknown, but certain to be falsy: the left side of `a && b` when `a` did not hold. */
const FALSY = Symbol('falsy');
/** The runner chosen by the Mac mini usage router; its literal fallback is evaluated next to it. */
export const ROUTED = Symbol('routed');

const TOKEN = /\s*(?:('(?:[^']|'')*')|(-?\d+(?:\.\d+)?)|(&&|\|\||==|!=|<=|>=|[()![\],<>.*])|([A-Za-z_][\w-]*))/y;
const LIMIT = 64;
const isMarker = value => typeof value === 'symbol';
const truthiness = value => value === UNKNOWN || value === ROUTED ? null : value === FALSY ? false
  : !(value === null || value === undefined || value === false || value === 0 || value === '');
const unique = values => {
  const seen = new Map();
  for (const value of values) seen.set(isMarker(value) ? value : JSON.stringify(value) ?? 'undefined', value);
  return seen.size > LIMIT ? [UNKNOWN] : [...seen.values()];
};

function tokenize(source) {
  const tokens = [];
  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < source.length) {
    if (!source.slice(TOKEN.lastIndex).trim()) break;
    const match = TOKEN.exec(source);
    if (!match) throw new Error('expression_syntax');
    if (match[1] !== undefined) tokens.push({ kind: 'literal', value: match[1].slice(1, -1).replaceAll("''", "'") });
    else if (match[2] !== undefined) tokens.push({ kind: 'literal', value: Number(match[2]) });
    else if (match[3] !== undefined) tokens.push({ kind: match[3] });
    else tokens.push({ kind: 'name', value: match[4] });
  }
  return tokens;
}

const loose = value => typeof value === 'string' ? value.toLowerCase() : value;
function compare(left, right, negate) {
  return unique(left.flatMap(a => right.map(b => {
    if (isMarker(a) || isMarker(b)) return UNKNOWN;
    const equal = typeof a === typeof b ? loose(a) === loose(b)
      : (a ?? '') === '' && (b ?? '') === '' ? true : Number(a) === Number(b);
    return equal !== negate;
  })));
}
const pairs = (left, right, apply) => unique(left.flatMap(a => right.map(b => isMarker(a) || isMarker(b) ? UNKNOWN : apply(a, b))));

function callFunction(name, args) {
  const [first = [UNKNOWN], second = [UNKNOWN]] = args;
  switch (name.toLowerCase()) {
    case 'always': return [true];
    case 'success': case 'failure': case 'cancelled': return [true, false];
    case 'fromjson': return unique(first.map(value => {
      if (isMarker(value)) return value;
      try { return JSON.parse(value); } catch { return UNKNOWN; }
    }));
    case 'tojson': return first.map(value => isMarker(value) ? value : JSON.stringify(value));
    case 'contains': return pairs(first, second, (a, b) => Array.isArray(a) ? a.some(item => loose(item) === loose(b))
      : String(a ?? '').toLowerCase().includes(String(b ?? '').toLowerCase()));
    case 'startswith': return pairs(first, second, (a, b) => String(a ?? '').toLowerCase().startsWith(String(b ?? '').toLowerCase()));
    case 'endswith': return pairs(first, second, (a, b) => String(a ?? '').toLowerCase().endsWith(String(b ?? '').toLowerCase()));
    case 'format': {
      if (args.some(values => values.length !== 1 || isMarker(values[0]))) return [UNKNOWN];
      const [template, ...rest] = args.map(values => values[0]);
      return [String(template).replace(/\{(\d+)\}/g, (_, index) => String(rest[index] ?? ''))];
    }
    default: return [UNKNOWN];
  }
}

function evaluate(source, resolve) {
  const tokens = tokenize(source);
  let at = 0;
  const peek = kind => tokens[at]?.kind === kind;
  const take = kind => { if (!peek(kind)) throw new Error('expression_syntax'); return tokens[at++]; };
  const either = () => {
    let left = both();
    while (peek('||')) {
      at++;
      const right = both();
      left = unique(left.flatMap(value => ({ true: [value], false: right, null: [value, ...right] })[String(truthiness(value))]));
    }
    return left;
  };
  const both = () => {
    let left = equality();
    while (peek('&&')) {
      at++;
      const right = equality();
      left = unique(left.flatMap(value => ({ true: right, false: [value], null: [FALSY, ...right] })[String(truthiness(value))]));
    }
    return left;
  };
  const equality = () => {
    let left = unary();
    while (peek('==') || peek('!=')) {
      const negate = tokens[at++].kind === '!=';
      left = compare(left, unary(), negate);
    }
    if (peek('<') || peek('>') || peek('<=') || peek('>=')) { at++; unary(); left = [true, false]; }
    return left;
  };
  const unary = () => {
    if (!peek('!')) return postfix();
    at++;
    return unique(unary().map(value => truthiness(value) === null ? UNKNOWN : !truthiness(value)));
  };
  const postfix = () => {
    if (peek('(')) { at++; const value = either(); take(')'); return value; }
    if (peek('literal')) return [tokens[at++].value];
    const { value: name } = take('name');
    if (['true', 'false', 'null'].includes(name)) return [{ true: true, false: false, null: null }[name]];
    if (peek('(')) {
      at++;
      const args = [];
      while (!peek(')')) { args.push(either()); if (peek(',')) at++; }
      take(')');
      return callFunction(name, args);
    }
    const path = [name];
    while (peek('.') || peek('[')) {
      if (tokens[at++].kind === '.') path.push(peek('*') ? (at++, '*') : take('name').value);
      else {
        const key = either();
        take(']');
        path.push(key.length === 1 && !isMarker(key[0]) ? String(key[0]) : '*');
      }
    }
    return resolve(path) ?? [UNKNOWN];
  };
  const result = either();
  if (at !== tokens.length) throw new Error('expression_syntax');
  return result;
}

/** Possible values of a YAML scalar that may embed `${{ }}`. Unreadable expressions are UNKNOWN. */
export function possibleValues(raw, resolve) {
  if (typeof raw !== 'string') return [raw];
  const whole = /^\s*\$\{\{([\s\S]*)\}\}\s*$/.exec(raw);
  try {
    if (whole && !whole[1].includes('${{')) return evaluate(whole[1].trim(), resolve);
    const parts = raw.split(/(\$\{\{[\s\S]*?\}\})/);
    let values = [''];
    for (const part of parts) {
      const next = part.startsWith('${{') ? evaluate(part.slice(3, -2).trim(), resolve) : [part];
      values = unique(values.flatMap(prefix => next.map(value =>
        isMarker(prefix) || isMarker(value) && value !== FALSY ? UNKNOWN : prefix + (value === FALSY ? '' : String(value ?? '')))));
    }
    return values;
  } catch { return [UNKNOWN]; }
}

/** Whether an `if` can hold. An unreadable condition may hold. */
export function mayHold(condition, resolve) {
  if (condition === undefined || condition === null) return true;
  if (typeof condition !== 'string') return Boolean(condition);
  const body = /^\s*\$\{\{([\s\S]*)\}\}\s*$/.exec(condition)?.[1] ?? condition;
  try { return evaluate(body.trim(), resolve).some(value => truthiness(value) !== false); }
  catch { return true; }
}
