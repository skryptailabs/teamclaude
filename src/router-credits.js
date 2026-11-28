// Read-only credit view. No grant ids, access tokens or redemption handles may
// cross this boundary. A missing detail read is unknown, never zero.
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { dirname, basename, join } from 'node:path';
import { quotaTier } from './quota-summary.js';
import { providerOf } from './provider.js';

const HOUR = 3_600_000;
const MAX_READING_AGE = 15 * 60_000;
const safeTime = value => Number.isFinite(value) && value > 0 ? new Date(value).toISOString() : null;

function manualFor(account, manual) {
  if (!Array.isArray(manual?.entries)) return null;
  const name = account.name.replace(/ \(codex\)$/, '');
  return manual.entries.find(entry => entry.account === account.name
    || (providerOf(account) === 'codex' && entry.account === `${name} (codex)`)) ?? null;
}

/** A provider-observed view at a single instant. */
export function buildCreditsView(accounts, manual = {}, now = Date.now(), probeRows = []) {
  return {
    schema: 1,
    observedAt: new Date(now).toISOString(),
    accounts: accounts.map((account, index) => ({ account, probe: probeRows[index] }))
      .filter(({ account }) => account.type === 'oauth' && ['anthropic', 'codex'].includes(providerOf(account)))
      .map(({ account, probe }) => {
      const q = account.quota ?? {};
      const reading = q.resetCredits ?? null;
      const provider = providerOf(account);
      const probeStarted = Date.parse(probe?.startedAt);
      const providerSeen = reading?.seenAt;
      const providerFresh = probe?.name === account.name && probe.status === 'ok'
        && Number.isFinite(probeStarted) && Number.isFinite(providerSeen)
        && reading?.probeStartedAt === probeStarted
        && providerSeen >= probeStarted && now - providerSeen <= MAX_READING_AGE;
      const detailSeen = reading?.detailsSeenAt;
      const detailFresh = providerFresh && Number.isFinite(detailSeen)
        && detailSeen >= probeStarted && now - detailSeen <= MAX_READING_AGE;
      const detailRows = detailFresh && Array.isArray(reading?.details) ? reading.details : null;
      const complete = detailRows && (reading.available === 0
        || detailRows.reduce((sum, row) => sum + (row.count || 0), 0) === reading.available);
      const details = complete ? detailRows.map(c => ({
        kind: c.kind, count: c.count, expiresAt: safeTime(c.expiresAt),
        applicableNow: c.applicableNow === true ? true : c.applicableNow === false ? false : null,
        source: 'provider',
      })) : null;
      const fallback = providerFresh && details === null ? manualFor(account, manual) : null;
      const manualExpiry = fallback?.expires && /^\d{4}-\d{2}-\d{2}$/.test(fallback.expires)
        ? fallback.expires : null;
      const reader = /^[A-Za-z][A-Za-z ]{0,31}$/.test(fallback?.read_by ?? '') ? fallback.read_by : 'manual';
      const readAt = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/.test(fallback?.read_at ?? '') ? fallback.read_at : 'unknown date';
      const credits = !providerFresh ? [] : details ?? (manualExpiry && Number(fallback.credits) === reading?.available
        ? [{ kind: provider === 'codex' ? 'rate-limit reset' : 'unknown', count: reading.available, expiresAt: manualExpiry,
          applicableNow: reading.applicable === reading.available ? true : reading.applicable === 0 ? false : null,
          source: `${reader} read ${readAt}` }] : []);
      const tier = provider === 'anthropic' ? quotaTier(account) : null;
      const team = String(account.seatTier || '').startsWith('team_')
        || String(account.organizationType || '').includes('team');
      return {
        name: account.name, provider,
        probeStatus: probe?.name === account.name ? probe.status : 'unknown',
        lastProbeAt: probe?.name === account.name ? probe.lastProbedAt ?? null : null,
        currentProviderRead: providerFresh,
        plan: provider === 'anthropic' ? (tier.weight == null ? 'unknown' : tier.weight === 1 ? (team ? 'Team standard' : 'Pro') : `${team ? 'Team' : 'Max'} ${tier.weight}x`)
          : q.planType ?? 'unknown',
        weekPercent: providerFresh && Number.isFinite(q.unified7d) ? Math.round(q.unified7d * 100) : null,
        naturalResetAt: providerFresh ? safeTime(q.unified7dReset) : null,
        available: providerFresh && Number.isFinite(reading?.available) ? reading.available : null,
        applicable: providerFresh && Number.isFinite(reading?.applicable) ? reading.applicable : null,
        lastKnownAvailable: !providerFresh && Number.isFinite(reading?.available) ? reading.available : null,
        lastKnownWeekPercent: !providerFresh && Number.isFinite(q.unified7d) ? Math.round(q.unified7d * 100) : null,
        providerSeenAt: safeTime(reading?.seenAt),
        detailSeenAt: safeTime(reading?.detailsSeenAt),
        detailsKnown: providerFresh && details !== null,
        usedCount: providerFresh && Number.isFinite(reading?.usedCount) ? reading.usedCount : null,
        credits,
      };
    }),
  };
}

/** Changes need two fresh provider observations; never infer a spent credit from an expiry. */
export function creditChanges(before, after, now = Date.now()) {
  const previous = new Map((before?.accounts ?? []).map(a => [`${a.provider}:${a.name}`, a]));
  const events = [];
  for (const account of after.accounts) {
    const old = previous.get(`${account.provider}:${account.name}`);
    if (!account.providerSeenAt || account.providerSeenAt === old?.providerSeenAt) continue;
    if (!old) {
      for (const credit of account.credits) {
        const expiry = Date.parse(credit.expiresAt);
        if (credit.source === 'provider' && Number.isFinite(expiry) && expiry > now && expiry <= now + 48 * HOUR) {
          events.push({ account: account.name, provider: account.provider, kind: 'expires-within-48h', count: credit.count,
            creditKind: credit.kind, expiresAt: credit.expiresAt });
        }
      }
      continue;
    }
    if (account.available != null && old.available != null && account.available > old.available) {
      events.push({ account: account.name, provider: account.provider, kind: 'new', count: account.available - old.available });
    }
    const used = account.usedCount != null && old.usedCount != null
      ? Math.max(0, account.usedCount - old.usedCount) : 0;
    if (used) events.push({ account: account.name, provider: account.provider, kind: 'used', count: used });
    if (account.available != null && old.available != null && account.available < old.available && !used) {
      events.push({ account: account.name, provider: account.provider, kind: 'available-decreased-unverified',
        count: old.available - account.available });
    }
    const oldAt = Date.parse(old.providerSeenAt);
    const oldNear = new Set((old.credits ?? []).filter(c => c.source === 'provider' && c.expiresAt && Number.isFinite(oldAt)
      && Date.parse(c.expiresAt) <= oldAt + 48 * HOUR)
      .map(c => `${c.kind}:${c.expiresAt}`));
    for (const credit of account.credits) {
      const expiry = Date.parse(credit.expiresAt);
      if (credit.source === 'provider' && Number.isFinite(expiry) && expiry > now && expiry <= now + 48 * HOUR
        && !oldNear.has(`${credit.kind}:${credit.expiresAt}`)) {
        events.push({ account: account.name, provider: account.provider, kind: 'expires-within-48h', count: credit.count,
          creditKind: credit.kind, expiresAt: credit.expiresAt });
      }
    }
  }
  return events;
}

export function renderCredits(view) {
  const rows = ['ACCOUNT | PLAN | WEEK | NATURAL RESET | CREDITS | EACH CREDIT (expiry; applicable now) | READ AT'];
  for (const account of view.accounts) {
    const detail = !account.currentProviderRead
      ? `unknown (probe ${account.probeStatus}; last known ${account.lastKnownAvailable ?? '?'} at ${account.providerSeenAt ?? '?'})`
      : account.credits.length
      ? account.credits.map(c => `${c.kind} x${c.count}: ${c.expiresAt ?? 'unknown'}; ${c.applicableNow == null ? 'unknown' : c.applicableNow ? 'yes' : 'no'}${c.source === 'provider' ? '' : ` (${c.source})`}`).join(', ')
      : account.available === 0 ? 'none' : 'expiry: unknown';
    rows.push(`${account.name} | ${account.plan} | ${account.weekPercent == null ? '?' : `${account.weekPercent}%`} | ${account.naturalResetAt ?? '?'} | ${account.available ?? '?'} | ${detail} | ${account.providerSeenAt ?? '?'}`);
  }
  return rows.join('\n');
}

async function readJson(path, allowMissing = false) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (err) {
    if (allowMissing && err?.code === 'ENOENT') return null;
    throw err;
  }
}

/** Atomic, bounded host snapshot. The config names paths; this module has no fleet-specific default. */
export async function publishCredits(path, accounts, manualPath = null, now = Date.now(), probeRows = []) {
  const manual = manualPath ? await readJson(manualPath, true).catch(() => null) : null;
  const before = await readJson(path, true);
  const view = buildCreditsView(accounts, manual, now, probeRows);
  view.changes = creditChanges(before, view, now);
  view.events = [...(before?.events ?? []).filter(e => Date.parse(e.observedAt) > now - 24 * HOUR),
    ...view.changes.map(change => ({ ...change, observedAt: view.observedAt }))].slice(-100);
  const tmp = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, `${JSON.stringify(view, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
  return view;
}
