import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeCreditDetails } from '../src/oauth.js';
import { AccountManager } from '../src/account-manager.js';
import { Prober } from '../src/prober.js';
import { buildCreditsView, creditChanges, publishCredits, renderCredits } from '../src/router-credits.js';

const NOW = Date.parse('2026-11-28T06:00:00Z');
const expiry = '2026-12-12T00:00:00Z';

test('Claude grants keep distinct kind, expiry and applicability without spend handles', () => {
  const details = claudeCreditDetails({ eligible: true, grants: [
    { id: 'spend-me', resets_left: 1, ends_at: expiry, clears: ['seven_day_overage_included'], usable_now: false },
    { id: 'spend-me-too', resets_left: 2, ends_at: expiry, clears: ['seven_day'], usable_now: true },
    { id: 'spent', resets_left: 0, ends_at: expiry, clears: ['five_hour'], usable_now: true },
  ] }, NOW);
  assert.deepEqual(details, [
    { kind: 'Fable reset', count: 1, expiresAt: Date.parse(expiry), applicableNow: false },
    { kind: 'week reset', count: 2, expiresAt: Date.parse(expiry), applicableNow: true },
  ]);
  assert.equal(JSON.stringify(details).includes('spend-me'), false);
});

test('Codex provider detail wins; manual reading is attributed only if its count still matches', () => {
  const account = { name: 'hasan@skrypthealth.ai', provider: 'codex', type: 'oauth', quota: {
    planType: 'team', unified7d: 0.6, unified7dReset: NOW + 7 * 86400000,
    resetCredits: { available: 2, applicable: 1, seenAt: NOW, detailsSeenAt: NOW,
      details: [{ id: 'forbidden', kind: 'rate-limit reset', count: 1, expiresAt: Date.parse(expiry), applicableNow: null },
        { id: 'forbidden2', kind: 'rate-limit reset', count: 1, expiresAt: Date.parse(expiry), applicableNow: false }] },
  } };
  const manual = { entries: [{ account: 'hasan@skrypthealth.ai (codex)', credits: 2,
    expires: '2026-12-12', read_by: 'Hasan', read_at: '2026-11-28T04:05Z' }] };
  const view = buildCreditsView([account], manual, NOW);
  assert.equal(view.accounts[0].detailsKnown, true);
  assert.equal(view.accounts[0].credits.length, 2);
  assert.equal(JSON.stringify(view).includes('forbidden'), false);
  account.quota.resetCredits.details = null;
  const fallback = buildCreditsView([account], manual, NOW).accounts[0];
  assert.equal(fallback.detailsKnown, false);
  assert.match(renderCredits({ accounts: [fallback] }), /Hasan read 2026-11-28/);
  account.quota.resetCredits.available = 3;
  assert.match(renderCredits(buildCreditsView([account], manual, NOW)), /expiry: unknown/);
});

test('credit events require fresh observations and distinguish use from expiry', () => {
  const account = { name: 'a', provider: 'anthropic', providerSeenAt: new Date(NOW).toISOString(),
    available: 1, usedCount: 0, credits: [{ kind: 'Fable reset', count: 1, expiresAt: new Date(NOW + 49 * 3600000).toISOString(), source: 'provider' }] };
  const next = { ...account, providerSeenAt: new Date(NOW + 2 * 3600000).toISOString(),
    available: 2, usedCount: 1, credits: [{ kind: 'Fable reset', count: 2, expiresAt: new Date(NOW + 49 * 3600000).toISOString(), source: 'provider' }] };
  assert.deepEqual(creditChanges({ accounts: [account] }, { accounts: [next] }, NOW + 2 * 3600000)
    .map(e => e.kind), ['new', 'used', 'expires-within-48h']);
  assert.deepEqual(creditChanges({ accounts: [next] }, { accounts: [next] }, NOW + 2 * 3600000), []);
});

test('atomic snapshot carries no grant handle and does not repeat unchanged events', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-credits-'));
  try {
    const path = join(dir, 'router-credits.json');
    const account = { name: 'a', provider: 'codex', type: 'oauth', quota: { resetCredits: {
      available: 1, applicable: 0, seenAt: NOW, detailsSeenAt: NOW, usedCount: 0,
      details: [{ id: 'secret-spend-handle', kind: 'rate-limit reset', count: 1,
        expiresAt: NOW + 3600000, applicableNow: false }],
    } } };
    await publishCredits(path, [account], null, NOW);
    account.quota.resetCredits.seenAt = NOW + 1000;
    await publishCredits(path, [account], null, NOW + 1000);
    const raw = await readFile(path, 'utf8');
    assert.equal(raw.includes('secret-spend-handle'), false);
    assert.equal(JSON.parse(raw).changes.length, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('one Codex probe reads usage and credit detail, preserving unknown on detail failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-probe-credits-'));
  try {
    const path = join(dir, 'router-credits.json');
    const am = new AccountManager([{ name: 'codex', provider: 'codex', type: 'oauth',
      accessToken: 'secret-token', accountId: 'acct-codex', expiresAt: Date.now() + 3600000 }], 0.98);
    let detailsCalls = 0;
    const prober = new Prober(am, { intervalMs: 0, config: { creditsSnapshotPath: path },
      codexProbeFn: async () => ({ resetCredits: { available: 1, applicable: 1 } }),
      codexDetailsFn: async () => { detailsCalls++; return detailsCalls === 1
        ? { credits: [{ id: 'spend-handle', status: 'available', supportedByPlan: true, expiresAt: Date.now() + 86400000 }] }
        : { error: 'detail HTTP 503' }; }, log: () => {} });
    await prober.probeAll();
    let snapshot = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(detailsCalls, 1);
    assert.equal(snapshot.accounts[0].detailsKnown, true);
    assert.equal(JSON.stringify(snapshot).includes('spend-handle'), false);
    assert.equal(JSON.stringify(snapshot).includes('secret-token'), false);
    await prober.probeAll();
    snapshot = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(detailsCalls, 2);
    assert.equal(snapshot.accounts[0].available, 1);
    assert.equal(snapshot.accounts[0].detailsKnown, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
