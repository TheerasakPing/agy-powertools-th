import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { atomicWriteJson } from './atomic-fs.mjs';
import { createCredentialVault, sshHostScope } from './credential-vault.mjs';
import { rankAutoSwitchCandidates } from './account-helpers.mjs';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const AUTO_SWITCH_COOLDOWN_MS = 120 * 1000;
const PENDING_SWITCH_TTL_MS = 5 * 60 * 1000;
const REMOTE_PROBE_CACHE_MS = 10 * 1000;
const AVATAR_DATA_RE = /^data:image\/(?:jpeg|jpg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/;

function clone(value) {
  return structuredClone(value);
}

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function normalizeRefreshHash(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function emailMatches(actualEmail, expectedEmail) {
  const actual = normalizeEmail(actualEmail);
  const expected = normalizeEmail(expectedEmail);
  return Boolean(actual && expected && actual === expected);
}

function hashesCollide(aHash, aRefreshHash, bHash, bRefreshHash) {
  return Boolean((aHash && bHash && aHash === bHash) || (aRefreshHash && bRefreshHash && aRefreshHash === bRefreshHash));
}

function isInvalidatedSlot(acct, info) {
  if (!acct || !info?.exists) return false;
  if (acct.invalidRefreshHash && info.refreshHash && info.refreshHash === acct.invalidRefreshHash) return true;
  if (acct.invalidCredHash && info.hash && info.hash === acct.invalidCredHash) return true;
  return false;
}

function sanitizeAvatarUrl(url) {
  const value = String(url || '').trim();
  if (!value || value.length > 49152) return '';
  if (AVATAR_DATA_RE.test(value)) return value;
  try {
    const parsed = new URL(value);
    if (parsed.protocol === 'https:') return value;
  } catch {}
  return '';
}

function sanitizeGroups(groups) {
  if (!Array.isArray(groups)) return [];
  return groups
    .filter(g => g && typeof g.displayName === 'string')
    .map(g => ({
      displayName: g.displayName,
      buckets: Array.isArray(g.buckets)
        ? g.buckets
          .filter(b => b && b.disabled !== true)
          .map(b => {
            const remainingFraction = typeof b.remainingFraction === 'number' && Number.isFinite(b.remainingFraction)
              ? Math.max(0, Math.min(1, b.remainingFraction))
              : null;
            const rawResetMs = Number.isFinite(b.resetTimeMs) ? b.resetTimeMs : null;
            const resetTimeMs = (remainingFraction != null && remainingFraction >= 1 && b.description === '') ? null : rawResetMs;
            return {
              bucketId: String(b.bucketId || ''),
              window: b.window === 'weekly' || /weekly/i.test(b.bucketId || '') ? 'weekly' : '5h',
              remainingFraction,
              resetTimeMs
            };
          })
        : []
    }));
}

function sanitizePids(pids) {
  if (!Array.isArray(pids)) return [];
  return [...new Set(pids.map(n => Number(n)).filter(n => Number.isInteger(n) && n > 1))].sort((a, b) => a - b);
}

function sanitizePendingSwitch(value) {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.targetId !== 'string' || typeof value.targetEmail !== 'string' || !Number.isFinite(value.atMs)) return null;
  return {
    targetId: value.targetId,
    targetEmail: value.targetEmail,
    atMs: value.atMs,
    fromLsPids: sanitizePids(value.fromLsPids),
    ...(value.manual === true ? { manual: true } : {})
  };
}

function remoteApplyError(result, fallback) {
  const message = result?.error || fallback;
  return sanitizePids(result?.stoppedPids).length
    ? new Error(`${message}。language_server ระยะไกลหยุดทำงานแล้ว กรุณาเชื่อมต่อหน้าต่าง SSH อีกครั้ง。`)
    : new Error(message);
}

function publicAccount({ credHash, refreshHash, invalidCredHash, invalidRefreshHash, quarantined, ...rest }) {
  return rest;
}

export function sshAccountsFilePath(directory, host) {
  return join(directory, `ssh-accounts-${sshHostScope(host)}.json`);
}

export function createSshHostAccountsManager(
  directory = join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-powertools'),
  {
    now = () => Date.now(),
    vault = createCredentialVault({ sshEnvelopeDir: join(directory, 'ssh-vault') }),
    remote = null,
    sshAccountLedger = null
  } = {}
) {
  const hostLocks = new Map();
  const probeCache = new Map();
  const confirmedQuotaEmailByHost = new Map();

  function withHostLock(host, fn) {
    const key = sshHostScope(host);
    const prev = hostLocks.get(key) || Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.then(() => {}, () => {});
    hostLocks.set(key, tail);
    tail.finally(() => {
      if (hostLocks.get(key) === tail) hostLocks.delete(key);
    });
    return next;
  }

  function statePathFor(host) {
    return sshAccountsFilePath(directory, host);
  }

  function writeState(host, state) {
    atomicWriteJson(statePathFor(host), state, { mode: 0o600 });
  }

  function loadState(host) {
    const filePath = statePathFor(host);
    try {
      if (existsSync(filePath)) {
        const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
        if (parsed && typeof parsed === 'object' && Array.isArray(parsed.accounts)) {
          const accounts = parsed.accounts
            .filter(a => a && typeof a.id === 'string' && typeof a.email === 'string')
            .filter(a => a.source !== 'preview' && !a.id.startsWith('preview-'))
            .map(a => ({
              id: a.id,
              email: a.email,
              name: typeof a.name === 'string' ? a.name : '',
              alias: typeof a.alias === 'string' ? a.alias : '',
              avatarUrl: sanitizeAvatarUrl(a.avatarUrl),
              tier: a.tier && typeof a.tier === 'object' ? { id: String(a.tier.id || ''), name: String(a.tier.name || '') } : { id: '', name: '' },
              groups: sanitizeGroups(a.groups),
              ...(Array.isArray(a.availableModels) && a.availableModels.length ? { availableModels: a.availableModels.slice(0, 64) } : {}),
              disabled: Boolean(a.disabled),
              hasCredential: a.hasCredential !== false,
              credHash: typeof a.credHash === 'string' ? a.credHash : '',
              refreshHash: normalizeRefreshHash(a.refreshHash),
              invalidCredHash: typeof a.invalidCredHash === 'string' ? a.invalidCredHash : '',
              invalidRefreshHash: normalizeRefreshHash(a.invalidRefreshHash),
              quarantined: a.quarantined === true,
              syncedAtMs: Number.isFinite(a.syncedAtMs) ? a.syncedAtMs : null,
              lastUsedAtMs: Number.isFinite(a.lastUsedAtMs) ? a.lastUsedAtMs : null
            }));
          const activeId = parsed.activeId === '' || accounts.some(a => a.id === parsed.activeId)
            ? parsed.activeId
            : (accounts[0]?.id || '');
          return {
            version: 1,
            sshHost: String(host?.host ?? host ?? '').trim(),
            activeId,
            pendingAlias: typeof parsed.pendingAlias === 'string' ? parsed.pendingAlias : '',
            pendingSwitch: sanitizePendingSwitch(parsed.pendingSwitch),
            lastSwitchAtMs: Number(parsed.lastSwitchAtMs || parsed.pendingSwitch?.atMs) || 0,
            lastAutoSwitchAtMs: Number.isFinite(parsed.lastAutoSwitchAtMs) ? parsed.lastAutoSwitchAtMs : 0,
            accounts
          };
        }
      }
    } catch {}
    return {
      version: 1,
      sshHost: String(host?.host ?? host ?? '').trim(),
      activeId: '',
      pendingAlias: '',
      pendingSwitch: null,
      lastAutoSwitchAtMs: 0,
      accounts: []
    };
  }

  function localVaultCapability() {
    if (typeof vault?.probe === 'function') return vault.probe();
    return { supported: Boolean(vault?.supported), backend: vault?.backend || '', reason: '' };
  }

  function targetFor(host, accountId) {
    if (typeof vault?.sshTargetFor === 'function') return vault.sshTargetFor(host, accountId);
    return `agy-powertools:ssh:${sshHostScope(host)}:account:${accountId}`;
  }

  function readSavedInfo(host, accountId) {
    const localCap = localVaultCapability();
    if (!localCap.supported) return { exists: false, hash: '', email: '', refreshHash: '' };
    const target = targetFor(host, accountId);
    if (typeof vault.inspect === 'function') {
      const info = vault.inspect(target) || {};
      return {
        exists: Boolean(info.exists),
        hash: typeof info.hash === 'string' ? info.hash : '',
        email: normalizeEmail(info.email),
        refreshHash: normalizeRefreshHash(info.refreshHash)
      };
    }
    return { exists: Boolean(vault.has?.(target)), hash: '', email: '', refreshHash: '' };
  }

  async function inspectRemote(host, { force = false } = {}) {
    const localCap = localVaultCapability();
    if (!localCap.supported) {
      return {
        supported: false,
        sshManaged: false,
        remoteCredentialMode: 'local-vault-unavailable',
        reason: localCap.reason || 'คลังข้อมูลรับรองของระบบในเครื่องไม่พร้อมใช้งาน จึงไม่สามารถเข้ารหัสและสำรองบัญชีระยะไกลไว้ในเครื่องได้',
        remoteInfo: null
      };
    }
    if (!remote || typeof remote.accountInspect !== 'function') {
      return {
        supported: false,
        sshManaged: false,
        remoteCredentialMode: 'unsupported',
        reason: 'ช่องทาง SSH ระยะไกลปัจจุบันไม่รองรับการสลับข้อมูลรับรองแบบไฟล์ จะแสดงเฉพาะบัญชีและโควตาแบบเรียลไทม์',
        remoteInfo: null
      };
    }
    const cacheKey = sshHostScope(host);
    const cached = probeCache.get(cacheKey);
    const ts = now();
    if (!force && cached && ts - cached.atMs < REMOTE_PROBE_CACHE_MS) {
      return cached.result;
    }
    try {
      const info = await remote.accountInspect(host, { force });
      const normalized = {
        exists: Boolean(info?.exists),
        fileSupported: Boolean(info?.fileSupported),
        safeToSwitch: info?.safeToSwitch !== false,
        credentialScopes: Array.isArray(info?.credentialScopes)
          ? info.credentialScopes.filter(scope => typeof scope === 'string' && /^[a-f0-9]{64}$/.test(scope)).slice(0, 2)
          : [],
        platform: typeof info?.platform === 'string' ? info.platform : '',
        email: normalizeEmail(info?.email),
        refreshHash: normalizeRefreshHash(info?.refreshHash),
        hash: typeof info?.hash === 'string' ? info.hash : '',
        tokenMtimeMs: Number.isFinite(info?.tokenMtimeMs) ? info.tokenMtimeMs : null,
        scopeExists: Boolean(info?.scopeExists),
        lsPids: sanitizePids(info?.lsPids)
      };
      let result;
      if (normalized.fileSupported && normalized.safeToSwitch) {
        result = {
          supported: true,
          sshManaged: true,
          remoteCredentialMode: 'standalone-oauth-file',
          reason: '',
          remoteInfo: normalized
        };
      } else if (normalized.fileSupported && normalized.platform === 'linux') {
        result = {
          supported: false,
          sshManaged: false,
          remoteCredentialMode: 'unsafe-credential-scope',
          reason: 'ยังไม่สามารถยืนยันขอบเขตการใช้งานไฟล์ข้อมูลรับรองระยะไกลและ language_server ได้ในขณะนี้ จะแสดงเฉพาะบัญชีและโควตาแบบเรียลไทม์',
          remoteInfo: normalized
        };
      } else if (normalized.platform === 'darwin') {
        result = {
          supported: false,
          sshManaged: false,
          remoteCredentialMode: 'remote-keychain',
          reason: 'โฮสต์ระยะไกลเป็น macOS (ใช้ Keychain ของระบบ) ขณะนี้ยังไม่รองรับการสลับบัญชีระยะไกล จะแสดงเฉพาะบัญชีและโควตาแบบเรียลไทม์',
          remoteInfo: normalized
        };
      } else if (normalized.platform === 'win32') {
        result = {
          supported: false,
          sshManaged: false,
          remoteCredentialMode: 'remote-wincred',
          reason: 'โฮสต์ระยะไกลเป็น Windows (ใช้ตัวจัดการข้อมูลรับรองของระบบ) ขณะนี้ยังไม่รองรับการสลับบัญชีระยะไกล จะแสดงเฉพาะบัญชีและโควตาแบบเรียลไทม์',
          remoteInfo: normalized
        };
      } else {
        result = {
          supported: false,
          sshManaged: false,
          remoteCredentialMode: 'unsupported',
          reason: 'โฮสต์ระยะไกลไม่ได้ใช้ข้อมูลรับรองเข้าสู่ระบบแบบไฟล์ (~/.gemini/jetski-standalone-oauth-token) ระบบจึงปรับเป็นโหมดแสดงเฉพาะบัญชีปัจจุบันและโควตาแบบเรียลไทม์โดยอัตโนมัติ',
          remoteInfo: normalized
        };
      }
      probeCache.set(cacheKey, { atMs: ts, result });
      return result;
    } catch (error) {
      return {
        supported: false,
        sshManaged: false,
        remoteCredentialMode: 'unreachable',
        reason: `ยังไม่สามารถอ่านสถานะข้อมูลรับรองระยะไกลได้ (${error?.message || 'การเชื่อมต่อ SSH ไม่พร้อมใช้งาน'}) จะแสดงเฉพาะบัญชีและโควตาแบบเรียลไทม์`,
        remoteInfo: null
      };
    }
  }

  function snapshotResponse(host, state, cap) {
    return clone({
      activeId: state.activeId,
      accounts: state.accounts.map(publicAccount),
      vaultSupported: Boolean(cap.supported),
      ...(cap.reason ? { vaultReason: cap.reason } : {}),
      lastAutoSwitchAtMs: state.lastAutoSwitchAtMs || 0,
      ...(state.pendingSwitch && cap.sshManaged ? { switchPending: true } : {}),
      isRemoteSsh: true,
      sshHost: String(host?.host ?? host ?? '').trim(),
      sshManaged: Boolean(cap.sshManaged),
      ...(host?.configFile ? { sshUsesCustomConfig: true } : {}),
      remoteCredentialMode: cap.remoteCredentialMode || 'unknown'
    });
  }

  function conflictingOwner(host, state, target, info) {
    if (!info?.refreshHash) return false;
    return state.accounts.some(other => {
      if (other.id === target?.id || !other.hasCredential || other.quarantined) return false;
      let otherRefresh = other.refreshHash;
      if (!otherRefresh) {
        const saved = readSavedInfo(host, other.id);
        if (saved.exists && emailMatches(saved.email, other.email) && saved.refreshHash) {
          other.refreshHash = saved.refreshHash;
          otherRefresh = saved.refreshHash;
        }
      }
      return Boolean(otherRefresh && otherRefresh === info.refreshHash);
    });
  }

  async function backupRemoteActive(host, state, target, remoteInfo, { freshLogin = false, forceRead = false } = {}) {
    if (target.quarantined) {
      const priorRefresh = target.invalidRefreshHash || target.refreshHash;
      const hasNewHash = Boolean(remoteInfo?.hash && remoteInfo.hash !== target.credHash && remoteInfo.hash !== target.invalidCredHash);
      const hasNewRefresh = !priorRefresh || Boolean(remoteInfo?.refreshHash && remoteInfo.refreshHash !== priorRefresh);
      if (!(freshLogin && hasNewHash && hasNewRefresh)) {
        return { ok: false, mismatch: true, actualEmail: remoteInfo?.email || '' };
      }
    } else if (isInvalidatedSlot(target, remoteInfo)) {
      return { ok: false, mismatch: true, actualEmail: remoteInfo?.email || '' };
    }
    if (conflictingOwner(host, state, target, remoteInfo)) {
      return { ok: false, mismatch: true, actualEmail: remoteInfo?.email || '' };
    }
    if (!remoteInfo?.exists || !emailMatches(remoteInfo.email, target.email)) {
      return { ok: false, mismatch: true, actualEmail: remoteInfo?.email || '' };
    }

    const slotTarget = targetFor(host, target.id);
    if (!forceRead && target.hasCredential && target.credHash && remoteInfo.hash && target.credHash === remoteInfo.hash) {
      const existingSlot = readSavedInfo(host, target.id);
      if (existingSlot.exists && existingSlot.hash === remoteInfo.hash && emailMatches(existingSlot.email, target.email)) {
        const refreshHash = existingSlot.refreshHash || remoteInfo.refreshHash;
        if (refreshHash) target.refreshHash = refreshHash;
        return {
          ok: true,
          reused: true,
          hash: existingSlot.hash,
          email: existingSlot.email,
          refreshHash
        };
      }
    }

    const envRes = await remote.accountReadEnvelope(host, {
      expectedEmail: target.email,
      ...(remoteInfo.hash ? { expectedHash: remoteInfo.hash } : {})
    });
    if (!envRes?.ok || !envRes.envelope) {
      return envRes || { ok: false, error: 'ไม่สามารถอ่านข้อมูลรับรองการเข้าสู่ระบบระยะไกลได้' };
    }

    const written = vault.writeTargetEnvelope(slotTarget, envRes.envelope, {
      expectedEmail: target.email,
      ...(envRes.hash ? { expectedHash: envRes.hash } : {})
    });
    if (written?.ok) {
      const savedRefreshHash = normalizeRefreshHash(written.refreshHash) || normalizeRefreshHash(envRes.refreshHash) || remoteInfo.refreshHash;
      if (savedRefreshHash) target.refreshHash = savedRefreshHash;
      if (freshLogin) {
        target.quarantined = false;
        target.invalidCredHash = '';
        target.invalidRefreshHash = '';
      }
    }
    return written;
  }

  function observeLedger(host, { windowEmail = '', remoteInfo = null, windowStartedAtMs = 0, switchedAtMs = 0 } = {}) {
    if (!sshAccountLedger || typeof sshAccountLedger.observe !== 'function') return;
    try {
      sshAccountLedger.observe(host, {
        windowStartedAtMs,
        switchApplied: switchedAtMs > 0,
        ...(windowEmail ? { windowEmail } : {}),
        ...(remoteInfo?.email
          ? {
              remoteAccount: {
                email: remoteInfo.email,
                ...(remoteInfo.tokenMtimeMs ? { tokenMtimeMs: remoteInfo.tokenMtimeMs } : {}),
                ...(remoteInfo.refreshHash ? { refreshHash: remoteInfo.refreshHash } : {}),
                source: 'standalone-oauth-file'
              }
            }
          : {}),
        now: switchedAtMs || now()
      });
    } catch {}
  }

  return {
    sshHostScope,
    statePathFor,

    confirmedQuotaEmail(host) {
      const key = sshHostScope(host);
      return confirmedQuotaEmailByHost.get(key) || '';
    },

    canRecordQuota(host, email, { multiAccountEnabled = true } = {}) {
      if (!multiAccountEnabled) return true;
      const key = sshHostScope(host);
      const confirmed = confirmedQuotaEmailByHost.get(key) || '';
      const clean = normalizeEmail(email);
      return Boolean(clean && confirmed && confirmed === clean);
    },

    async list(host, { force = false } = {}) {
      const state = loadState(host);
      const cap = await inspectRemote(host, { force });
      return snapshotResponse(host, state, cap);
    },

    syncActive(host, { email, name = '', avatarUrl = '', tier = null, groups = null, availableModels = null } = {}, { windowStartedAtMs = 0 } = {}) {
      return withHostLock(host, async () => {
        const hostKey = sshHostScope(host);
        const cleanEmail = String(email || '').trim();
        const state = loadState(host);
        const cap = await inspectRemote(host, { force: true });
        const active = state.accounts.find(a => a.id === state.activeId);
        if (state.lastSwitchAtMs && windowStartedAtMs <= state.lastSwitchAtMs && !emailMatches(active?.email, cleanEmail)) {
          return { ...snapshotResponse(host, state, cap), pendingSwitchIgnored: true, syncSkipped: true, canRecordQuota: false };
        }
        confirmedQuotaEmailByHost.set(hostKey, '');
        if (!EMAIL_RE.test(cleanEmail)) {
          return clone({ ...snapshotResponse(host, state, cap), confirmedQuotaEmail: '', canRecordQuota: false });
        }
        const ts = now();
        const remoteInfo = cap.remoteInfo;

        const pending = state.pendingSwitch;
        if (pending) {
          const expired = ts - pending.atMs >= PENDING_SWITCH_TTL_MS;
          const matchedTarget = normalizeEmail(cleanEmail) === normalizeEmail(pending.targetEmail);
          const prevPids = sanitizePids(pending.fromLsPids);
          const livePids = sanitizePids(remoteInfo?.lsPids);
          const sameSession = prevPids.length > 0 && livePids.some(pid => prevPids.includes(pid));
          const newSession = windowStartedAtMs > pending.atMs && livePids.length > 0 && !sameSession;

          if (matchedTarget) {
            state.pendingSwitch = null;
          } else if (!expired) {
            if (newSession && emailMatches(remoteInfo?.email, pending.targetEmail)) {
              const expectedEmail = pending.targetEmail;
              const failedTarget = state.accounts.find(a => a.id === pending.targetId || emailMatches(a.email, expectedEmail));
              if (failedTarget) {
                const savedTarget = readSavedInfo(host, failedTarget.id);
                failedTarget.quarantined = true;
                failedTarget.hasCredential = false;
                failedTarget.invalidCredHash = savedTarget.hash || failedTarget.credHash || failedTarget.invalidCredHash || '';
                failedTarget.invalidRefreshHash = savedTarget.refreshHash || failedTarget.refreshHash || failedTarget.invalidRefreshHash || '';
              }
              const actualAcct = state.accounts.find(a => emailMatches(a.email, cleanEmail));
              state.activeId = actualAcct?.id || '';
              state.pendingSwitch = null;
              writeState(host, state);
              return clone({
                ...snapshotResponse(host, state, cap),
                confirmedQuotaEmail: '',
                canRecordQuota: false,
                switchMismatch: { expectedEmail, actualEmail: cleanEmail },
                credentialMismatch: { uiEmail: cleanEmail, targetEmail: expectedEmail, afterSwitch: true }
              });
            }
            return clone({
              ...snapshotResponse(host, state, cap),
              confirmedQuotaEmail: '',
              canRecordQuota: false,
              pendingSwitchIgnored: true,
              syncSkipped: true
            });
          } else {
            state.pendingSwitch = null;
          }
        }

        const cleanGroups = sanitizeGroups(groups);
        const cleanModels = Array.isArray(availableModels)
          ? [...new Set(availableModels.map(m => String(m || '').trim().slice(0, 80)).filter(Boolean))].slice(0, 64)
          : null;

        // Scheme A fallback: remote does not support file-based credentials or local vault is unavailable.
        if (!cap.sshManaged) {
          observeLedger(host, { windowEmail: cleanEmail, remoteInfo, windowStartedAtMs });
          confirmedQuotaEmailByHost.set(hostKey, normalizeEmail(cleanEmail));
          const existing = state.accounts.find(a => emailMatches(a.email, cleanEmail));
          const liveAcct = existing
            ? {
                ...publicAccount(existing),
                name: String(name || '').trim() || existing.name || cleanEmail.split('@')[0],
                avatarUrl: sanitizeAvatarUrl(avatarUrl) || existing.avatarUrl,
                tier: tier && (tier.id || tier.name) ? { id: String(tier.id || ''), name: String(tier.name || '') } : existing.tier,
                groups: cleanGroups.length ? cleanGroups : existing.groups,
                syncedAtMs: cleanGroups.length ? ts : existing.syncedAtMs,
                lastUsedAtMs: ts
              }
            : {
                id: 'live-current',
                email: cleanEmail,
                name: String(name || '').trim() || cleanEmail.split('@')[0],
                alias: '',
                avatarUrl: sanitizeAvatarUrl(avatarUrl),
                tier: tier ? { id: String(tier.id || ''), name: String(tier.name || '') } : { id: '', name: '' },
                groups: cleanGroups,
                ...(cleanModels && cleanModels.length ? { availableModels: cleanModels } : {}),
                disabled: false,
                hasCredential: false,
                syncedAtMs: cleanGroups.length > 0 ? ts : null,
                lastUsedAtMs: ts
              };
          const fallbackAccounts = existing
            ? state.accounts.map(a => a.id === existing.id ? liveAcct : publicAccount(a))
            : [liveAcct, ...state.accounts.map(publicAccount)];
          return clone({
            ...snapshotResponse(host, state, cap),
            activeId: liveAcct.id,
            accounts: fallbackAccounts,
            confirmedQuotaEmail: normalizeEmail(cleanEmail),
            canRecordQuota: true
          });
        }

        // Scheme B: strict identity and anti-chimera checks against remote active token file.
        const owner = state.accounts.find(a => emailMatches(a.email, cleanEmail));
        if (!remoteInfo?.exists || !emailMatches(remoteInfo.email, cleanEmail)) {
          return clone({
            ...snapshotResponse(host, state, cap),
            confirmedQuotaEmail: '',
            canRecordQuota: false,
            credentialMismatch: {
              uiEmail: cleanEmail,
              credentialEmail: remoteInfo?.email || ''
            }
          });
        }
        if (owner?.quarantined || (owner && isInvalidatedSlot(owner, remoteInfo))) {
          return clone({
            ...snapshotResponse(host, state, cap),
            confirmedQuotaEmail: '',
            canRecordQuota: false,
            credentialMismatch: {
              uiEmail: cleanEmail,
              credentialEmail: remoteInfo.email
            }
          });
        }
        if (remoteInfo.refreshHash) {
          const prevActive = state.accounts.find(a => a.id === state.activeId);
          if (
            prevActive &&
            !emailMatches(prevActive.email, cleanEmail) &&
            prevActive.hasCredential &&
            prevActive.refreshHash &&
            remoteInfo.refreshHash === prevActive.refreshHash
          ) {
            const prevSaved = readSavedInfo(host, prevActive.id);
            if (!prevSaved.exists || emailMatches(prevSaved.email, prevActive.email)) {
              return clone({
                ...snapshotResponse(host, state, cap),
                confirmedQuotaEmail: '',
                canRecordQuota: false,
                credentialMismatch: {
                  uiEmail: cleanEmail,
                  credentialEmail: prevActive.email
                }
              });
            }
          }
          if (conflictingOwner(host, state, owner, remoteInfo)) {
            return clone({
              ...snapshotResponse(host, state, cap),
              confirmedQuotaEmail: '',
              canRecordQuota: false,
              credentialMismatch: {
                uiEmail: cleanEmail,
                credentialEmail: remoteInfo.email
              }
            });
          }
        }

        const preSnapshot = snapshotResponse(host, state, cap);
        let target = state.accounts.find(a => emailMatches(a.email, cleanEmail));
        if (!target) {
          const appliedAlias = String(state.pendingAlias || '').trim().slice(0, 40);
          state.pendingAlias = '';
          target = {
            id: `acct-${randomUUID().slice(0, 8)}`,
            email: cleanEmail,
            name: String(name || '').trim() || cleanEmail.split('@')[0],
            alias: appliedAlias,
            avatarUrl: sanitizeAvatarUrl(avatarUrl),
            tier: tier ? { id: String(tier.id || ''), name: String(tier.name || '') } : { id: '', name: '' },
            groups: cleanGroups,
            ...(cleanModels && cleanModels.length ? { availableModels: cleanModels } : {}),
            disabled: false,
            hasCredential: false,
            credHash: '',
            refreshHash: '',
            invalidCredHash: '',
            invalidRefreshHash: '',
            quarantined: false,
            syncedAtMs: cleanGroups.length > 0 ? ts : null,
            lastUsedAtMs: ts
          };
          state.accounts.push(target);
        } else {
          if (typeof name === 'string' && name.trim()) target.name = name.trim();
          const cleanAvatar = sanitizeAvatarUrl(avatarUrl);
          if (cleanAvatar) target.avatarUrl = cleanAvatar;
          if (tier && (tier.id || tier.name)) target.tier = { id: String(tier.id || ''), name: String(tier.name || '') };
          if (cleanModels && cleanModels.length) target.availableModels = cleanModels;
          if (cleanGroups.length > 0) {
            target.groups = cleanGroups;
            target.syncedAtMs = ts;
          }
          target.lastUsedAtMs = ts;
          if (state.pendingAlias && state.activeId !== target.id) {
            target.alias = String(state.pendingAlias).trim().slice(0, 40);
            state.pendingAlias = '';
          }
        }

        state.activeId = target.id;
        const saved = await backupRemoteActive(host, state, target, remoteInfo, { freshLogin: false });
        if (saved?.mismatch || !saved?.ok) {
          return clone({
            ...preSnapshot,
            confirmedQuotaEmail: '',
            canRecordQuota: false,
            credentialMismatch: {
              uiEmail: cleanEmail,
              credentialEmail: normalizeEmail(saved?.actualEmail || remoteInfo.email)
            }
          });
        }
        target.hasCredential = true;
        const savedHash = typeof saved.hash === 'string' ? saved.hash : '';
        const savedRefreshHash = normalizeRefreshHash(saved.refreshHash) || remoteInfo.refreshHash || '';
        if (savedHash) target.credHash = savedHash;
        if (savedRefreshHash) target.refreshHash = savedRefreshHash;
        if (savedHash || savedRefreshHash) {
          for (const other of state.accounts) {
            if (other.id === target.id || other.quarantined) continue;
            let otherHash = other.credHash;
            let otherRefreshHash = other.refreshHash;
            if (other.hasCredential && (!otherHash || (savedRefreshHash && !otherRefreshHash))) {
              const info = readSavedInfo(host, other.id);
              if (!info.exists || !emailMatches(info.email, other.email) || isInvalidatedSlot(other, info)) {
                other.hasCredential = false;
                other.credHash = '';
                other.refreshHash = '';
                continue;
              }
              if (info.hash) {
                otherHash = info.hash;
                other.credHash = info.hash;
              }
              if (info.refreshHash) {
                otherRefreshHash = info.refreshHash;
                other.refreshHash = info.refreshHash;
              }
            }
            if (hashesCollide(otherHash, otherRefreshHash, savedHash, savedRefreshHash)) {
              other.hasCredential = false;
              other.credHash = '';
              other.refreshHash = '';
            }
          }
        }

        writeState(host, state);
        observeLedger(host, { windowEmail: cleanEmail, remoteInfo, windowStartedAtMs });
        const confirmed = normalizeEmail(target.email);
        confirmedQuotaEmailByHost.set(hostKey, confirmed);
        return clone({
          ...snapshotResponse(host, state, cap),
          confirmedQuotaEmail: confirmed,
          canRecordQuota: Boolean(confirmed),
          ...(pending?.manual && emailMatches(confirmed, pending.targetEmail) ? { manualSwitchConfirmed: true } : {})
        });
      });
    },

    prepareAdd(host, { pendingAlias = '' } = {}) {
      return withHostLock(host, async () => {
        const state = loadState(host);
        const ts = now();
        const cap = await inspectRemote(host, { force: true });
        if (!cap.sshManaged) {
          throw new Error(cap.reason || 'โฮสต์ SSH ระยะไกลนี้ไม่รองรับการจัดการหลายบัญชี');
        }
        const active = state.accounts.find(a => a.id === state.activeId);
        const hasPendingSwitch = Boolean(state.pendingSwitch && ts - state.pendingSwitch.atMs < PENDING_SWITCH_TTL_MS);
        state.pendingSwitch = null;

        const remoteInfo = cap.remoteInfo;
        let prevCredHash = remoteInfo?.hash || '';
        let prevRefreshHash = remoteInfo?.refreshHash || '';
        let backedUpId = '';

        if (active && !hasPendingSwitch) {
          const saved = await backupRemoteActive(host, state, active, remoteInfo, { freshLogin: false, forceRead: true });
          if (saved?.mismatch) {
            // Do not overwrite another account's slot on chimera mismatch.
          } else if (!saved?.ok) {
            const detail = typeof saved?.error === 'string' && saved.error.trim() ? `（${saved.error.trim()}）` : '';
            throw new Error(`ไม่สามารถบันทึกข้อมูลรับรองของบัญชีระยะไกลปัจจุบัน${detail} จึงยกเลิกการเพิ่มบัญชีเพื่อปกป้องเซสชันที่เข้าสู่ระบบอยู่`);
          } else {
            active.hasCredential = true;
            if (typeof saved.hash === 'string' && saved.hash) {
              active.credHash = saved.hash;
              prevCredHash = saved.hash;
            }
            const savedRefreshHash = normalizeRefreshHash(saved.refreshHash) || remoteInfo?.refreshHash || '';
            if (savedRefreshHash) {
              active.refreshHash = savedRefreshHash;
              prevRefreshHash = savedRefreshHash;
            }
            backedUpId = active.id;
          }
        }

        state.pendingAlias = String(pendingAlias || '').trim().slice(0, 40);
        writeState(host, state);
        return clone({
          ok: true,
          backedUpId,
          prevCredHash,
          prevRefreshHash,
          ...snapshotResponse(host, state, cap)
        });
      });
    },

    completeAdd(host, { email = '', prevEmail = '', prevCredHash = '', prevRefreshHash = '', triggerRelaunch = true } = {}) {
      return withHostLock(host, async () => {
        const hostKey = sshHostScope(host);
        confirmedQuotaEmailByHost.set(hostKey, '');
        const state = loadState(host);
        const cleanEmail = String(email || '').trim();
        const normEmail = normalizeEmail(cleanEmail);
        const normPrevEmail = normalizeEmail(prevEmail);
        const ts = now();
        const cap = await inspectRemote(host, { force: true });
        if (!cap.sshManaged) {
          throw new Error(cap.reason || 'โฮสต์ SSH ระยะไกลนี้ไม่รองรับการจัดการหลายบัญชี');
        }
        const remoteInfo = cap.remoteInfo;
        const uiUnchanged = Boolean(normPrevEmail && normEmail && normEmail === normPrevEmail);
        const keyringUnchanged = Boolean(prevCredHash && remoteInfo?.exists && remoteInfo.hash && remoteInfo.hash === prevCredHash);

        if (uiUnchanged && keyringUnchanged) {
          if (state.pendingAlias) {
            state.pendingAlias = '';
            writeState(host, state);
          }
          const existing = state.accounts.find(a => emailMatches(a.email, normEmail)) || null;
          return clone({
            ok: true,
            relaunching: false,
            sshReconnectRequired: false,
            manualRestartRequired: false,
            ...(existing ? { account: publicAccount(existing) } : {}),
            ...snapshotResponse(host, state, cap)
          });
        }

        const prevAcct = normPrevEmail ? state.accounts.find(a => emailMatches(a.email, normPrevEmail)) : null;
        const effectivePrevRefreshHash = normalizeRefreshHash(prevRefreshHash) || prevAcct?.refreshHash || '';

        if (remoteInfo?.exists && normPrevEmail && normEmail && normEmail !== normPrevEmail) {
          if (remoteInfo.email && emailMatches(remoteInfo.email, normPrevEmail)) {
            const prevSlot = prevAcct ? readSavedInfo(host, prevAcct.id) : { exists: false, refreshHash: '' };
            if (
              remoteInfo.refreshHash &&
              effectivePrevRefreshHash &&
              remoteInfo.refreshHash !== effectivePrevRefreshHash &&
              (!prevSlot.refreshHash || remoteInfo.refreshHash !== prevSlot.refreshHash)
            ) {
              throw new Error(`ตรวจพบข้อมูลรับรองการเข้าสู่ระบบระยะไกลที่ไม่ตรงกัน (ข้อมูลรับรองยังระบุ ${remoteInfo.email} แต่ Refresh Token เปลี่ยนไปแล้ว) จึงยกเลิกการบันทึกเพื่อป้องกันข้อมูลบัญชีปะปนกัน กรุณาเชื่อมต่อหน้าต่าง SSH อีกครั้งแล้วเข้าสู่ระบบ ${cleanEmail}`);
            }
          } else if (remoteInfo.refreshHash && effectivePrevRefreshHash && remoteInfo.refreshHash === effectivePrevRefreshHash) {
            throw new Error(`ตรวจพบว่าข้อมูลรับรองระยะไกลยังใช้ Refresh Token ของบัญชีเดิม และยังไม่ได้รับข้อมูลรับรองแยกต่างหากสำหรับ ${cleanEmail} กรุณาเชื่อมต่อหน้าต่าง SSH อีกครั้งแล้วเข้าสู่ระบบบัญชีนั้น`);
          }
        }

        const keyringChanged = !prevCredHash || Boolean(remoteInfo?.hash && remoteInfo.hash !== prevCredHash);
        const keyringAheadOfUi = Boolean(
          remoteInfo?.exists && remoteInfo.email && keyringChanged &&
          (!normEmail || uiUnchanged) &&
          (!normPrevEmail || remoteInfo.email !== normPrevEmail)
        );
        const effectiveEmail = keyringAheadOfUi ? remoteInfo.email : normEmail;
        if (!remoteInfo?.exists || !emailMatches(remoteInfo.email, effectiveEmail)) {
          throw new Error('ไม่สามารถยืนยันข้อมูลรับรองระยะไกลของบัญชีใหม่ได้ จึงยกเลิกการบันทึก กรุณาเข้าสู่ระบบอีกครั้ง');
        }

        let target = effectiveEmail
          ? state.accounts.find(a => emailMatches(a.email, effectiveEmail))
          : state.accounts.find(a => a.id === state.activeId);

        if (!target && effectiveEmail && EMAIL_RE.test(effectiveEmail)) {
          const appliedAlias = String(state.pendingAlias || '').trim().slice(0, 40);
          state.pendingAlias = '';
          const displayEmail = keyringAheadOfUi ? remoteInfo.email : cleanEmail;
          target = {
            id: `acct-${randomUUID().slice(0, 8)}`,
            email: displayEmail,
            name: displayEmail.split('@')[0],
            alias: appliedAlias,
            avatarUrl: '',
            tier: { id: '', name: '' },
            groups: [],
            disabled: false,
            hasCredential: false,
            credHash: '',
            refreshHash: '',
            invalidCredHash: '',
            invalidRefreshHash: '',
            quarantined: false,
            syncedAtMs: null,
            lastUsedAtMs: ts
          };
          state.accounts.push(target);
        } else if (target && keyringAheadOfUi && state.pendingAlias && state.activeId !== target.id) {
          target.alias = String(state.pendingAlias).trim().slice(0, 40);
          state.pendingAlias = '';
        }

        if (!target) {
          return clone({
            ok: true,
            relaunching: false,
            sshReconnectRequired: false,
            manualRestartRequired: false,
            ...snapshotResponse(host, state, cap)
          });
        }

        if (remoteInfo.refreshHash) {
          const existingOwner = state.accounts.find(a =>
            a.id !== target.id && a.hasCredential && !a.quarantined && a.refreshHash && a.refreshHash === remoteInfo.refreshHash
          );
          if (existingOwner) {
            const ownerSlot = readSavedInfo(host, existingOwner.id);
            if (!ownerSlot.exists || emailMatches(ownerSlot.email, existingOwner.email)) {
              throw new Error(`ตรวจพบว่า Refresh Token ของข้อมูลรับรองระยะไกลซ้ำกับบัญชี ${existingOwner.email} จึงยกเลิกการบันทึกเพื่อป้องกันข้อมูลบัญชีปะปนกัน กรุณาเชื่อมต่อหน้าต่าง SSH อีกครั้งแล้วเข้าสู่ระบบ ${target.email}`);
            }
          }
        }
        if (conflictingOwner(host, state, target, remoteInfo)) {
          throw new Error('บัญชีเจ้าของข้อมูลรับรองไม่ตรงกัน กรุณาเข้าสู่ระบบอีกครั้ง');
        }

        const uiConfirmed = emailMatches(normEmail, target.email);
        const saved = await backupRemoteActive(host, state, target, remoteInfo, { freshLogin: uiConfirmed, forceRead: true });
        if (!saved?.ok) {
          throw new Error(saved?.error || 'ไม่สามารถยืนยันหรือบันทึกข้อมูลรับรองของบัญชีใหม่ได้ กรุณาเข้าสู่ระบบอีกครั้ง');
        }
        target.hasCredential = true;
        const savedHash = typeof saved.hash === 'string' ? saved.hash : '';
        const savedRefreshHash = normalizeRefreshHash(saved.refreshHash) || remoteInfo.refreshHash;
        if (savedHash) target.credHash = savedHash;
        if (savedRefreshHash) target.refreshHash = savedRefreshHash;
        if (savedHash || savedRefreshHash) {
          for (const other of state.accounts) {
            if (!other.quarantined && other.id !== target.id && hashesCollide(other.credHash, other.refreshHash, savedHash, savedRefreshHash)) {
              other.hasCredential = false;
              other.credHash = '';
              other.refreshHash = '';
            }
          }
        }

        const currentHash = remoteInfo.hash || target.credHash || '';
        const targetEmail = normalizeEmail(target.email);
        const accountChanged = Boolean(normPrevEmail && targetEmail && normPrevEmail !== targetEmail);
        const tokenRotated = Boolean(normPrevEmail && prevCredHash && currentHash && prevCredHash !== currentHash);
        const needsReconnect = Boolean(triggerRelaunch && (accountChanged || tokenRotated));

        target.lastUsedAtMs = ts;

        let stoppedLsPids = [];
        if (needsReconnect) {
          // Save the backup index even if the SSH call fails or its reply is lost.
          writeState(host, state);
          // Stop remote language_server and re-apply the verified envelope so the old in-memory TokenSource cannot clobber it.
          const slotTarget = targetFor(host, target.id);
          const readSlot = vault.readTargetEnvelope(slotTarget, {
            expectedEmail: target.email,
            ...(target.credHash ? { expectedHash: target.credHash } : {})
          });
          if (!readSlot?.ok || !readSlot.envelope) {
            throw new Error(readSlot?.error || 'ไม่สามารถอ่านไฟล์สำรองข้อมูลรับรองที่เข้ารหัสและบันทึกไว้ในเครื่องได้');
          }
          const applied = await remote.accountSwitchApply(host, {
            expectedCurrentHash: remoteInfo.hash,
            envelope: readSlot.envelope,
            expectedEmail: target.email,
            expectedHash: target.credHash,
            stopLanguageServers: true
          });
          if (!applied?.ok) {
            throw remoteApplyError(applied, 'รีเซ็ต language_server ระยะไกลไม่สำเร็จ กรุณารอสักครู่แล้วลองอีกครั้ง');
          }
          stoppedLsPids = sanitizePids(applied.stoppedPids);
          state.pendingSwitch = {
            targetId: target.id,
            targetEmail: target.email,
            atMs: now(),
            fromLsPids: sanitizePids([...remoteInfo.lsPids, ...stoppedLsPids])
          };
          probeCache.delete(hostKey);
        }

        state.activeId = target.id;
        const switchedAtMs = accountChanged || tokenRotated ? state.pendingSwitch?.atMs || now() : 0;
        if (switchedAtMs) state.lastSwitchAtMs = switchedAtMs;
        writeState(host, state);
        observeLedger(host, { windowEmail: target.email, remoteInfo, switchedAtMs });
        return clone({
          ok: true,
          accountChanged: accountChanged || tokenRotated,
          relaunching: false,
          sshReconnectRequired: needsReconnect,
          remoteSwitchApplied: needsReconnect,
          stoppedLsPids,
          manualRestartRequired: false,
          account: publicAccount(target),
          ...snapshotResponse(host, state, cap)
        });
      });
    },

    switchAccount(host, accountId, { auto = false, triggerRelaunch = true, canAutoSwitch = null } = {}) {
      return withHostLock(host, async () => {
        const hostKey = sshHostScope(host);
        const state = loadState(host);
        const target = state.accounts.find(a => a.id === accountId);
        if (!target) throw new Error('ไม่พบบัญชีนี้');
        const cap = await inspectRemote(host, { force: true });
        if (target.id === state.activeId && !state.pendingSwitch) {
          return clone({ ok: true, unchanged: true, account: publicAccount(target), ...snapshotResponse(host, state, cap) });
        }
        const ts = now();
        if (target.disabled) {
          throw new Error('บัญชีนี้ถูกปิดใช้งาน กรุณาเปิดใช้งานก่อนสลับบัญชี');
        }
        if (auto && ts - (state.lastAutoSwitchAtMs || 0) < AUTO_SWITCH_COOLDOWN_MS) {
          throw new Error('ระบบกำลังพักช่วงก่อนสลับบัญชีอัตโนมัติ');
        }
        if (!cap.sshManaged) {
          throw new Error(cap.reason || 'โฮสต์ SSH ระยะไกลนี้ไม่รองรับการสลับข้อมูลรับรอง');
        }
        if (target.quarantined) {
          throw new Error('ไฟล์สำรองข้อมูลรับรองระยะไกลของบัญชีนี้ถูกแยกกักไว้ กรุณาคลิก “เพิ่มบัญชี” แล้วเข้าสู่ระบบบัญชีนั้นอีกครั้ง');
        }

        const current = state.accounts.find(a => a.id === state.activeId);
        const remoteInfo = cap.remoteInfo;
        if (auto && remoteInfo.lsPids.length !== 1) return { autoSwitchDeferred: true };
        if (!remoteInfo.exists || !current) throw new Error('ไม่สามารถยืนยันบัญชีระยะไกลปัจจุบันได้ กรุณาซิงก์บัญชีก่อน');
        const backup = await backupRemoteActive(host, state, current, remoteInfo);
        if (!backup?.ok) throw new Error(backup?.error || 'ไม่สามารถสำรองข้อมูลรับรองระยะไกลปัจจุบันได้อย่างปลอดภัย จึงยกเลิกการสลับบัญชี');
        current.hasCredential = true;
        current.credHash = backup.hash || current.credHash;
        current.refreshHash = normalizeRefreshHash(backup.refreshHash) || current.refreshHash;

        const targetInfo = readSavedInfo(host, target.id);
        if (!targetInfo.exists) {
          target.hasCredential = false;
          target.credHash = '';
          target.refreshHash = '';
          writeState(host, state);
          throw new Error('บัญชีนี้ยังไม่มีข้อมูลรับรองที่ถูกต้องบันทึกไว้ กรุณาคลิก “เพิ่มบัญชี” แล้วเข้าสู่ระบบบัญชีนั้นอีกครั้ง');
        }
        if (isInvalidatedSlot(target, targetInfo)) {
          target.hasCredential = false;
          target.credHash = '';
          target.refreshHash = '';
          writeState(host, state);
          throw new Error('ไฟล์สำรองข้อมูลรับรองของบัญชีนี้หมดอายุหรือเคยทำให้ข้อมูลบัญชีปะปนกัน กรุณาคลิก “เพิ่มบัญชี” แล้วเข้าสู่ระบบบัญชีนั้นอีกครั้ง');
        }
        if (!emailMatches(targetInfo.email, target.email) || conflictingOwner(host, state, target, targetInfo)) {
          target.hasCredential = false;
          target.credHash = '';
          target.refreshHash = '';
          writeState(host, state);
          throw new Error(`ไฟล์สำรองข้อมูลรับรองเป็นของ ${targetInfo.email || 'บัญชีที่ไม่ทราบชื่อ'} ซึ่งไม่ตรงกับบัญชีปัจจุบัน กรุณาคลิก “เพิ่มบัญชี” แล้วเข้าสู่ระบบบัญชีนั้นอีกครั้ง`);
        }
        if (current && current.id !== target.id && hashesCollide(current.credHash, current.refreshHash, targetInfo.hash, targetInfo.refreshHash)) {
          target.hasCredential = false;
          target.credHash = '';
          target.refreshHash = '';
          writeState(host, state);
          throw new Error('ไฟล์สำรองข้อมูลรับรองของบัญชีนี้ซ้ำกับบัญชีปัจจุบัน กรุณาคลิก “เพิ่มบัญชี” แล้วเข้าสู่ระบบบัญชีนั้นอีกครั้ง');
        }
        const collidingOther = state.accounts.find(a =>
          a.id !== target.id &&
          a.id !== current?.id &&
          a.hasCredential &&
          !a.quarantined &&
          hashesCollide(a.credHash, a.refreshHash, targetInfo.hash, targetInfo.refreshHash)
        );
        if (collidingOther) {
          target.hasCredential = false;
          target.credHash = '';
          target.refreshHash = '';
          writeState(host, state);
          throw new Error(`ไฟล์สำรองข้อมูลรับรองของบัญชีนี้ซ้ำกับบัญชี ${collidingOther.email} กรุณาคลิก “เพิ่มบัญชี” แล้วเข้าสู่ระบบบัญชีนั้นอีกครั้ง`);
        }

        const slotTarget = targetFor(host, target.id);
        const readSlot = vault.readTargetEnvelope(slotTarget, {
          expectedEmail: target.email,
          ...(targetInfo.hash ? { expectedHash: targetInfo.hash } : {})
        });
        if (!readSlot?.ok || !readSlot.envelope) {
          if (readSlot?.mismatch) {
            target.hasCredential = false;
            target.credHash = '';
            target.refreshHash = '';
            writeState(host, state);
            throw new Error(`ไฟล์สำรองข้อมูลรับรองเป็นของ ${readSlot.actualEmail || 'บัญชีอื่น'} ซึ่งไม่ตรงกับบัญชีปัจจุบัน กรุณาคลิก “เพิ่มบัญชี” แล้วเข้าสู่ระบบบัญชีนั้นอีกครั้ง`);
          }
          throw new Error(readSlot?.error || 'อ่านไฟล์สำรองข้อมูลเข้ารหัสของบัญชีเป้าหมายไม่สำเร็จ กรุณาลองอีกครั้ง');
        }

        if (auto && canAutoSwitch && !(await canAutoSwitch(cap.remoteInfo.credentialScopes))) {
          return { autoSwitchDeferred: true };
        }
        const applied = await remote.accountSwitchApply(host, {
          expectedCurrentHash: remoteInfo.hash,
          envelope: readSlot.envelope,
          expectedEmail: target.email,
          expectedHash: targetInfo.hash || readSlot.hash || '',
          stopLanguageServers: true,
          ...(auto ? { automatic: true } : {})
        });
        if (!applied?.ok) {
          if (auto && applied?.autoSwitchDeferred) return { autoSwitchDeferred: true };
          if (applied?.mismatch) {
            target.hasCredential = false;
            target.credHash = '';
            target.refreshHash = '';
            writeState(host, state);
            throw new Error(`ไฟล์สำรองข้อมูลรับรองเป็นของ ${applied.actualEmail || 'บัญชีอื่น'} ซึ่งไม่ตรงกับบัญชีปัจจุบัน กรุณาคลิก “เพิ่มบัญชี” แล้วเข้าสู่ระบบบัญชีนั้นอีกครั้ง`);
          }
          throw remoteApplyError(applied, 'บันทึกข้อมูลรับรองของบัญชีระยะไกลไม่สำเร็จ กรุณาลองอีกครั้ง');
        }

        confirmedQuotaEmailByHost.set(hostKey, '');
        target.hasCredential = true;
        if (typeof applied.hash === 'string' && applied.hash) target.credHash = applied.hash;
        const appliedRefreshHash = normalizeRefreshHash(applied.refreshHash) || targetInfo.refreshHash;
        if (appliedRefreshHash) target.refreshHash = appliedRefreshHash;
        target.lastUsedAtMs = ts;
        state.activeId = target.id;
        state.pendingSwitch = {
          targetId: target.id,
          targetEmail: target.email,
          atMs: now(),
          fromLsPids: sanitizePids([...remoteInfo.lsPids, ...sanitizePids(applied.stoppedPids)]),
          ...(!auto ? { manual: true } : {})
        };
        state.lastSwitchAtMs = state.pendingSwitch.atMs;
        if (auto) state.lastAutoSwitchAtMs = ts;
        probeCache.delete(hostKey);
        writeState(host, state);
        observeLedger(host, {
          windowEmail: target.email,
          switchedAtMs: state.lastSwitchAtMs,
          remoteInfo: {
            email: target.email,
            refreshHash: appliedRefreshHash,
            tokenMtimeMs: ts
          }
        });

        return clone({
          ok: true,
          relaunching: false,
          sshReconnectRequired: Boolean(triggerRelaunch),
          remoteSwitchApplied: true,
          stoppedLsPids: sanitizePids(applied.stoppedPids),
          manualRestartRequired: false,
          account: publicAccount(target),
          ...snapshotResponse(host, state, cap)
        });
      });
    },

    renameAccount(host, accountId, alias = '') {
      return withHostLock(host, async () => {
        const state = loadState(host);
        const target = state.accounts.find(a => a.id === accountId);
        if (!target) throw new Error('ไม่พบบัญชีนี้');
        target.alias = String(alias || '').trim().slice(0, 40);
        writeState(host, state);
        const cap = await inspectRemote(host, { force: false });
        return clone({
          ok: true,
          account: publicAccount(target),
          ...snapshotResponse(host, state, cap)
        });
      });
    },

    setDisabled(host, accountId, disabled) {
      return withHostLock(host, async () => {
        const state = loadState(host);
        const target = state.accounts.find(a => a.id === accountId);
        if (!target) throw new Error('ไม่พบบัญชีนี้');
        target.disabled = Boolean(disabled);
        writeState(host, state);
        const cap = await inspectRemote(host, { force: false });
        return clone({
          ok: true,
          account: publicAccount(target),
          ...snapshotResponse(host, state, cap)
        });
      });
    },

    reorderAccounts(host, orderedIds = []) {
      return withHostLock(host, async () => {
        if (!Array.isArray(orderedIds)) throw new Error('พารามิเตอร์การจัดลำดับไม่ถูกต้อง');
        const state = loadState(host);
        const byId = new Map(state.accounts.map(a => [a.id, a]));
        const next = [];
        const seen = new Set();
        for (const id of orderedIds) {
          if (typeof id === 'string' && byId.has(id) && !seen.has(id)) {
            seen.add(id);
            next.push(byId.get(id));
          }
        }
        for (const acct of state.accounts) {
          if (!seen.has(acct.id)) next.push(acct);
        }
        state.accounts = next;
        writeState(host, state);
        const cap = await inspectRemote(host, { force: false });
        return clone({
          ok: true,
          ...snapshotResponse(host, state, cap)
        });
      });
    },

    removeAccount(host, accountId) {
      return withHostLock(host, async () => {
        const state = loadState(host);
        const index = state.accounts.findIndex(a => a.id === accountId);
        if (index < 0) throw new Error('ไม่พบบัญชีนี้');
        if (state.accounts[index].id === state.activeId) {
          throw new Error('กรุณาสลับไปยังบัญชีอื่นก่อนลบบัญชีนี้');
        }
        const removed = vault.remove(targetFor(host, accountId));
        if (!removed?.ok) throw new Error(removed?.error || 'ลบไฟล์สำรองข้อมูลรับรองระยะไกลไม่สำเร็จ กรุณาลองอีกครั้ง');
        state.accounts.splice(index, 1);
        writeState(host, state);
        const cap = await inspectRemote(host, { force: false });
        return clone({
          ok: true,
          ...snapshotResponse(host, state, cap)
        });
      });
    },

    refreshCredentials(host, { accountId = '' } = {}) {
      return withHostLock(host, async () => {
        const state = loadState(host);
        const cap = await inspectRemote(host, { force: true });
        if (!cap.sshManaged) {
          throw new Error(cap.reason || 'โฮสต์ SSH ระยะไกลนี้ไม่รองรับการตรวจสอบคลังข้อมูลรับรอง');
        }
        const ts = now();
        const hasLivePendingSwitch = Boolean(state.pendingSwitch && ts - state.pendingSwitch.atMs < PENDING_SWITCH_TTL_MS);
        const active = state.accounts.find(a => a.id === state.activeId);

        if (active && !hasLivePendingSwitch && (!accountId || accountId === active.id)) {
          const saved = await backupRemoteActive(host, state, active, cap.remoteInfo, { freshLogin: false });
          if (saved?.ok) {
            active.hasCredential = true;
            if (typeof saved.hash === 'string' && saved.hash) active.credHash = saved.hash;
            const savedRefreshHash = normalizeRefreshHash(saved.refreshHash);
            if (savedRefreshHash) active.refreshHash = savedRefreshHash;
          } else {
            const info = readSavedInfo(host, active.id);
            const ownerOk = !active.quarantined && info.exists && emailMatches(info.email, active.email) && !isInvalidatedSlot(active, info) && !conflictingOwner(host, state, active, info);
            active.hasCredential = ownerOk;
            if (!active.quarantined) {
              active.credHash = ownerOk ? (info.hash || '') : '';
              active.refreshHash = ownerOk ? (info.refreshHash || '') : '';
            }
          }
        }

        const targets = accountId
          ? state.accounts.filter(a => a.id === accountId)
          : state.accounts;
        if (accountId && targets.length === 0) throw new Error('ไม่พบบัญชีนี้');

        const seenHashes = new Map();
        const seenRefreshHashes = new Map();
        if (active?.hasCredential && !active.quarantined) {
          if (active.credHash) seenHashes.set(active.credHash, active.id);
          if (active.refreshHash) seenRefreshHashes.set(active.refreshHash, active.id);
        }
        if (accountId) {
          for (const other of state.accounts) {
            if (other.id === accountId || other.id === active?.id || !other.hasCredential || other.quarantined) continue;
            if (other.credHash && !seenHashes.has(other.credHash)) seenHashes.set(other.credHash, other.id);
            if (other.refreshHash && !seenRefreshHashes.has(other.refreshHash)) seenRefreshHashes.set(other.refreshHash, other.id);
          }
        }

        let valid = 0;
        let invalid = 0;
        for (const acct of targets) {
          if (acct.id === active?.id) {
            if (acct.hasCredential && !acct.quarantined) valid++; else invalid++;
            continue;
          }
          const info = readSavedInfo(host, acct.id);
          if (acct.quarantined || !info.exists || !emailMatches(info.email, acct.email) || isInvalidatedSlot(acct, info) || conflictingOwner(host, state, acct, info)) {
            acct.hasCredential = false;
            if (!acct.quarantined) {
              acct.credHash = '';
              acct.refreshHash = '';
            }
            invalid++;
            continue;
          }
          if (
            (info.hash && seenHashes.has(info.hash) && seenHashes.get(info.hash) !== acct.id) ||
            (info.refreshHash && seenRefreshHashes.has(info.refreshHash) && seenRefreshHashes.get(info.refreshHash) !== acct.id)
          ) {
            acct.hasCredential = false;
            acct.credHash = '';
            acct.refreshHash = '';
            invalid++;
            continue;
          }
          acct.hasCredential = true;
          if (info.hash) {
            acct.credHash = info.hash;
            seenHashes.set(info.hash, acct.id);
          }
          if (info.refreshHash) {
            acct.refreshHash = info.refreshHash;
            seenRefreshHashes.set(info.refreshHash, acct.id);
          }
          valid++;
        }

        writeState(host, state);
        return clone({
          ok: true,
          checked: targets.length,
          valid,
          invalid,
          ...(accountId ? { account: publicAccount(targets[0]) } : {}),
          ...snapshotResponse(host, state, cap)
        });
      });
    },

    refreshLocalQuotas(host, { accountId = '' } = {}) {
      return withHostLock(host, async () => {
        const state = loadState(host);
        const ts = now();
        const cap = await inspectRemote(host, { force: false });
        if (!cap.sshManaged && !state.accounts.length) {
          return clone({
            ok: true,
            updatedBuckets: 0,
            ...snapshotResponse(host, state, cap)
          });
        }
        const targets = accountId
          ? state.accounts.filter(a => a.id === accountId)
          : state.accounts;
        if (accountId && targets.length === 0) throw new Error('ไม่พบบัญชีนี้');
        let updatedBuckets = 0;
        for (const acct of targets) {
          if (acct.id === state.activeId) continue;
          for (const group of acct.groups || []) {
            for (const bucket of group.buckets || []) {
              const snapshotAfterReset = Number.isFinite(acct.syncedAtMs) && Number.isFinite(bucket.resetTimeMs) && acct.syncedAtMs >= bucket.resetTimeMs;
              if (Number.isFinite(bucket.resetTimeMs) && !snapshotAfterReset && ts >= bucket.resetTimeMs && bucket.remainingFraction != null && bucket.remainingFraction < 1) {
                bucket.remainingFraction = 1;
                updatedBuckets++;
              }
            }
          }
        }
        if (state.accounts.length) writeState(host, state);
        return clone({
          ok: true,
          updatedBuckets,
          ...snapshotResponse(host, state, cap)
        });
      });
    },

    async pickAutoSwitch(host, depletedGroupKey = '', { activeModel = '', autoSwitchQuotaGroup = 'any', canAutoSwitch = null } = {}) {
      const cap = await inspectRemote(host, { force: true });
      if (!cap.sshManaged) {
        return clone({ candidate: null, candidates: [], cooldownRemainingMs: 0, isRemoteSsh: true, sshHost: String(host?.host ?? host ?? '').trim(), sshManaged: false });
      }
      if (cap.remoteInfo.lsPids.length !== 1 || (canAutoSwitch && !(await canAutoSwitch(cap.remoteInfo.credentialScopes)))) {
        return { candidate: null, candidates: [], autoSwitchDeferred: true };
      }
      const state = loadState(host);
      const ts = now();
      const elapsed = ts - (state.lastAutoSwitchAtMs || 0);
      const cooldownRemainingMs = elapsed < AUTO_SWITCH_COOLDOWN_MS ? AUTO_SWITCH_COOLDOWN_MS - elapsed : 0;
      const ranked = rankAutoSwitchCandidates(state.accounts, state.activeId, depletedGroupKey, ts, 0.05, { activeModel, autoSwitchQuotaGroup });
      const candidates = ranked.map(item => publicAccount(item.acct));
      const candidate = candidates[0] || null;
      return clone({
        candidate,
        candidates,
        cooldownRemainingMs,
        isRemoteSsh: true,
        sshHost: String(host?.host ?? host ?? '').trim(),
        sshManaged: true
      });
    }
  };
}
