/*
 * ToggleLogic (Free Tier) — provider refusal: classification, persisted eligibility and routing regressions.
 * (c) 2026 Motherboard, Inc. Source-available under the ToggleLogic Free-Tier
 * License (see LICENSE); all rights reserved.
 * PATENT PENDING.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs, mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyProviderRefusal, createProviderAvailability, REFUSAL_STATE_SCHEMA } from '../src/usage/provider-refusal.js';
import { createInterceptor } from '../src/routing/interceptor.js';
import { normalizeConfig } from '../src/config/normalize.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(here, '..', 'bin', 'togglelogic-cost.js');

// A credit-exhausted answer as some providers send it: HTTP 402 with a
// "resource exhausted" status token that a host may label as a rate limit.
const PREPAID_BODY = 'Your prepayment credits are depleted. Please go to the console to manage your project and billing. [RESOURCE_EXHAUSTED]';

for (const [message, reason, status] of [
  // billing (2.7.0 cases kept)
  ['402 RESOURCE_EXHAUSTED: prepayment required', 'payment_required'],
  ['402 prepaid credits exhausted', 'payment_required'],
  ['402 pre-paid credits exhausted', 'payment_required'],
  ['402 insufficient_quota', 'credits_depleted'],
  ['payment_required: Your credit balance is too low', 'credits_depleted'],
  ['HTTP 402 credits depleted', 'credits_depleted'],
  ['402 billing disabled', 'billing_disabled'],
  ['402 account suspended for billing', 'billing_disabled'],
  ['429 insufficient_quota', 'credits_depleted'], ['credit balance is too low', 'credits_depleted'],
  ['HTTP 400 credit balance is too low', 'credits_depleted'], ['insufficient_quota', 'credits_depleted'],
  // 2.7.1-rc.2: HTTP 402 alone is a billing refusal (Payment Required)
  ['402 request failed', 'payment_required'],
  ['HTTP 402', 'payment_required'],
  ['status: 402', 'payment_required'],
  ['', 'payment_required', 402],
  // 2.7.1-rc.2: billing wording classifies without a status
  ['1402 credits depleted', 'credits_depleted'],
  [`402 ${PREPAID_BODY}`, 'payment_required'],
  [PREPAID_BODY, 'payment_required'],
  // credit-exhausted answers a host labels as a rate limit (429 or a resource-exhausted status)
  [`429 ${PREPAID_BODY}`, 'payment_required'],
  ['429 RESOURCE_EXHAUSTED: Your prepayment credits are depleted', 'payment_required', 429],
  ['rate limit reached: credits are exhausted for this account', 'credits_depleted', 429],
  ['429 You exceeded your current quota: insufficient_quota', 'credits_depleted'],
  ['billing is not enabled for this account', 'billing_disabled', 403],
  // plain rate limits stay retryable
  ['429 RESOURCE_EXHAUSTED: quota exceeded', null],
  ['RESOURCE_EXHAUSTED', null], ['quota exceeded', null], ['429', null],
  ['429 Too Many Requests: rate limit exceeded, retry after 20s', null],
  ['rate limit', null, 429],
  // auth
  ['401 Unauthorized', 'auth_refused'],
  ['HTTP 401: invalid x-api-key', 'auth_refused'],
  ['', 'auth_refused', 401],
  ['403 Forbidden: API key not valid. Please pass a valid API key.', 'auth_refused'],
  ['403 PERMISSION_DENIED', 'auth_refused'],
  ['API key not valid. Please pass a valid API key. [INVALID_ARGUMENT]', 'auth_refused'],
  ['authentication_error: invalid x-api-key', 'auth_refused'],
  ['Incorrect API key provided', 'auth_refused'],
  ['unauthenticated: request had invalid authentication credentials', 'auth_refused'],
  // 403 about place, plan or model entitlement is not an auth refusal
  ['403 User location is not supported for the API use.', null],
  ['403 This model is not available in your region', null],
  ['403 Your plan does not include this model; upgrade your plan', null],
  ['403 not entitled to this model', null],
  // never a refusal
  ['500 internal error', null], ['400 bad request: context length exceeded', null], ['request timed out', null],
  ['x'.repeat(1000000) + '402 credits depleted', null],
]) {
  test(`classifier: ${String(message).slice(0, 80) || '(empty)'}${status ? ` [status ${status}]` : ''}`, () =>
    assert.equal(classifyProviderRefusal(message, status ? { status } : {}), reason));
}

test('classifier: a bare structured 403 is an auth refusal; non-string errors are ignored', () => {
  assert.equal(classifyProviderRefusal('', { status: 403 }), 'auth_refused');
  assert.equal(classifyProviderRefusal({ message: '402 credits depleted' }), null);
  assert.equal(classifyProviderRefusal(undefined), null);
});

const output = (stopReason = 'error', { provider = 'acme', model = 'fast-1', errorMessage = `402 ${PREPAID_BODY}`, ...extra } = {}) => ({ provider, model, lastAssistant: {
  role: 'assistant', provider, model, stopReason, errorMessage, ...extra,
}, usage: { input: 0, output: 0 } });

function tempDir(t, prefix = 'tl-refusal-') {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('cooldown: default 6 hours, duplicates suppressed, expiry, and a successful call clears it early', () => {
  let now = 0; const events = [];
  const a = createProviderAvailability({ now: () => now, emit: (...args) => events.push(args) });
  a.observe(output()); a.observe(output());
  assert.equal(events.length, 1); assert.equal(a.unavailable('acme'), true);
  assert.equal(events[0][0], 'provider_unavailable');
  assert.equal(events[0][1].reason, 'payment_required'); assert.equal(events[0][1].refusalClass, 'billing');
  assert.equal(events[0][1].cooldownUntil, 360 * 60000); assert.equal(events[0][1].model, 'fast-1');
  now = 359 * 60000; assert.equal(a.unavailable('acme'), true, 'still refused inside 6 hours');
  now = 360 * 60000; assert.equal(a.unavailable('acme'), false, 'eligible after the cooldown');
  // early clear on success
  a.observe(output()); assert.equal(a.unavailable('acme'), true);
  now += 60000;
  a.observe(output('stop'));
  assert.equal(a.unavailable('acme'), false, 'a successful call clears the refusal at once');
  assert.deepEqual(events.map(([e, d]) => [e, d.reason]), [['provider_unavailable', 'payment_required'], ['provider_unavailable', 'payment_required'], ['provider_available', 'successful_call']]);
  a.observe(output('toolUse')); assert.equal(events.length, 3, 'no event for an eligible provider');
});

test('a further refusal inside the cooldown extends it from the latest refusal, without a second event', (t) => {
  const dir = tempDir(t);
  const statePath = path.join(dir, 'provider-refusals.json');
  let now = 0; const events = [];
  const a = createProviderAvailability({ statePath, now: () => now, emit: (...args) => events.push(args) });
  a.observe(output());
  now = 250 * 60000; a.observe(output('error', { model: 'fast-lite-1' }));
  assert.equal(events.length, 1);
  assert.equal(a.state('acme').cooldownUntil, (250 + 360) * 60000);
  assert.deepEqual(a.state('acme').models, ['fast-1', 'fast-lite-1']);
  now = 400 * 60000;
  assert.equal(createProviderAvailability({ statePath, now: () => now }).unavailable('acme'), true, 'the extension is persisted (a restart after the first 6 hours still skips it)');
});

test('configured cooldown, auth refusals, and plain rate limits', () => {
  let now = 0;
  const a = createProviderAvailability({ refusalCooldownMinutes: 15, now: () => now });
  a.observe(output('error', { errorMessage: '401 Unauthorized' }));
  assert.equal(a.state('acme').reason, 'auth_refused'); assert.equal(a.state('acme').refusalClass, 'auth');
  now = 15 * 60000; assert.equal(a.unavailable('acme'), false);
  a.observe(output('error', { provider: 'zeta', model: 'mid-2', errorMessage: '', status: 403 }));
  assert.equal(a.state('zeta').reason, 'auth_refused', 'a structured status on the message is used');
  a.observe(output('error', { provider: 'omega', model: 'large-3', errorMessage: '429 Too Many Requests: rate limit exceeded' }));
  assert.equal(a.unavailable('omega'), false, 'a plain rate limit never makes a provider ineligible');
  const n = normalizeConfig({});
  assert.equal(n.routing.refusalCooldownMinutes, 360);
  assert.equal(normalizeConfig({ routing: { refusalCooldownMinutes: 45 } }).routing.refusalCooldownMinutes, 45);
  assert.equal(normalizeConfig({ routing: { refusalCooldownMinutes: 0 } }).routing.refusalCooldownMinutes, 360);
});

test('zero usage and mismatched assistant attribution never prove refusal', () => {
  const a = createProviderAvailability();
  a.observe({ ...output(), lastAssistant: undefined });
  a.observe({ ...output(), lastAssistant: { ...output().lastAssistant, provider: 'other' } });
  a.observe({ ...output(), lastAssistant: { ...output().lastAssistant, model: 'other-model' } });
  assert.equal(a.unavailable('acme'), false);
});

test('persistence: a refusal survives a simulated restart (state written atomically, read at load)', (t) => {
  const dir = tempDir(t);
  const statePath = path.join(dir, 'state', 'provider-refusals.json');
  let now = 1_800_000_000_000;
  const first = createProviderAvailability({ statePath, now: () => now });
  first.observe(output());
  const doc = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.equal(doc.schema, REFUSAL_STATE_SCHEMA);
  assert.deepEqual(Object.keys(doc.providers), ['acme']);
  assert.equal(doc.providers.acme.reason, 'payment_required');
  assert.deepEqual(doc.providers.acme.models, ['fast-1']);
  assert.deepEqual(readdirSync(path.dirname(statePath)).filter((f) => f.endsWith('.tmp')), [], 'no temp file left behind');
  // "restart": a new process reads the file at load
  now += 30 * 60000;
  const second = createProviderAvailability({ statePath, now: () => now });
  assert.equal(second.unavailable('acme'), true, 'still ineligible after a restart (the 30-minute in-memory pause would have been lost)');
  assert.equal(second.state('acme').cooldownUntil, doc.providers.acme.cooldownUntil);
  now = doc.providers.acme.cooldownUntil;
  const third = createProviderAvailability({ statePath, now: () => now });
  assert.equal(third.unavailable('acme'), false, 'an expired entry is not loaded');
});

test('persistence: a corrupt or unwritable state file is loud and never blocks routing', (t) => {
  const dir = tempDir(t);
  const statePath = path.join(dir, 'provider-refusals.json');
  writeFileSync(statePath, '{not json');
  const warnings = [];
  const a = createProviderAvailability({ statePath, logger: { warn: (m) => warnings.push(m) } });
  assert.equal(a.unavailable('acme'), false);
  assert.equal(warnings.length, 1);
  const blocked = path.join(dir, 'file-not-dir');
  writeFileSync(blocked, 'x');
  const b = createProviderAvailability({ statePath: path.join(blocked, 'state.json'), logger: { warn: (m) => warnings.push(m) } });
  b.observe(output());
  assert.equal(b.unavailable('acme'), true, 'kept in memory when the file cannot be written');
  assert.match(warnings.at(-1), /could not be written/);
});

test('early clear on success is persisted: a restart after the clear sees the provider eligible', (t) => {
  const dir = tempDir(t);
  const statePath = path.join(dir, 'provider-refusals.json');
  const a = createProviderAvailability({ statePath });
  a.observe(output()); a.observe(output('error', { provider: 'zeta', model: 'mid-2' }));
  a.observe(output('stop'));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(statePath, 'utf8')).providers), ['zeta']);
  const b = createProviderAvailability({ statePath });
  assert.equal(b.unavailable('acme'), false); assert.equal(b.unavailable('zeta'), true);
});

test('operator clear: the command clears one provider and a running instance sees it at its next check', (t) => {
  const dir = tempDir(t);
  const statePath = path.join(dir, 'provider-refusals.json');
  const config = path.join(dir, 'host.json');
  writeFileSync(config, JSON.stringify({ plugins: { entries: { togglelogic: { config: { routing: { refusalStatePath: statePath } } } } } }));
  const events = [];
  const running = createProviderAvailability({ statePath, emit: (...args) => events.push(args) });
  running.observe(output()); running.observe(output('error', { provider: 'zeta', model: 'mid-2', errorMessage: '401 Unauthorized' }));
  const status = JSON.parse(execFileSync(process.execPath, [CLI, 'providers', '--config', config], { encoding: 'utf8' }));
  assert.equal(status.refusalCooldownMinutes, 360);
  assert.deepEqual(status.refused.map((r) => [r.provider, r.reason, r.refusalClass]), [['acme', 'payment_required', 'billing'], ['zeta', 'auth_refused', 'auth']]);
  assert.match(status.refused[0].until, /^\d{4}-\d{2}-\d{2}T/);
  const cleared = JSON.parse(execFileSync(process.execPath, [CLI, 'providers', '--clear', 'acme', '--config', config], { encoding: 'utf8' }));
  assert.equal(cleared.cleared, 'acme');
  assert.deepEqual(cleared.refused.map((r) => r.provider), ['zeta']);
  assert.equal(running.unavailable('acme'), false, 'the running instance reads the clear');
  assert.equal(running.unavailable('zeta'), true);
  assert.deepEqual(events.at(-1), ['provider_available', { provider: 'acme', reason: 'operator_clear' }]);
  const again = JSON.parse(execFileSync(process.execPath, [CLI, 'providers', '--clear', 'acme', '--config', config], { encoding: 'utf8' }));
  assert.equal(again.cleared, null);
  assert.throws(() => execFileSync(process.execPath, [CLI, 'providers', '--clear', '../x', '--config', config], { stdio: 'pipe' }));
  // the operator clear in-process
  assert.equal(running.clear('zeta'), true); assert.equal(running.unavailable('zeta'), false);
});

// --- routing ---------------------------------------------------------------

const HOST = { agents: { defaults: { model: { primary: 'acme/fast-1', fallbacks: ['acme/fast-lite-1', 'zeta/mid-2', 'omega/large-3'] } } } };
function router({ availability, config = {}, hostConfig = HOST, seam = { status: () => 'unavailable' }, lineageResolver = null }) {
  const rows = [], audit = [], logs = [];
  const route = createInterceptor({ config: normalizeConfig(config), hostConfig, availability, lineageResolver,
    logger: { async write(row) { rows.push(row); } }, audit: { emit(row) { audit.push(row); } }, seam,
    fallbackLogger: { error: (m) => logs.push(['error', m]), warn: (m) => logs.push(['warn', m]), info() {} },
    usageEvents: { emit: (event, data) => { logs.push(['event', event, data]); } } });
  return { route, rows, audit, logs };
}

test('decision log: the refused default and the refused fallback are skipped and recorded (skipped_refused_provider)', async () => {
  let now = 1_800_000_000_000;
  const availability = createProviderAvailability({ now: () => now });
  availability.observe(output());
  const { route, rows } = router({ availability });
  const result = await route({}, {});
  assert.deepEqual(result, { providerOverride: 'zeta', modelOverride: 'mid-2', fallbacksOverride: ['zeta/mid-2', 'omega/large-3'] });
  const row = rows[0];
  assert.equal(row.selectionReason, 'provider_unavailable');
  assert.equal(row.selectedModel, 'zeta/mid-2');
  const until = new Date(now + 360 * 60000).toISOString();
  assert.deepEqual(row.skipped_refused_provider, [
    { ref: 'acme/fast-lite-1', provider: 'acme', reason: 'payment_required', refusalClass: 'billing', until, stage: 'host_fallback_chain' },
    { ref: 'acme/fast-1', provider: 'acme', reason: 'payment_required', refusalClass: 'billing', until, stage: 'selected', source: 'passthrough' },
  ]);
  assert.deepEqual(row.fallbacksReturned, ['zeta/mid-2', 'omega/large-3']);
});

test('no refusal: the host fallback chain is untouched and nothing is recorded', async () => {
  const { route, rows } = router({ availability: createProviderAvailability() });
  assert.deepEqual(await route({}, {}), {});
  assert.equal(rows[0].skipped_refused_provider, undefined);
  assert.equal(rows[0].fallbacksReturned, undefined);
});

test('restart after a refusal: the first decision of the new process skips the refused provider', async (t) => {
  const dir = tempDir(t);
  const statePath = path.join(dir, 'provider-refusals.json');
  createProviderAvailability({ statePath }).observe(output());
  const { route, rows } = router({ availability: createProviderAvailability({ statePath }) });
  const result = await route({}, { agentId: 'main', sessionKey: 's1' });
  assert.equal(result.providerOverride, 'zeta');
  assert.equal(rows[0].skipped_refused_provider[0].provider, 'acme');
});

test('the host fallback candidate on a refused provider (request selection) fails over on the same turn', async () => {
  const availability = createProviderAvailability();
  availability.observe(output());
  const { route, rows } = router({ availability });
  // the host hands its next candidate in as the requested model
  const result = await route({}, { modelProviderId: 'acme', modelId: 'fast-lite-1' });
  assert.equal(result.providerOverride, 'zeta'); assert.equal(result.modelOverride, 'mid-2');
  assert.deepEqual(rows[0].selectionDetails.refusedSelection, { source: 'request', ref: 'acme/fast-lite-1' });
  assert.ok(rows[0].skipped_refused_provider.some((s) => s.ref === 'acme/fast-lite-1' && s.stage === 'selected'));
});

test("the owner's own pick on a refused provider fails over loudly, naming the pick", async (t) => {
  const dir = tempDir(t);
  const store = path.join(dir, 'sessions.json');
  await fs.writeFile(store, JSON.stringify({ pinned: { modelOverrideSource: 'user', modelOverride: 'fast-1' } }));
  const availability = createProviderAvailability();
  availability.observe(output());
  const { route, rows, audit } = router({ availability, hostConfig: { ...HOST, session: { store } } });
  const result = await route({}, { sessionKey: 'pinned', modelProviderId: 'acme', modelId: 'fast-1' });
  assert.equal(result.providerOverride, 'zeta');
  assert.equal(rows[0].selectionDetails.userSelectionConflict, true);
  assert.deepEqual(rows[0].selectionDetails.refusedSelection, { source: 'user', ref: 'acme/fast-1' });
  assert.ok(audit.some((row) => row.details?.unavailableProvider === 'acme'));
});

test('an all-tasks pin to a refused provider fails over loudly (M6 §5.3)', async (t) => {
  const dir = tempDir(t);
  const statePath = path.join(dir, 'override.json');
  await fs.writeFile(statePath, JSON.stringify({ active: true, model_ref: 'acme/fast-1' }));
  const availability = createProviderAvailability(); availability.observe(output());
  const { route, rows } = router({ availability, config: { mode: 'passthrough', ownerOverride: { enabled: true, statePath } } });
  const result = await route({}, {});
  assert.equal(result.providerOverride, 'zeta');
  assert.equal(rows[0].selectionReason, 'provider_unavailable');
  assert.equal(rows[0].selectionDetails.pinned_ref, 'acme/fast-1');
  assert.equal(rows[0].pins.all.reason, 'unavailable');
});

test('every candidate refused: loud fail naming each provider and its until-time; no other model is chosen', async () => {
  let now = 1_800_000_000_000;
  const availability = createProviderAvailability({ now: () => now });
  availability.observe(output());
  availability.observe(output('error', { provider: 'zeta', model: 'mid-2', errorMessage: '401 Unauthorized' }));
  now += 1000;
  availability.observe(output('error', { provider: 'omega', model: 'large-3', errorMessage: 'insufficient_quota' }));
  const { route, rows, audit, logs } = router({ availability });
  const result = await route({}, {});
  assert.deepEqual(result, { fallbacksOverride: [] }, 'no model is chosen; the refused chain is not handed back');
  const row = rows[0];
  assert.equal(row.selectionReason, 'all_candidates_refused');
  assert.equal(row.selectedModel, 'acme/fast-1');
  assert.deepEqual(row.selectionDetails.refusedProviders.map((r) => [r.provider, r.reason, r.until]), [
    ['acme', 'payment_required', new Date(1_800_000_000_000 + 360 * 60000).toISOString()],
    ['omega', 'credits_depleted', new Date(1_800_000_001_000 + 360 * 60000).toISOString()],
    ['zeta', 'auth_refused', new Date(1_800_000_000_000 + 360 * 60000).toISOString()],
  ]);
  assert.ok(audit.some((a) => a.outcome === 'failure' && a.details?.selectionReason === 'all_candidates_refused'));
  const error = logs.find(([level]) => level === 'error');
  assert.match(error[1], /all_candidates_refused/);
  for (const name of ['acme', 'zeta', 'omega']) assert.match(error[1], new RegExp(`${name} \\(`));
  assert.match(error[1], /until \d{4}-\d{2}-\d{2}T/);
  const event = logs.find(([kind, name]) => kind === 'event' && name === 'fallback_unresolved');
  assert.equal(event[2].reason, 'all_candidates_refused');
  assert.equal(event[2].refusedProviders.length, 3);
});

test('a refused provider is never routed to through a lineage the resolver offers', async () => {
  const availability = createProviderAvailability();
  availability.observe(output());
  const { route } = router({ availability, lineageResolver: async () => ({ child: 'omega/large-3', lineage: 'omega/large', reason: 'newest-configured-release' }) });
  assert.equal((await route({}, {})).providerOverride, 'omega');
});

test('Intelligence seam: the refused providers are passed in, and a choice on a refused provider still fails over', async () => {
  const availability = createProviderAvailability();
  availability.observe(output());
  const seen = [];
  const seam = { status: () => 'available', classify: async (request) => { seen.push(request.refusedProviders); return { providerOverride: 'acme', modelOverride: 'fast-1', details: {} }; } };
  const hostConfig = { agents: { defaults: { model: { primary: 'zeta/mid-2', fallbacks: ['acme/fast-lite-1', 'omega/large-3'] } } } };
  const { route, rows } = router({ availability, seam, hostConfig, config: { mode: 'intelligence' } });
  const result = await route({ prompt: 'hello' }, {});
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].map((r) => [r.provider, r.reason, r.refusalClass]), [['acme', 'payment_required', 'billing']]);
  assert.match(seen[0][0].until, /^\d{4}-/);
  assert.equal(result.providerOverride, 'omega', 'the next eligible host candidate');
  assert.deepEqual(result.fallbacksOverride, ['omega/large-3']);
  assert.ok(rows[0].skipped_refused_provider.some((s) => s.ref === 'acme/fast-1' && s.stage === 'selected' && s.source === 'intelligence'));
});

test('a requested model on an eligible provider is still honoured while another provider is refused', async () => {
  const availability = createProviderAvailability();
  availability.observe(output());
  const { route, rows } = router({ availability });
  const result = await route({}, { modelProviderId: 'omega', modelId: 'large-3' });
  assert.deepEqual(result, { fallbacksOverride: ['zeta/mid-2', 'omega/large-3'] });
  assert.equal(rows[0].selectionReason, 'request_selection');
});

test('the decision response schema carries the returned fallback chain and the new reason', () => {
  const schema = JSON.parse(readFileSync(path.join(here, '..', 'docs/design/schemas/decision-response.v1.schema.json'), 'utf8'));
  assert.ok(schema.properties.decision.properties.fallbacks);
  assert.ok(schema.properties.reason.enum.includes('all_candidates_refused'));
  assert.ok(existsSync(CLI));
});
