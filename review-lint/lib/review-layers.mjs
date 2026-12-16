import { matches } from './safety.mjs';

// Directory names are discovery hints. A single file can perform several roles.
const profiles = [
  ['presentation', ['presentation', 'ui', 'views', 'screens', 'pages', 'widgets', 'components'], 'Check how UI state (including loading, empty and recoverable error states), validation and retry actions are presented. Look for duplicated business decisions, stale asynchronous updates, missing accessible names/labels or keyboard focus paths, insufficient contrast or touch target sizing, and responsive or text-wrap clipping regressions. Treat visual style taste without a concrete usability, accessibility or contract defect as non-blocking.'],
  ['application', ['application', 'usecases', 'use-cases', 'use_cases'], 'Check use-case orchestration, authorization at the intended boundary, transaction ordering, cancellation and idempotency. Follow a partial failure through the remaining steps.'],
  ['domain', ['domain', 'aggregates', 'entities', 'value-objects', 'value_objects'], 'Use project terminology and follow invariants across construction, transitions and alternate entry points. Check aggregate ownership, value equality or identity where promised, and leakage of persistence or transport details.'],
  ['infrastructure', ['infrastructure', 'persistence', 'repositories', 'adapters', 'data'], 'Check how external records and failures map into domain contracts. Trace timeouts, retries, partial writes, rollback, cleanup and substitution of an adopted port.'],
  ['transport', ['api', 'http', 'controllers', 'routes', 'handlers'], 'Check input and output contracts, boundary validation, authentication/authorization and tenant ownership gates, webhook HMAC signature verification, safe CORS/SSRF/XSS boundaries, status/error translation and whether an alternate endpoint bypasses a shared use-case or domain invariant.'],
  ['operations', ['migrations', 'seeds', 'ops', 'monitoring', 'security'], 'Check non-destructive expand-contract schema evolution, idempotent synthetic-only seeding, parameterized SQL without string interpolation, structured redacted logging without raw secrets/tokens/cookies/PII, no hardcoded credentials or fallback keys, auth/rate-limit/audit enforcement and safe rollback behavior.'],
  ['test', ['test', 'tests', '__tests__', 'spec'], 'Compare the stated behavior with setup, assertions and failure paths. Check whether doubles preserve contracts, including asynchronous failures.'],
];

export const layerRubric = profiles.map(([name, , guidance]) => name + ': ' + guidance).join('\n');

export function reviewLayers(file, policy) {
  const segments = file.toLowerCase().split('/');
  const filename = segments.pop();
  const pathHints = profiles.filter(([role, directories]) =>
    directories.some(directory => segments.includes(directory)) ||
    (role === 'test' && /[._](test|spec)\./.test(filename))).map(([role]) => role);
  const configured = policy.layers.filter(layer => matches(file, layer.files)).map(layer => layer.name);
  return { configured, pathHints };
}
