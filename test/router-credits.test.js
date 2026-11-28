import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeCreditDetails } from '../src/oauth.js';
import { AccountManager } from '../src/account-manager.js';
import { Prober } from '../src/prober.js';
import { buildCreditsView, creditChanges, publishCredits, renderCredits } from '../src/router-credits.js';

const NOW = Date.parse('2026-11-28T06:00:00Z');
const expiry = '2026-12-12T00:00:00Z';
const probe = (name, startedAt = NOW - 1000, status = 'ok') => ({
  name, status, startedAt: new Date(startedAt).toISOString(), lastProbedAt: new Date(startedAt + 2000).toISOString(),
});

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
    resetCredits: { available: 2, applicable: 1, seenAt: NOW, probeStartedAt: NOW - 1000, detailsSeenAt: NOW,
      details: [{ id: 'forbidden', kind: 'rate-limit reset', count: 1, expiresAt: Date.parse(expiry), applicableNow: null },
        { id: 'forbidden2', kind: 'rate-limit reset', count: 1, expiresAt: Date.parse(expiry), applicableNow: false }] },
  } };
  const manual = { entries: [{ account: 'hasan@skrypthealth.ai (codex)', credits: 2,
    expires: '2026-12-12', read_by: 'Hasan', read_at: '2026-11-28T04:05Z' }] };
  const view = buildCreditsView([account], manual, NOW, [probe(account.name)]);
  assert.equal(view.accounts[0].detailsKnown, true);
  assert.equal(view.accounts[0].credits.length, 2);
  assert.equal(JSON.stringify(view).includes('forbidden'), false);
  account.quota.resetCredits.details = null;
  const fallback = buildCreditsView([account], manual, NOW, [probe(account.name)]).accounts[0];
  assert.equal(fallback.detailsKnown, false);
  assert.match(renderCredits({ accounts: [fallback] }), /Hasan read 2026-11-28/);
  account.quota.resetCredits.available = 3;
  assert.match(renderCredits(buildCreditsView([account], manual, NOW, [probe(account.name)])), /expiry: unknown/);
});

test('actual status accounts carry configured Claude 5x and 20x plan into credits', () => {
  const am = new AccountManager([
    { name: 'team', type: 'oauth', accessToken: 'secret-one', rateLimitTier: 'default_claude_max_5x',
      seatTier: 'team_tier_1', organizationType: 'claude_team' },
    { name: 'ultra', type: 'oauth', accessToken: 'secret-two', rateLimitTier: 'default_claude_max_20x',
      organizationType: 'claude_max' },
  ], 0.98);
  for (const account of am.accounts) account.quota.resetCredits = {
    available: 0, applicable: 0, seenAt: NOW, probeStartedAt: NOW - 1000, detailsSeenAt: NOW, details: [],
  };
  const status = am.getStatus();
  const view = buildCreditsView(status.accounts, {}, NOW, [probe('team'), probe('ultra')]);
  assert.deepEqual(view.accounts.map(account => account.plan), ['Team 5x', 'Max 20x']);
  assert.equal(JSON.stringify(view).includes('secret-'), false);
});

test('failed probe and stale detail stay unknown despite a new snapshot write; fresh sibling survives', () => {
  const old = NOW - 2 * 86400000;
  const accounts = [
    { name: 'failed', type: 'oauth', provider: 'codex', quota: { unified7d: 0.9,
      resetCredits: { available: 2, applicable: 1, seenAt: old, probeStartedAt: old - 1000, detailsSeenAt: old,
        details: [{ kind: 'rate-limit reset', count: 2, expiresAt: Date.parse(expiry), applicableNow: null }] } } },
    { name: 'fresh', type: 'oauth', provider: 'codex', quota: { unified7d: 0.2,
      resetCredits: { available: 1, applicable: 0, seenAt: NOW, probeStartedAt: NOW - 1000, detailsSeenAt: NOW,
        details: [{ kind: 'rate-limit reset', count: 1, expiresAt: Date.parse(expiry), applicableNow: false }] } } },
  ];
  const view = buildCreditsView(accounts, {}, NOW + 1000, [probe('failed', NOW, 'error'), probe('fresh')]);
  const [failed, fresh] = view.accounts;
  assert.equal(failed.currentProviderRead, false);
  assert.equal(failed.available, null);
  assert.equal(failed.lastKnownAvailable, 2);
  assert.equal(failed.providerSeenAt, new Date(old).toISOString());
  assert.equal(failed.detailsKnown, false);
  assert.deepEqual(failed.credits, []);
  assert.match(renderCredits(view), /unknown \(probe error; last known 2 at 2026-11-26/);
  assert.equal(fresh.currentProviderRead, true);
  assert.equal(fresh.available, 1);
  assert.equal(fresh.detailsKnown, true);
  accounts[1].quota.resetCredits.seenAt = NOW + 800;
  accounts[1].quota.resetCredits.probeStartedAt = NOW + 500;
  const staleDetail = buildCreditsView([accounts[1]], {}, NOW + 1000, [probe('fresh', NOW + 500)]).accounts[0];
  assert.equal(staleDetail.currentProviderRead, true);
  assert.equal(staleDetail.available, 1);
  assert.equal(staleDetail.detailsKnown, false, 'old detail cannot borrow a fresh usage clock');
  assert.deepEqual(staleDetail.credits, []);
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
      available: 1, applicable: 0, seenAt: NOW, probeStartedAt: NOW - 1000, detailsSeenAt: NOW, usedCount: 0,
      details: [{ id: 'secret-spend-handle', kind: 'rate-limit reset', count: 1,
        expiresAt: NOW + 3600000, applicableNow: false }],
    } } };
    await publishCredits(path, [account], null, NOW, [probe(account.name)]);
    account.quota.resetCredits.seenAt = NOW + 1000;
    account.quota.resetCredits.probeStartedAt = NOW;
    await publishCredits(path, [account], null, NOW + 1000, [probe(account.name, NOW)]);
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

test('failed usage cannot refresh a two-day-old count while a sibling probe and manual fallback succeed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamclaude-failed-credit-probe-'));
  try {
    const path = join(dir, 'router-credits.json');
    const manualPath = join(dir, 'manual.json');
    await writeFile(manualPath, JSON.stringify({ entries: [{ account: 'fresh (codex)', credits: 1,
      expires: '2026-12-12', read_by: 'Hasan', read_at: '2026-11-28T04:05Z' }] }));
    const accounts = ['failed', 'fresh'].map(name => ({ name, provider: 'codex', type: 'oauth',
      accessToken: `token-${name}`, accountId: `account-${name}`, expiresAt: Date.now() + 3600000 }));
    const am = new AccountManager(accounts, 0.98);
    const old = Date.now() - 2 * 86400000;
    am.accounts[0].quota.resetCredits = { available: 2, applicable: 1, seenAt: old,
      detailsSeenAt: old, details: [{ kind: 'rate-limit reset', count: 2, expiresAt: old + 86400000 }] };
    const prober = new Prober(am, { intervalMs: 0,
      config: { creditsSnapshotPath: path, creditsManualPath: manualPath },
      codexProbeFn: async account => account.name === 'failed'
        ? { error: 'HTTP 503', status: 503 }
        : { resetCredits: { available: 1, applicable: 0 } },
      codexDetailsFn: async () => ({ error: 'detail HTTP 503' }), log: () => {} });
    await prober.probeAll();
    const view = JSON.parse(await readFile(path, 'utf8'));
    const [failed, fresh] = view.accounts;
    assert.equal(failed.currentProviderRead, false);
    assert.equal(failed.probeStatus, 'error');
    assert.equal(failed.available, null);
    assert.equal(failed.lastKnownAvailable, 2);
    assert.equal(failed.detailsKnown, false);
    assert.deepEqual(failed.credits, []);
    assert.equal(fresh.currentProviderRead, true);
    assert.equal(fresh.available, 1);
    assert.equal(fresh.detailsKnown, false);
    assert.match(fresh.credits[0].source, /^Hasan read 2026-11-28/);
    assert.equal(view.changes.length, 0, 'a failed source has no credit-change event');
  } finally { await rm(dir, { recursive: true, force: true }); }
});
