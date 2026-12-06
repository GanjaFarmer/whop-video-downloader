import "./site-config.js";

function stableTrialIntentValue(value) {
  if (value == null) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value).trim();
  }
  return '';
}

function hashTrialIntentKey(input) {
  const text = String(input || 'download');
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function collectTrialIntentParts(value, parts = []) {
  if (!value || parts.length >= 8) return parts;
  if (typeof value === 'string') {
    parts.push(value);
    return parts;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 4)) collectTrialIntentParts(item, parts);
    return parts;
  }
  if (typeof value !== 'object') return parts;
  const keys = [
    'assetKey', 'downloadIntentId', 'videoId', 'id', 'postId', 'mediaId', 'itemId',
    'url', 'downloadUrl', 'videoUrl', 'src', 'permalink', 'pageUrl', 'title', 'filename', 'fileName',
  ];
  for (const key of keys) {
    const part = stableTrialIntentValue(value[key]);
    if (part) parts.push(part);
    if (parts.length >= 8) return parts;
  }
  for (const key of ['asset', 'videoInfo', 'embedInfo', 'selectedFormat', 'format', 'playlistVideo']) {
    if (value[key]) collectTrialIntentParts(value[key], parts);
    if (parts.length >= 8) return parts;
  }
  return parts;
}

// Authorization is never cached or shared between executions: every execution builds a fresh
// context (with its own downloadIntentId) and calls the auth boundary. assetKey only describes
// the asset; it must never be used as a client-side authorization grant.
function buildTrialDownloadAccessContext(...sources) {
  const parts = [];
  for (const source of sources) collectTrialIntentParts(source, parts);
  const rawKey = parts.filter(Boolean).join('|').slice(0, 1000) || ('download|' + Date.now());
  const assetKey = 'asset:' + hashTrialIntentKey(rawKey);
  return {
    downloadIntentId: 'intent:' + assetKey + ':' + Date.now().toString(36) + ':' + Math.random().toString(36).slice(2, 8),
    assetKey,
    operationType: 'download',
    metadata: { source: 'extension-background' },
    // The detector's provider name (videoInfo / embedInfo .platform) for the download funnel's source
    // field; Auth maps it to a slug and the site's own player to "native". Never sent to /trial/*.
    downloadSource:
      sources
        .map((s) => (s && typeof s === 'object' ? s.platform || s.videoInfo?.platform || s.video?.platform || s.embedInfo?.platform : null))
        .find((value) => typeof value === 'string' && value.trim()) || null,
  };
}

async function ensureTrialDownloadAccess(...sources) {
  const context = buildTrialDownloadAccessContext(...sources);
  if (globalThis.Auth?.ensureDownloadAccess) {
    return trialReservationTracker.holdAccess(await globalThis.Auth.ensureDownloadAccess(withTrialReservation(context)));
  }
  if (globalThis.Auth?.checkActivationStatus) {
    const status = await globalThis.Auth.checkActivationStatus();
    if (!status?.isActivated) throw new Error('Please sign in to continue.');
    return { ok: true, mode: status?.mode || null, remaining: status?.remaining ?? null, ...context };
  }
  throw new Error('Auth is not available.');
}
import "./logger.js";
import "./auth.js";
import { createTrialReservationTracker, withTrialReservation } from './trial-reservation.js';
// Settles serp-auth trial reservations on Chrome's own download outcome (trial-reservation.js).
const trialReservationTracker = createTrialReservationTracker();
// trial:early-release:start
// Early-failure release (owner decision 2026-10-27). ensureTrialDownloadAccess() opens an
// access-scoped trial hold that the next Chrome file this extension creates settles. A download that
// failed or was cancelled before Chrome created any file used to keep that hold until the 3 h sweep.
// The access is remembered per queue id; when the registry marks the download failed or cancelled,
// the hold is linked to that id and settled through settleApp(), which releases at once only while
// the hold has no Chrome file. A hold that has a file is still decided by Chrome (success-only
// charging, one charge per file). The link is made only at that moment, so the worker-restart
// recovery of open holds is unchanged.
const TRIAL_EARLY_RELEASE_MAX = 200;
const trialAccessByDownloadId = new Map();
function rememberTrialAccess(downloadId, access) {
  if (downloadId == null || downloadId === '' || !access || typeof access !== 'object') return;
  const key = String(downloadId);
  trialAccessByDownloadId.delete(key);
  trialAccessByDownloadId.set(key, access);
  while (trialAccessByDownloadId.size > TRIAL_EARLY_RELEASE_MAX) trialAccessByDownloadId.delete(trialAccessByDownloadId.keys().next().value);
}
// A failure that names its own telemetry code (error.trialErrorCode, e.g. hls_stalled) reports
// it with the release; the server release reason stays download_failed.
function trialFailureCode(error) {
  const code = error && typeof error === 'object' ? error.trialErrorCode : null;
  return typeof code === 'string' && /^[a-z0-9_]{1,40}$/.test(code) ? code : undefined;
}
function releaseTrialAccessWithoutFile(access, appId, outcome, errorCode) {
  try {
    if (access && typeof access === 'object' && trialReservationTracker.linkAccess(access, appId)) {
      void trialReservationTracker.settleApp(appId, outcome === 'cancelled' ? 'cancelled' : 'failed', undefined, errorCode);
    }
  } catch (_) {}
}
function releaseTrialHoldWithoutFile(downloadId, outcome, errorCode) {
  if (downloadId == null || downloadId === '') return;
  const key = String(downloadId);
  const access = trialAccessByDownloadId.get(key);
  if (!access) return;
  trialAccessByDownloadId.delete(key);
  releaseTrialAccessWithoutFile(access, 'trial-release:' + key, outcome, errorCode);
}
// An access that never reached the queue (registration or routing failed after Auth answered).
function releaseUnqueuedTrialAccess(access) {
  if (!access || typeof access !== 'object') return;
  releaseTrialAccessWithoutFile(access, 'trial-release:unqueued:' + (access.downloadIntentId || access.reservationId || Date.now().toString(36)), 'failed');
}
function observeTrialEarlyRelease(registry) {
  if (!registry || registry.__trialEarlyReleaseObserved) return registry;
  for (const [method, outcome] of [['markFailed', 'failed'], ['markCancelled', 'cancelled']]) {
    const original = registry[method];
    if (typeof original !== 'function') continue;
    registry[method] = function markWithTrialEarlyRelease(downloadId, ...rest) {
      const result = original.call(this, downloadId, ...rest);
      releaseTrialHoldWithoutFile(downloadId, outcome, outcome === 'failed' ? trialFailureCode(rest[0]) : undefined);
      return result;
    };
  }
  registry.__trialEarlyReleaseObserved = true;
  return registry;
}
// trial:early-release:end
import { set, get, remove } from "./indexed-db.js";
import { DownloadTaskRegistry, ACTIVE_DOWNLOAD_ERROR, MISSING_ASSET_KEY_ERROR } from "./download-manager/download-task-registry.js";

// Ensure auth messages (auth/check, etc) are handled even if popup opens before any download starts.
try {
  if (!globalThis.__serpAuthListenerInstalled) {
    globalThis.__serpAuthListenerInstalled = true;
    globalThis.Auth?.registerAuthMessageListener?.();
  }
} catch (_) {}

// Browser-compatible Whop downloader following the original strategy
console.log(" Background script starting...");

const downloadMonitors = new Map();

// Lightweight log gating for noisy environments
const __BG_LOG_LEVELS = { silent: 0, error: 1, warn: 2, info: 3, debug: 4 };
let __bgLogLevel = 'info';
function __bgShouldLog(level) {
  const lv = __BG_LOG_LEVELS[String(level)||''] ?? 0;
  const cur = __BG_LOG_LEVELS[String(__bgLogLevel)||''] ?? 0;
  return lv <= cur;
}
function bgLog(level, ...args) {
  try { if (__bgShouldLog(level)) console.log(...args); } catch {}
}
try {
  chrome?.storage?.local?.get?.(['whoppLogLevel','WHOPP_LOG_LEVEL'], (d)=>{
    const v = (d?.whoppLogLevel || d?.WHOPP_LOG_LEVEL || '').toString().toLowerCase();
    if (__BG_LOG_LEVELS.hasOwnProperty(v)) __bgLogLevel = v;
  });
  chrome?.storage?.onChanged?.addListener?.((changes, area)=>{
    try {
      if (area !== 'local') return;
      if (changes?.whoppLogLevel) {
        const v = String(changes.whoppLogLevel.newValue||'').toLowerCase();
        if (__BG_LOG_LEVELS.hasOwnProperty(v)) __bgLogLevel = v;
      }
      if (changes?.WHOPP_LOG_LEVEL) {
        const v = String(changes.WHOPP_LOG_LEVEL.newValue||'').toLowerCase();
        if (__BG_LOG_LEVELS.hasOwnProperty(v)) __bgLogLevel = v;
      }
    } catch {}
  });
} catch {}

function normalizeWhoppUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('blob:') || trimmed.startsWith('data:')) return null;
  try {
    return new URL(trimmed, 'https://whop.com').href;
  } catch (_) {
    return null;
  }
}

// Recognize common Whop-hosted media plus Mux (HLS) endpoints
const WHOPP_MEDIA_HOST_HINTS = ['whop', 'whopp', 'mux.com', 'stream.mux'];
const WHOPP_EXTENSIONS = ['.mp4', '.m4v', '.mov', '.webm', '.mpg', '.mpeg', '.m3u8', '.mpd'];

function isWhoppMediaUrl(url) {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (WHOPP_MEDIA_HOST_HINTS.some((hint) => host.includes(hint))) return true;
    const pathname = parsed.pathname.toLowerCase();
    return WHOPP_EXTENSIONS.some((ext) => pathname.endsWith(ext));
  } catch (_) {
    return false;
  }
}

function slugifyWhoppTitle(title = '') {
  if (!title) return 'whop-video';
  return title
    .replace(/[\s]+/g, ' ')
    .trim()
    .replace(/[\u{1F300}-\u{1FAFF}\u{2700}-\u{27BF}]/gu, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, '_')
    .slice(0, 120) || 'whop-video';
}

function sanitizeWhoppFileName(name = 'whop-video.mp4') {
  return name
    .replace(/[\0-\x1F\x7F]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^\./, '')
    || 'whop-video.mp4';
}

function inferWhoppAssetType(asset = {}) {
  const hinted = String(asset?.type || '').toLowerCase();
  if (hinted === 'video' || hinted === 'image' || hinted === 'text') return hinted;

  const hasText = typeof asset?.text === 'string' && asset.text.trim().length > 0;
  if (hasText && !(asset?.url || asset?.downloadUrl)) return 'text';

  const normalized = normalizeWhoppUrl(asset?.url || asset?.downloadUrl || '');
  if (normalized) {
    const lower = normalized.toLowerCase();
    if (/\.(?:png|jpe?g|gif|webp|avif|bmp|svg)(?:$|[?#])/i.test(lower)) return 'image';
  }

  return 'video';
}

function inferWhoppExtension(url, fallback = 'bin') {
  try {
    const pathname = new URL(url).pathname || '';
    const match = pathname.match(/\.([a-z0-9]{2,6})(?:$|[?#])/i);
    if (match?.[1]) return String(match[1]).toLowerCase();
  } catch (_) {}
  return fallback;
}

function buildWhoppAssetFilename(asset = {}, type = 'video') {
  const title = (asset?.title && String(asset.title).trim()) || (type === 'text' ? 'Whop Notes' : 'Whop Asset');
  const slug = slugifyWhoppTitle(title);

  if (type === 'text') {
    return sanitizeWhoppFileName(`${slug}.txt`);
  }

  const normalizedUrl = normalizeWhoppUrl(asset?.url || asset?.downloadUrl || '');
  const fallbackExt = type === 'image' ? 'jpg' : 'mp4';
  const ext = inferWhoppExtension(normalizedUrl, fallbackExt);
  const safeExt = /^[a-z0-9]{2,6}$/i.test(ext) ? ext : fallbackExt;
  return sanitizeWhoppFileName(`${slug}.${safeExt}`);
}

function buildWhoppTextDocument(asset = {}) {
  const lines = [];
  const title = String(asset?.title || 'Whop Notes').trim() || 'Whop Notes';
  const text = String(asset?.text || '').trim();
  const permalink = String(asset?.permalink || '').trim();
  const pageUrl = String(asset?.pageUrl || '').trim();

  lines.push(title);
  lines.push('='.repeat(Math.max(8, Math.min(80, title.length))));
  lines.push('');
  if (permalink) {
    lines.push(`Source: ${permalink}`);
    lines.push('');
  }
  lines.push(text || '(No text content)');
  lines.push('');
  if (pageUrl) lines.push(`Captured from: ${pageUrl}`);
  lines.push(`Saved at: ${new Date().toISOString()}`);
  return lines.join('\n');
}

function buildTextDataUrl(text) {
  return `data:text/plain;charset=utf-8,${encodeURIComponent(String(text || ''))}`;
}

async function startWhoppAssetDownload(asset = {}) {
  const type = inferWhoppAssetType(asset);
  const filename = buildWhoppAssetFilename(asset, type);

  if (type === 'text') {
    const payload = buildWhoppTextDocument(asset);
    const downloadId = await chrome.downloads.download({
      url: buildTextDataUrl(payload),
      filename,
      conflictAction: 'uniquify',
      saveAs: false,
    });
    return { downloadId, fileName: filename, type };
  }

  const url = normalizeWhoppUrl(asset?.url || asset?.downloadUrl || '');
  if (!url) throw new Error('No valid asset URL provided');

  const downloadId = await chrome.downloads.download({
    url,
    filename,
    conflictAction: 'uniquify',
    saveAs: false,
  });
  return { downloadId, fileName: filename, type };
}

function generateWhoppId(url, fallback = '') {
  const base = String(url || fallback || Math.random().toString(36));
  let hash = 0;
  for (let i = 0; i < base.length; i += 1) {
    hash = (hash * 31 + base.charCodeAt(i)) >>> 0;
  }
  return `whopp_${hash.toString(16)}`;
}

function formatSpeed(bytesReceived, startTime) {
  if (!bytesReceived || !startTime) return '';
  const elapsedSeconds = (Date.now() - startTime) / 1000;
  if (elapsedSeconds <= 0) return '';
  const bytesPerSecond = bytesReceived / elapsedSeconds;
  if (bytesPerSecond >= 1024 * 1024) {
    return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
  }
  return `${(bytesPerSecond / 1024).toFixed(1)} KB/s`;
}

async function updateDownloadProgress(queueId, filename, downloaded, total, progress, status, speed = '', extra = {}) {
  const id = queueId != null ? String(queueId) : null;
  try {
    if (id) {
      await updateGlobalDownloadState(id, {
        filename,
        downloaded,
        total,
        progress,
        status,
        isCompleted: !!extra.isCompleted,
        isCancelled: !!extra.isCancelled,
        awaitingUserInteraction: !!extra.awaitingUserInteraction,
      });
    }
  } catch (_) {}

  try {
    if (id) {
      sendProgressToContentScript(id, filename, downloaded, total, progress, status, { speed, ...extra });
    }
  } catch (_) {}
}

async function downloadFile(url, fileName, options = {}) {
  const { utils = null, abortSignal = null, queueDownloadId = null } = options || {};
  const safeFileName = sanitizeWhoppFileName(fileName || 'whop-video.mp4');
  const queueId = queueDownloadId != null ? String(queueDownloadId) : null;
  const context = { filename: safeFileName };
  activeDownloads += 1;

  try {
    bgLog('info', ' Initiating direct chrome.downloads request', {
      url,
      fileName: safeFileName,
      queueId,
    });
  } catch (_) {}

  const monitor = {
    queueId,
    filename: safeFileName,
    utils,
    startTime: Date.now(),
    bytesReceived: 0,
    totalBytes: 0,
    lastProgress: 0,
    pollTimer: null,
    abortHandler: null,
    finished: false,
    resolve: null,
    reject: null,
  };

  const notifyProgress = (percentage, status, extra = {}) => {
    const rawPercentage = Number(percentage);
    const bounded = Number.isFinite(rawPercentage) ? Math.max(0, Math.min(100, rawPercentage)) : 0;
    const isComplete = !!extra.isCompleted || String(status || '').toLowerCase() === 'completed';
    const safePercentage = isComplete ? 100 : Math.max(monitor.lastProgress || 0, bounded);
    monitor.lastProgress = safePercentage;

    try {
      if (utils?.sendProgressUpdate) {
        utils.sendProgressUpdate(safePercentage, status, formatSpeed(monitor.bytesReceived, monitor.startTime), context);
      }
    } catch (_) {}
    try {
      bgLog('debug', ' Progress update', {
        queueId,
        percentage: safePercentage,
        status,
        extra,
        bytesReceived: monitor.bytesReceived,
        totalBytes: monitor.totalBytes,
      });
    } catch (_) {}
    updateDownloadProgress(queueId, safeFileName, monitor.bytesReceived, monitor.totalBytes, safePercentage, status, formatSpeed(monitor.bytesReceived, monitor.startTime), extra);
  };

  const refreshProgressFromDownloadItem = (item) => {
    if (!item || monitor.finished) return;
    const bytesReceived = Number(item.bytesReceived);
    const totalBytes = Number(item.totalBytes);
    if (Number.isFinite(bytesReceived) && bytesReceived >= 0) {
      monitor.bytesReceived = Math.max(monitor.bytesReceived, bytesReceived);
    }
    if (Number.isFinite(totalBytes) && totalBytes > 0) {
      monitor.totalBytes = Math.max(monitor.totalBytes, totalBytes);
    }

    if (monitor.totalBytes > 0 && monitor.bytesReceived > 0) {
      const pct = Math.min(95, (monitor.bytesReceived / Math.max(1, monitor.totalBytes)) * 100);
      notifyProgress(pct, 'Downloading...');
      return;
    }

    const elapsedSeconds = Math.max(0, (Date.now() - monitor.startTime) / 1000);
    const bytesFactor = monitor.bytesReceived > 0 ? Math.log10(monitor.bytesReceived + 1) * 8 : 0;
    const timeFactor = Math.min(35, elapsedSeconds * 1.8);
    const syntheticPct = Math.min(94, 12 + bytesFactor + timeFactor);
    if (syntheticPct > (monitor.lastProgress || 0) + 0.25) {
      notifyProgress(syntheticPct, 'Downloading...');
    }
  };

  const stopProgressPolling = () => {
    if (!monitor.pollTimer) return;
    clearInterval(monitor.pollTimer);
    monitor.pollTimer = null;
  };

  const startProgressPolling = () => {
    if (monitor.pollTimer || !monitor.downloadId) return;
    monitor.pollTimer = setInterval(() => {
      if (monitor.finished || !monitor.downloadId) return;
      try {
        chrome.downloads.search({ id: monitor.downloadId }, (items) => {
          if (chrome.runtime.lastError || monitor.finished) return;
          const item = items?.[0];
          if (!item) return;

          refreshProgressFromDownloadItem(item);

          if (item.state === 'complete') {
            monitor.finish?.();
          } else if (item.state === 'interrupted') {
            monitor.fail?.(new Error(item.error || 'Download interrupted'));
          }
        });
      } catch (_) {}
    }, 650);
  };

  monitor.notifyProgress = notifyProgress;

  notifyProgress(5, 'Preparing download...');

  try {
    const downloadId = await new Promise((resolve, reject) => {
      monitor.resolve = resolve;
      monitor.reject = reject;

      chrome.downloads.download(
        {
          url,
          filename: safeFileName,
          conflictAction: 'uniquify',
          saveAs: false,
        },
        (id) => {
          if (chrome.runtime.lastError || !id) {
            reject(new Error(chrome.runtime.lastError?.message || 'Failed to start download'));
            return;
          }
          monitor.downloadId = id;
          downloadMonitors.set(id, monitor);
          startProgressPolling();
          if (queueId) {
            try { downloadTaskRegistry.attachChromeDownload(queueId, id); } catch (_) {}
          }

          if (abortSignal) {
            const onAbort = () => {
              try { chrome.downloads.cancel(id, () => {}); } catch (_) {}
              const abortError = new DOMException('Download aborted', 'AbortError');
              if (typeof monitor.fail === 'function') {
                monitor.fail(abortError);
              } else {
                reject(abortError);
              }
            };
            monitor.abortHandler = onAbort;
            abortSignal.addEventListener('abort', onAbort, { once: true });
          }

          resolve(id);
          try {
            bgLog('info', ' chrome.downloads started', {
              queueId,
              chromeDownloadId: id,
            });
          } catch (_) {}
        }
      );
    });

    notifyProgress(10, 'Downloading...');

    await new Promise((resolve, reject) => {
      monitor.finish = () => {
        if (monitor.finished) return;
        monitor.finished = true;
        stopProgressPolling();
        downloadMonitors.delete(monitor.downloadId);
        if (abortSignal && monitor.abortHandler) {
          abortSignal.removeEventListener('abort', monitor.abortHandler);
        }
        notifyProgress(100, 'Completed', { isCompleted: true });
        try { utils?.sendDownloadComplete?.(`Download completed: ${safeFileName}`); } catch (_) {}
        sendDownloadComplete(`Download completed: ${safeFileName}`);
        try { bgLog('info', ' chrome.downloads completed', { queueId, chromeDownloadId: downloadId, bytesReceived: monitor.bytesReceived, totalBytes: monitor.totalBytes }); } catch (_) {}
        resolve({ downloadId, fileName: safeFileName });
      };

      monitor.fail = (error) => {
        if (monitor.finished) return;
        monitor.finished = true;
        stopProgressPolling();
        downloadMonitors.delete(monitor.downloadId);
        if (abortSignal && monitor.abortHandler) {
          abortSignal.removeEventListener('abort', monitor.abortHandler);
        }
        const message = error?.message || 'Download failed';
        const wasCancelled = error?.name === 'AbortError';
        const statusText = wasCancelled ? 'Cancelled' : `Failed: ${message}`;
        const pct = monitor.totalBytes > 0 ? Math.min(95, (monitor.bytesReceived / Math.max(1, monitor.totalBytes)) * 100) : 0;
        notifyProgress(pct, statusText, { isCancelled: wasCancelled });
        try { utils?.sendDownloadError?.(message); } catch (_) {}
        sendDownloadError(message);
        try { bgLog('warn', ' chrome.downloads failed', { queueId, chromeDownloadId: monitor.downloadId, error: message }); } catch (_) {}
        reject(error instanceof Error ? error : new Error(message));
      };

    });
  } finally {
    stopProgressPolling();
    activeDownloads = Math.max(0, activeDownloads - 1);
  }
}

// Offscreen document management for FastStream/MediaBunny processing
let offscreenCreated = false;
let activeDownloads = 0;
let downloadCancelled = false;
// Track cancellations per item (if Download Manager sends specific ids)
const __dmCancelledIds = new Set();
let __dmCurrentId = null;
let __dmCurrentName = null;

// Linger completed entries in UI before cleanup (ms)
const COMPLETE_LINGER_MS = 2500;

// Centralized queue/registry (staged rollout)
const maxConcurrentDownloads = 3;
const downloadTaskRegistry = new DownloadTaskRegistry({ maxConcurrent: maxConcurrentDownloads });
observeTrialEarlyRelease(downloadTaskRegistry);
// Track offscreen merge requests by queue download id for cancellation
const offscreenRequestsByDownloadId = new Map(); // id -> Set(requestId)

function registerOffscreenRequest(downloadId, requestId) {
  try {
    if (!downloadId || !requestId) return;
    const id = String(downloadId);
    const set = offscreenRequestsByDownloadId.get(id) || new Set();
    set.add(String(requestId));
    offscreenRequestsByDownloadId.set(id, set);
  } catch (_) {}
}

function clearOffscreenRequest(downloadId, requestId) {
  try {
    if (!downloadId || !requestId) return;
    const id = String(downloadId);
    const set = offscreenRequestsByDownloadId.get(id);
    if (!set) return;
    set.delete(String(requestId));
    if (set.size === 0) offscreenRequestsByDownloadId.delete(id);
  } catch (_) {}
}
// Base utils used by isolated utils (proxies to existing functions)
const baseDownloadUtils = {
  sendProgressUpdate: (percentage, status, speed = '', extra = {}) => {
    try {
      const context = extra && typeof extra === 'object' ? extra : {};
      sendProgressToPopup(percentage, status, speed);
      if (context.downloadId) {
        try { downloadTaskRegistry.updateProgress(String(context.downloadId), { percentage, status, speed }); } catch {}
        try { updateGlobalDownloadState(String(context.downloadId), { filename: context.filename, progress: percentage, status, downloaded: context.downloaded, total: context.total }); } catch {}
      }
    } catch {}
  },
  sendProgressToContentScript: (downloadId, filename, downloaded, total, progress, status, extra = {}) => {
    try { sendProgressToContentScript(downloadId, filename, downloaded, total, progress, status, extra); } catch {}
  },
  sendDownloadComplete: (message) => { try { sendDownloadComplete(message); } catch {} },
  sendDownloadError: (message) => { try { sendDownloadError(message); } catch {} },
  sendDownloadCancelled: (message) => { try { sendDownloadCancelled(message); } catch {} },
};

function createIsolatedUtils(downloadId) {
  const id = downloadId != null ? String(downloadId) : null;
  return {
    currentDownloadId: id,
    sendProgressUpdate: (percentage, status, speed = '', extra = {}) => {
      const context = { ...(extra || {}), downloadId: id };
      baseDownloadUtils.sendProgressUpdate(percentage, status, speed, context);
    },
    sendProgressToContentScript: (filename, downloaded = 0, total = 0, progress = 0, status = 'Downloading...', extra = {}) => {
      if (!id) return;
      baseDownloadUtils.sendProgressToContentScript(id, filename, downloaded, total, progress, status, extra);
    },
    sendDownloadComplete: (message) => baseDownloadUtils.sendDownloadComplete(message),
    sendDownloadError: (message) => baseDownloadUtils.sendDownloadError(message),
    sendDownloadCancelled: (message) => baseDownloadUtils.sendDownloadCancelled(message),
  };
}
// Minimal shared state sanitization/pruning (staged)
const DM_STORAGE_KEY = 'downloadManagerGlobalState';
const __dmLastStorageSync = new Map();

function canSyncDownloadState() {
  try { return typeof chrome !== 'undefined' && chrome?.storage?.local; } catch (_) { return false; }
}

function sanitizeDownloadState(rawState) {
  const fallback = { downloads: {}, isCollapsed: false, lastUpdate: Date.now() };
  if (!rawState || typeof rawState !== 'object') return fallback;
  const out = { downloads: {}, isCollapsed: !!rawState.isCollapsed, lastUpdate: rawState.lastUpdate || Date.now() };
  try {
    const entries = rawState.downloads && typeof rawState.downloads === 'object' ? rawState.downloads : {};
    for (const [id, info] of Object.entries(entries)) {
      if (!info || typeof info !== 'object') continue;
      const statusText = typeof info.status === 'string' ? info.status : 'Downloading...';
      const normalized = {
        id: String(id),
        filename: info.filename || 'Video',
        progress: Number.isFinite(info.progress) ? Math.max(0, Math.min(100, info.progress)) : 0,
        status: statusText,
        downloaded: Number.isFinite(info.downloaded) ? Math.max(0, info.downloaded) : 0,
        total: Number.isFinite(info.total) ? Math.max(0, info.total) : 0,
        speed: typeof info.speed === 'string' ? info.speed : '',
        isCompleted: !!info.isCompleted,
        isCancelled: !!info.isCancelled,
        awaitingUserInteraction: !!info.awaitingUserInteraction,
        completedAt: info.completedAt || null,
        lastUpdate: info.lastUpdate || rawState.lastUpdate || Date.now(),
        startTime: info.startTime || Date.now(),
      };
      if (normalized.isCompleted || normalized.isCancelled) normalized.awaitingUserInteraction = false;
      out.downloads[normalized.id] = normalized;
    }
  } catch (_) {}
  return out;
}

async function getPersistedDownloadState() {
  if (!canSyncDownloadState()) return sanitizeDownloadState(null);
  try {
    const result = await chrome.storage.local.get([DM_STORAGE_KEY]);
    return sanitizeDownloadState(result?.[DM_STORAGE_KEY] || null);
  } catch (_) {
    return sanitizeDownloadState(null);
  }
}

async function persistDownloadState(state) {
  if (!canSyncDownloadState()) return;
  try {
    await chrome.storage.local.set({ [DM_STORAGE_KEY]: sanitizeDownloadState(state) });
  } catch (_) {}
}

function isStaleDownloadEntry(info, now = Date.now()) {
  if (!info || typeof info !== 'object') return true;
  const lastUpdate = info.lastUpdate || 0;
  const status = (info.status || '').toLowerCase();
  const isCompleted = !!info.isCompleted || status.includes('completed');
  const isCancelled = !!info.isCancelled || status.includes('cancelled') || status.includes('canceled');
  const isFailed = status.includes('failed') || status.includes('error') || status.includes('interrupted');
  if (isCompleted || isCancelled || isFailed) return now - lastUpdate > 12 * 60 * 60 * 1000; // 12h
  return now - lastUpdate > 2 * 60 * 60 * 1000; // 2h
}

function pruneDownloadEntries(downloads, now = Date.now()) {
  const out = {};
  if (!downloads || typeof downloads !== 'object') return out;
  for (const [id, info] of Object.entries(downloads)) {
    if (isStaleDownloadEntry(info, now)) { __dmLastStorageSync.delete(String(id)); continue; }
    out[id] = info;
  }
  return out;
}

async function pruneGlobalDownloadStateNow() {
  if (!canSyncDownloadState()) return;
  try {
    const state = await getPersistedDownloadState();
    const now = Date.now();
    const before = Object.keys(state.downloads || {});
    const pruned = pruneDownloadEntries(state.downloads || {}, now);
    if (before.length !== Object.keys(pruned).length) {
      await persistDownloadState({ ...state, downloads: pruned, lastUpdate: now });
    }
  } catch (e) {
    console.warn(' Failed to prune global state:', e?.message || e);
  }
}

setTimeout(() => { try { pruneGlobalDownloadStateNow(); } catch (_) {} }, 500);

async function removeDownloadManagerStorageEntry(downloadId) {
  if (!downloadId || !canSyncDownloadState()) return;
  try {
    const state = await getPersistedDownloadState();
    const downloads = { ...(state.downloads || {}) };
    delete downloads[String(downloadId)];
    await persistDownloadState({ ...state, downloads, lastUpdate: Date.now() });
  } catch (_) {}
}

async function updateGlobalDownloadState(downloadId, payload = {}) {
  if (!downloadId || !canSyncDownloadState()) return;
  const id = String(downloadId);
  try {
    const state = await getPersistedDownloadState();
    const previous = state.downloads?.[id] || {};
    const nextProgress = typeof payload.progress === 'number' && Number.isFinite(payload.progress)
      ? Math.max(previous.progress || 0, payload.progress)
      : (previous.progress || 0);
    const status = payload.status || previous.status || 'Downloading...';
    const entry = {
      ...previous,
      id,
      filename: payload.filename || previous.filename || 'Video',
      downloaded: typeof payload.downloaded === 'number' ? payload.downloaded : (previous.downloaded || 0),
      total: typeof payload.total === 'number' ? payload.total : (previous.total || 0),
      progress: nextProgress,
      status,
      awaitingUserInteraction: !!payload.awaitingUserInteraction,
      isCompleted: !!payload.isCompleted,
      isCancelled: !!payload.isCancelled,
      lastUpdate: Date.now(),
      startTime: previous.startTime || Date.now(),
      completedAt: payload.isCompleted ? (previous.completedAt || Date.now()) : (previous.completedAt || null),
    };
    const downloads = { ...(state.downloads || {}), [id]: entry };
    await persistDownloadState({ ...state, downloads, lastUpdate: Date.now() });
  } catch (_) {}
}

async function cancelDownload(downloadId, reason = 'Cancelled by user') {
  if (downloadId == null) return false;
  let id = String(downloadId);
  // Resolve queue id if a Chrome download id or alias was provided
  try {
    if (/^\d+$/.test(id)) {
      const mapped = downloadTaskRegistry.getDownloadIdForChromeId(Number(id));
      if (mapped) id = String(mapped);
    }
    const aliasMapped = downloadTaskRegistry.getDownloadIdForAlias(id);
    if (aliasMapped) id = String(aliasMapped);
  } catch (_) {}

  const entry = downloadTaskRegistry.get(id);

  try {
    if (entry) {
      if (entry.abortController && !entry.abortController.signal.aborted) {
        try { entry.abortController.abort(new Error(reason)); } catch (_) {}
      }
      // Cancel any native chrome downloads mapped to this task
      if (entry.chromeDownloadIds && entry.chromeDownloadIds.size > 0) {
        for (const chromeId of Array.from(entry.chromeDownloadIds)) {
          try { chrome.downloads.cancel(Number(chromeId), () => {}); } catch (_) {}
        }
      }
    } else if (/^\d+$/.test(String(downloadId))) {
      // If we were given a bare chrome download id with no registry entry, cancel it directly
      try { chrome.downloads.cancel(Number(downloadId), () => {}); } catch (_) {}
    }

    // Cancel any outstanding offscreen merge requests for this (queue or dm) id
    const reqs = offscreenRequestsByDownloadId.get(id) || offscreenRequestsByDownloadId.get(String(downloadId));
    if (reqs && reqs.size > 0) {
      for (const reqId of Array.from(reqs)) {
        try { chrome.runtime.sendMessage({ type: 'CANCEL_OFFSCREEN_REQUEST', requestId: String(reqId) }); } catch (_) {}
      }
    }

    // Notify in-page Download Manager to reflect cancellation immediately
    try { await sendDownloadManagerMessage({ action: 'cancelDownload', downloadId: id }); } catch (_) {}
  } catch (_) {}

  if (entry) {
    try {
      await handleDownloadCompletion(id, { success: false, id, cancelled: true, error: new Error(reason) });
    } catch (_) {}
    return true;
  } else {
    // If no registry entry, still attempt to update/remove any persisted DM entry
    try {
      await updateGlobalDownloadState(String(downloadId), { status: 'Cancelled', isCancelled: true, progress: 0 });
      await removeDownloadManagerStorageEntry(String(downloadId));
      try { await sendDownloadManagerMessage({ action: 'hideDownloadProgress', downloadId: String(downloadId) }); } catch (_) {}
    } catch (_) {}
    return true;
  }
}

function queueDownload(taskPayload = {}, reservation = null) {
  const videoInfo = taskPayload.videoInfo && typeof taskPayload.videoInfo === 'object'
    ? { ...taskPayload.videoInfo }
    : { ...taskPayload };
  const entry = downloadTaskRegistry.registerDownload({ videoInfo, reservation });
  try {
    bgLog('info', ' Queued Whop download request', {
      queueId: entry.id,
      title: videoInfo.title,
      url: videoInfo.downloadUrl || videoInfo.url,
      source: videoInfo.source,
    });
  } catch (_) {}
  processDownloadQueue();
  return entry.id;
}

function processDownloadQueue() {
  try {
    const activeCount = downloadTaskRegistry.getActiveCount();
    const queued = downloadTaskRegistry.getQueuedEntries();
    if (!queued || queued.length === 0) return;
    const slots = Math.max(0, maxConcurrentDownloads - activeCount);
    if (slots <= 0) return;
    const toStart = queued.slice(0, slots);
    for (const entry of toStart) {
      startQueuedDownload(entry);
    }
  } catch (e) {
    console.warn(' Failed to process Whop download queue:', e?.message || e);
  }
}

async function startQueuedDownload(entry) {
  if (!entry) return;
  const abortController = new AbortController();
  const marked = downloadTaskRegistry.markActive(entry.id, { abortController });
  if (!marked) return;

  const payload = entry.videoInfo || {};
  const utils = createIsolatedUtils(entry.id);

  try {
    bgLog('info', ' Starting Whop download job', {
      queueId: entry.id,
      title: payload.title,
      downloadUrl: payload.downloadUrl || payload.url,
    });
  } catch (_) {}

  const promise = (async () => {
    try {
      __dmCurrentId = entry.id; // Legacy progress channel (will be replaced by isolated utils)
      await downloadWhoppVideo({ videoInfo: payload }, { utils, abortSignal: abortController.signal, queueDownloadId: entry.id });
      return { success: true, id: entry.id };
    } catch (error) {
      const cancelled = abortController.signal.aborted || /cancel/i.test(error?.message || '');
      return { success: false, id: entry.id, error, cancelled };
    } finally {
      __dmCurrentId = null;
    }
  })();

  marked.promise = promise;

  promise
    .then((result) => handleDownloadCompletion(entry.id, result))
    .catch((error) => handleDownloadCompletion(entry.id, { success: false, id: entry.id, error }))
    .finally(() => {
      // No-op for now; cleanup in handleDownloadCompletion
    });
}

async function handleDownloadCompletion(downloadId, result) {
  try {
    const entrySnapshot = downloadTaskRegistry.get(downloadId);
    const displayTitle = entrySnapshot?.videoInfo?.title || entrySnapshot?.videoInfo?.fileName || __dmCurrentName || 'Whop Video';
    if (!result?.success) {
      if (result?.cancelled) {
        downloadTaskRegistry.markCancelled(downloadId, result?.error || 'cancelled');
        try {
          sendProgressToContentScript(String(downloadId), displayTitle, 0, 0, 0, 'Cancelled', { awaitingUserInteraction: false });
          await updateGlobalDownloadState(String(downloadId), { filename: displayTitle, status: 'Cancelled', isCancelled: true, progress: 0 });
          try { sendDownloadCancelled(); } catch (_) {}
        } catch (_) {}
        try { bgLog('info', ' Download job cancelled', { queueId: downloadId, title: displayTitle, reason: result?.error?.message || result?.error }); } catch (_) {}
      } else {
        downloadTaskRegistry.markFailed(downloadId, withWhopFailureCode(result?.error || 'failed'));
        try {
          sendProgressToContentScript(String(downloadId), displayTitle, 0, 0, 0, `Failed: ${result?.error?.message || 'Error'}`, { awaitingUserInteraction: false });
          await updateGlobalDownloadState(String(downloadId), { filename: displayTitle, status: 'Failed', progress: 0 });
          try { sendDownloadError(result?.error?.message || 'Download failed'); } catch (_) {}
        } catch (_) {}
        try { bgLog('warn', ' Download job failed', { queueId: downloadId, title: displayTitle, error: result?.error?.message || result?.error }); } catch (_) {}
      }
    } else {
      downloadTaskRegistry.markCompleted(downloadId);
      try {
        sendProgressToContentScript(String(downloadId), displayTitle, 0, 0, 100, 'Completed', { awaitingUserInteraction: false });
        await updateGlobalDownloadState(String(downloadId), { filename: displayTitle, status: 'Completed', isCompleted: true, progress: 100 });
        try { sendDownloadComplete(`Download completed: ${displayTitle}`); } catch (_) {}
      } catch (_) {}
      try { bgLog('info', ' Download job completed', { queueId: downloadId, title: displayTitle }); } catch (_) {}
    }
  } catch (e) {
    console.warn(' Failed to update registry for completion:', e?.message || e);
  } finally {
    try { downloadTaskRegistry.remove(downloadId); } catch (_) {}
    const delay = result && result.success ? COMPLETE_LINGER_MS : 0;
    setTimeout(async () => {
      try { await removeDownloadManagerStorageEntry(String(downloadId)); } catch (_) {}
    }, Math.max(0, Number(delay) || 0));
    try { downloadTaskRegistry.removeAliasesForDownload(String(downloadId)); } catch (_) {}
    processDownloadQueue();
  }
}

// Ensure offscreen document exists and can receive messages
async function ensureOffscreenReady() {
  try {
    if (!offscreenCreated) {
      await createOffscreenDocument();
      return true;
    }
    // Ping offscreen to confirm it's alive
    const testId = Math.random().toString(36).slice(2);
    const pong = await new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(null);
        }
      }, 3000);
      try {
        chrome.runtime
          .sendMessage({ type: "PING", testId })
          .then((resp) => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve(resp);
            }
          })
          .catch(() => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              resolve(null);
            }
          });
      } catch (_) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(null);
        }
      }
    });
    if (pong && pong.type === "PONG") {
      return true;
    }
  } catch (_) {}

  // Re-create when ping fails
  try {
    offscreenCreated = false;
    await createOffscreenDocument();
    return true;
  } catch (_) {
    return false;
  }
}

// Progress reporting functions
function sendProgressToPopup(percentage, status, speed = "") {
  try {
    chrome.runtime.sendMessage({
      type: "DOWNLOAD_PROGRESS",
      percentage: percentage,
      status: status,
      speed: speed
    }).catch(() => {
      // Ignore errors if popup is closed
    });
  } catch (error) {
    // Ignore errors if extension context is invalid
  }
}

function sendDownloadComplete(status = "Download completed!") {
  try {
    chrome.runtime.sendMessage({
      type: "DOWNLOAD_COMPLETE",
      status: status
    }).catch(() => {
      // Ignore errors if popup is closed
    });
  } catch (error) {
    // Ignore errors if extension context is invalid
  }
}

function sendDownloadError(error) {
  try {
    chrome.runtime.sendMessage({
      type: "DOWNLOAD_ERROR",
      error: error
    }).catch(() => {
      // Ignore errors if popup is closed
    });
  } catch (error) {
    // Ignore errors if extension context is invalid
  }
}

function sendDownloadCancelled() {
  try {
    chrome.runtime.sendMessage({
      type: "DOWNLOAD_CANCELLED"
    }).catch(() => {
      // Ignore errors if popup is closed
    });
  } catch (error) {
    // Ignore errors if extension context is invalid
  }
}

// Download Manager messaging (in-page UI)
async function broadcastToWhoppFrames(message) {
  if (!message || typeof message !== 'object') return;
  try {
    const tabs = await chrome.tabs.query({});
    for (const tab of tabs) {
      try {
        const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
        for (const frame of frames || []) {
          const u = frame.url || '';
          if (/whop/i.test(u)) {
            try { await chrome.tabs.sendMessage(tab.id, message, { frameId: frame.frameId }); } catch {}
          }
        }
      } catch {}
    }
  } catch {}
}

async function sendDownloadManagerMessage(message) {
  if (!message || typeof message !== 'object') return;
  try {
    bgLog('debug', ' Sending DownloadManager message', message);
  } catch (_) {}
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab && tab.id) {
      try { await chrome.tabs.sendMessage(tab.id, message); } catch {}
    }
  } catch {}
  await broadcastToWhoppFrames(message);
}

function sendProgressToContentScript(downloadId, filename, downloaded, total, progress, status, extra = {}) {
  const id = downloadId == null ? null : String(downloadId);
  const safeFilename = filename || __dmCurrentName || 'Video';
  const downloadedNumber = Number(downloaded);
  const totalNumber = Number(total);
  const rawProgress = Number(progress);
  const safeDownloaded = Number.isFinite(downloadedNumber) && downloadedNumber >= 0 ? downloadedNumber : 0;
  const safeTotal = Number.isFinite(totalNumber) && totalNumber >= 0 ? totalNumber : 0;
  const safeProgress = Number.isFinite(rawProgress) ? Math.max(0, Math.min(100, rawProgress)) : 0;
  const statusString = typeof status === 'string' ? status : 'Downloading...';
  const awaitingUserInteraction = !!extra.awaitingUserInteraction;
  if (!id) return;
  try {
    downloadTaskRegistry.updateProgress(id, {
      percentage: safeProgress,
      status: statusString,
      downloaded: safeDownloaded,
      total: safeTotal,
      awaitingUserInteraction,
      speed: typeof extra.speed === 'string' ? extra.speed : undefined,
    });
  } catch (_) {}
  sendDownloadManagerMessage({
    action: 'showDownloadProgress',
    downloadId: id,
    filename: safeFilename,
    downloaded: safeDownloaded,
    total: safeTotal,
    progress: safeProgress,
    status: statusString,
    awaitingUserInteraction,
  });
  try {
    updateGlobalDownloadState(id, {
      filename: safeFilename,
      downloaded: safeDownloaded,
      total: safeTotal,
      progress: safeProgress,
      status: statusString,
      awaitingUserInteraction,
    });
  } catch (_) {}
}

function buildDownloadManagerSnapshot() {
  try {
    const downloads = downloadTaskRegistry.getSnapshotEntries();
    const activeDownloads = downloads.filter((item) => !item.isCompleted && !item.isCancelled);
    const queueItems = downloadTaskRegistry.getQueuedEntries().map((entry) => ({
      id: String(entry.id),
      status: entry.status,
      filename: entry.videoInfo?.title || entry.videoInfo?.fileName || 'Whop Video',
      lastUpdate: entry.lastUpdate || Date.now(),
    }));
    return {
      downloads,
      activeDownloads,
      queueItems,
      queueSnapshot: downloadTaskRegistry.queueOrder ? [...downloadTaskRegistry.queueOrder] : [],
    };
  } catch (error) {
    console.warn(' Failed to build download manager snapshot:', error?.message || error);
    return { downloads: [], activeDownloads: [], queueItems: [], queueSnapshot: [] };
  }
}

async function propagateDownloadManagerRemoval(downloadId, options = {}) {
  if (!downloadId) return;
  const id = String(downloadId);
  try { downloadTaskRegistry.remove(id); } catch (_) {}
  try { downloadTaskRegistry.removeAliasesForDownload(id); } catch (_) {}
  if (!options?.skipStorage) {
    try { await removeDownloadManagerStorageEntry(id); } catch (_) {}
  }
  if (!options?.noBroadcast) {
    try { await sendDownloadManagerMessage({ action: 'hideDownloadProgress', downloadId: id }); } catch (_) {}
  }
}

// Create offscreen document for offscreen processing (FastStream/MediaBunny)
async function createOffscreenDocument() {
  console.log("Checking for existing offscreen document...");
  const existingContexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
  });

  if (existingContexts.length > 0) {
    console.log("Offscreen document already exists.");
    offscreenCreated = true;
    return;
  }

  console.log("Creating new offscreen document...");
  await new Promise(async (resolve, reject) => {
    const timeout = setTimeout(() => {
      chrome.runtime.onMessage.removeListener(listener);
      reject(
        new Error("Offscreen document creation timed out after 30 seconds.")
      );
    }, 30000);

    const listener = (message) => {
      if (message.type === "OFFSCREEN_DOCUMENT_READY") {
        clearTimeout(timeout);
        chrome.runtime.onMessage.removeListener(listener);
        offscreenCreated = true;
        console.log(" Offscreen document is ready.");
        resolve();
      } else if (message.type === "OFFSCREEN_ERROR") {
        clearTimeout(timeout);
        chrome.runtime.onMessage.removeListener(listener);
        console.error(" Offscreen document failed to load:", message.error);
        reject(new Error(`Offscreen document error: ${message.error.message}`));
      }
    };
    chrome.runtime.onMessage.addListener(listener);

    try {
      await chrome.offscreen.createDocument({
        url: "offscreen.html",
        reasons: ["WORKERS"],
        justification: "Offscreen media processing (FastStream/MediaBunny) requires a dedicated worker context.",
      });
      console.log("Offscreen document created, waiting for ready signal...");
    } catch (error) {
      clearTimeout(timeout);
      chrome.runtime.onMessage.removeListener(listener);
      console.error(" Failed to create offscreen document:", error);
      reject(error);
    }
  });
}

// Close offscreen document
async function closeOffscreenDocument() {
  if (!offscreenCreated) return;

  try {
    await chrome.offscreen.closeDocument();
    offscreenCreated = false;
    console.log(" Offscreen document closed");
  } catch (error) {
    console.warn(" Error closing offscreen document:", error);
  }
}

// Convert blob to base64 for message passing
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      resolve(result.split(",")[1]); // Remove data:mime;base64, prefix
    };
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

// Convert base64 to blob
function base64ToBlob(base64, mimeType) {
  const byteCharacters = atob(base64);
  const byteNumbers = new Array(byteCharacters.length);
  for (let i = 0; i < byteCharacters.length; i++) {
    byteNumbers[i] = byteCharacters.charCodeAt(i);
  }
  const byteArray = new Uint8Array(byteNumbers);
  return new Blob([byteArray], { type: mimeType });
}

// Browser-compatible UUID generator
const uuidv4 = () => {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
    var r = (Math.random() * 16) | 0,
      v = c == "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
};

const parseAttributeList = (attributeString = "") => {
  const attributes = {};
  const regex = /([A-Z0-9\-]+)=([^,]*)/gi;
  let match;

  while ((match = regex.exec(attributeString)) !== null) {
    const key = match[1];
    let value = match[2] ? match[2].trim() : "";

    if (value.startsWith("\"") && value.endsWith("\"")) {
      value = value.slice(1, -1);
    }

    attributes[key.toUpperCase()] = value;
  }

  return attributes;
};

const inferSegmentMimeType = (uri = "", isAudio = false) => {
  const lower = uri.toLowerCase();

  if (lower.includes(".m4s") || lower.includes(".mp4") || lower.includes(".ismv")) {
    return isAudio ? "audio/mp4" : "video/mp4";
  }

  if (lower.includes(".webm")) {
    return isAudio ? "audio/webm" : "video/webm";
  }

  if (lower.includes(".aac")) {
    return "audio/aac";
  }

  if (lower.includes(".mp3")) {
    return "audio/mpeg";
  }

  if (lower.includes(".ts") || lower.includes(".m2ts")) {
    return isAudio ? "audio/mp2t" : "video/mp2t";
  }

  return isAudio ? "audio/mp2t" : "video/mp2t";
};

const extractCodecInfo = (codecsString = "") => {
  const codecs = (Array.isArray(codecsString)
    ? codecsString
    : codecsString
        .split(/[,\s]+/)
        .map((part) => part.replace(/"/g, "").trim())
        .filter(Boolean)) || [];

  let videoCodec = null;
  let audioCodec = null;

  codecs.forEach((codec) => {
    const lower = codec.toLowerCase();
    if (
      !videoCodec &&
      (lower.startsWith("avc") ||
        lower.startsWith("hvc") ||
        lower.startsWith("hev1") ||
        lower.startsWith("vp09") ||
        lower.startsWith("av01"))
    ) {
      videoCodec = codec;
    } else if (
      !audioCodec &&
      (lower.includes("mp4a") ||
        lower.startsWith("ac-3") ||
        lower.startsWith("ec-3") ||
        lower.startsWith("opus") ||
        lower.startsWith("vorbis"))
    ) {
      audioCodec = codec;
    }
  });

  return { videoCodec, audioCodec };
};

const selectBestVariant = (variants = []) => {
  if (!Array.isArray(variants) || variants.length === 0) {
    return null;
  }

  return variants.reduce((best, current) => {
    if (!best) return current;

    const bestBandwidth = parseInt(best.bandwidth || best.BANDWIDTH || "0", 10) || 0;
    const currentBandwidth =
      parseInt(current.bandwidth || current.BANDWIDTH || "0", 10) || 0;

    if (currentBandwidth !== bestBandwidth) {
      return currentBandwidth > bestBandwidth ? current : best;
    }

    const parseResolution = (resolution) => {
      if (!resolution) return 0;
      const [width, height] = resolution
        .toString()
        .toLowerCase()
        .split("x")
        .map((value) => parseInt(value, 10));
      return width && height ? width * height : 0;
    };

    const bestPixels = parseResolution(best.resolution || best.RESOLUTION);
    const currentPixels = parseResolution(
      current.resolution || current.RESOLUTION
    );

    if (currentPixels !== bestPixels) {
      return currentPixels > bestPixels ? current : best;
    }

    return current;
  }, null);
};

const selectPreferredAudioTrack = (tracks = []) => {
  if (!Array.isArray(tracks) || tracks.length === 0) {
    return null;
  }

  const defaultTrack = tracks.find(
    (track) => track.isDefault === true || track.default === true
  );
  if (defaultTrack) {
    return defaultTrack;
  }

  const autoTrack = tracks.find(
    (track) => track.isAutoSelect === true || track.autoselect === true
  );
  if (autoTrack) {
    return autoTrack;
  }

  return tracks[0];
};

// Simple HLS parser implementation for browser with duration/support metadata
const parseM3U8 = (content) => {
  // Log full manifest to aid debugging (no truncation)
  try {
    console.log(` Parsing M3U8 content (${content.length} chars):\n` + content);
  } catch (_) {
    console.log(" Parsing M3U8 content (logging failed, showing first 2k chars):", content.substring(0, 2000));
  }

  const lines = content
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const isMasterPlaylist = content.includes("#EXT-X-STREAM-INF");
  const result = {
    isMasterPlaylist,
    variants: [],
    segments: [],
    audioTracks: [],
    targetDuration: null,
    mediaSequence: 0,
    discontinuitySequence: 0,
    totalDuration: 0,
    initializationSegment: null,
    initializationByteRange: null,
    segmentMimeType: null,
  };

  let currentDiscontinuitySequence = 0;
  let pendingDuration = null;
  let pendingTitle = null;
  let pendingByteRange = null;
  let awaitingSegmentUri = false;
  let segmentIndex = 0;
  let mediaSequenceSet = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith("#EXTM3U")) {
      continue;
    }

    if (line.startsWith("#EXT-X-TARGETDURATION")) {
      const value = parseFloat(line.split(":")[1] || "");
      if (!Number.isNaN(value)) {
        result.targetDuration = value;
      }
      continue;
    }

    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE")) {
      const value = parseInt(line.split(":")[1] || "", 10);
      if (!Number.isNaN(value)) {
        result.mediaSequence = value;
        mediaSequenceSet = true;
      }
      continue;
    }

    if (line.startsWith("#EXT-X-DISCONTINUITY-SEQUENCE")) {
      const value = parseInt(line.split(":")[1] || "", 10);
      if (!Number.isNaN(value)) {
        result.discontinuitySequence = value;
        currentDiscontinuitySequence = value;
      }
      continue;
    }

    if (line.startsWith("#EXT-X-DISCONTINUITY")) {
      currentDiscontinuitySequence += 1;
      continue;
    }

    if (line.startsWith("#EXT-X-MAP")) {
      const attributes = parseAttributeList(line.split(":")[1] || "");
      if (attributes.URI) {
        result.initializationSegment = attributes.URI;
        result.segmentMimeType = inferSegmentMimeType(attributes.URI);
      }
      if (attributes.BYTERANGE) {
        result.initializationByteRange = attributes.BYTERANGE;
      }
      continue;
    }

    if (line.startsWith("#EXT-X-BYTERANGE")) {
      pendingByteRange = line.split(":")[1]?.trim() || null;
      continue;
    }

    if (line.startsWith("#EXT-X-MEDIA")) {
      const attributes = parseAttributeList(line.split(":")[1] || "");
      const type = attributes.TYPE || attributes["TYPE"];
      if (type && type.toUpperCase() === "AUDIO" && attributes.URI) {
        const audioTrack = {
          uri: attributes.URI,
          groupId: attributes["GROUP-ID"] || null,
          name: attributes.NAME || null,
          language: attributes.LANGUAGE || null,
          characteristics: attributes.CHARACTERISTICS || null,
          isDefault: (attributes.DEFAULT || "NO").toUpperCase() === "YES",
          isAutoSelect: (attributes.AUTOSELECT || "NO").toUpperCase() === "YES",
          codecs: attributes.CODECS || null,
        };
        result.audioTracks.push(audioTrack);
        console.log(" Found audio track:", audioTrack);
      }
      continue;
    }

    if (line.startsWith("#EXT-X-STREAM-INF")) {
      const attributes = parseAttributeList(line.split(":")[1] || "");
      let uriLine = null;
      let j = i + 1;
      while (j < lines.length) {
        if (!lines[j].startsWith("#")) {
          uriLine = lines[j];
          break;
        }
        j++;
      }

      if (uriLine) {
        const variant = {
          uri: uriLine,
          bandwidth: attributes.BANDWIDTH || null,
          averageBandwidth: attributes["AVERAGE-BANDWIDTH"] || null,
          codecs: attributes.CODECS || null,
          resolution: attributes.RESOLUTION || null,
          frameRate: attributes["FRAME-RATE"] || null,
          audioGroup: attributes.AUDIO || null,
        };
        result.variants.push(variant);
        console.log(" Found variant:", variant);
        i = j;
        continue;
      }
    }

    if (line.startsWith("#EXTINF")) {
      const durationMatch = line.match(/#EXTINF:([\d.]+)/);
      pendingDuration = durationMatch ? parseFloat(durationMatch[1]) : null;
      if (Number.isNaN(pendingDuration)) {
        pendingDuration = null;
      }

      const commaIndex = line.indexOf(",");
      pendingTitle = commaIndex >= 0 ? line.substring(commaIndex + 1).trim() : null;
      awaitingSegmentUri = true;
      continue;
    }

    if (!line.startsWith("#") && awaitingSegmentUri) {
      const duration = pendingDuration ?? 0;
      const title = pendingTitle;
      const byteRange = pendingByteRange;
      const sequenceNumber =
        (mediaSequenceSet ? result.mediaSequence : 0) + segmentIndex;
      const segment = {
        uri: line,
        duration,
        title,
        byteRange,
        discontinuitySequence: currentDiscontinuitySequence,
        sequenceNumber,
      };

      if (!result.segmentMimeType) {
        result.segmentMimeType = inferSegmentMimeType(line);
      }

      result.segments.push(segment);
      segmentIndex += 1;

      pendingDuration = null;
      pendingTitle = null;
      pendingByteRange = null;
      awaitingSegmentUri = false;
      continue;
    }
  }

  result.totalDuration = result.segments.reduce(
    (sum, segment) => sum + (segment.duration || 0),
    0
  );

  console.log(" Parsed M3U8:", {
    isMasterPlaylist: result.isMasterPlaylist,
    variantCount: result.variants.length,
    segmentCount: result.segments.length,
    audioTrackCount: result.audioTracks.length,
    totalDuration: result.totalDuration,
    mediaSequence: result.mediaSequence,
    discontinuitySequence: result.discontinuitySequence,
    segmentMimeType: result.segmentMimeType,
  });

  return result;
};

// Enhanced regex-based XML parser for DASH manifests
const parseXML = (xmlString) => {
  console.log(" Parsing XML content:", xmlString.substring(0, 200) + "...");

  const adaptationSetRegex =
    /<AdaptationSet[^>]*?contentType="(audio|video)"[^>]*?>(.*?)<\/AdaptationSet>/gs;
  const matches = [...xmlString.matchAll(adaptationSetRegex)];

  const adaptationSets = matches.map((match) => {
    const contentType = match[1];
    const content = match[2];

    const representationRegex =
      /<Representation[^>]*?bandwidth="(\d+)"[^>]*?>(.*?)<\/Representation>/gs;
    const repMatches = [...content.matchAll(representationRegex)];

    const representations = repMatches.map((repMatch) => ({
      bandwidth: parseInt(repMatch[1], 10),
      innerHTML: repMatch[2],
    }));

    // Sort representations by bandwidth, descending
    representations.sort((a, b) => b.bandwidth - a.bandwidth);

    return {
      getAttribute: (attr) => (attr === "contentType" ? contentType : null),
      representations: representations,
    };
  });

  const audioAdaptationSet = adaptationSets.find(
    (s) => s.getAttribute("contentType") === "audio"
  );
  const videoAdaptationSet = adaptationSets.find(
    (s) => s.getAttribute("contentType") === "video"
  );

  console.log(
    " Parsed XML - Audio sets:",
    !!audioAdaptationSet,
    "Video sets:",
    !!videoAdaptationSet
  );

  return {
    MPD: {
      Period: [
        {
          AdaptationSet: [audioAdaptationSet, videoAdaptationSet].filter(
            Boolean
          ),
        },
      ],
    },
  };
};

// whop:failure:start
// Failure telemetry and the HLS wait.
//
// whopFailureCode() names the failure for the funnel event (download_failed carries it as its
// error code instead of the generic "download_failed"). Only the code leaves the browser: no
// message text, URL or title.
function whopFailureCode(error) {
  const text = String((error && typeof error === 'object' ? error.message : error) || '').toLowerCase();
  if (!text) return undefined;
  if (/encrypted (hls stream|playlist) detected/.test(text)) return 'drm_protected';
  if (/hls conversion result \(no progress/.test(text)) return 'hls_stalled';
  if (/hls conversion result \(conversion did not finish/.test(text)) return 'hls_conversion_stuck';
  if (/failed to fetch (manifest|\w+ playlist): (401|403)\b/.test(text)) return 'source_denied';
  if (/failed to fetch (manifest|\w+ playlist): \d+/.test(text)) return 'manifest_fetch_failed';
  if (/segment \d+ of \d+ failed|init segment failed|no \w+ segments parsed|lists no segments|could not load the audio track/.test(text)) return 'segment_fetch_failed';
  if (/a\/v conversion failed|invalid output blob|muxed output|hls conversion failed/.test(text)) return 'conversion_failed';
  if (/no valid whop media url|invalid whop download payload|no valid asset url/.test(text)) return 'no_media_url';
  if (/offscreen|receiving end does not exist|could not establish connection/.test(text)) return 'offscreen_unavailable';
  if (/interrupted|^(network|file|server)_[a-z_]+$/.test(text)) return 'file_interrupted';
  if (/failed to fetch|networkerror|network error|err_[a-z_]+/.test(text)) return 'network_error';
  return undefined;
}
// The same failure as an Error that carries its code (error.trialErrorCode) for the early release.
function withWhopFailureCode(error) {
  const failure = error && typeof error === 'object' ? error : new Error(String(error || 'failed'));
  try {
    if (!failure.trialErrorCode) {
      const code = whopFailureCode(failure);
      if (code) failure.trialErrorCode = code;
    }
  } catch (_) {}
  return failure;
}
// The offscreen document fetches HLS segments one at a time and sends CONVERT_HLS_PROGRESS as it
// goes. The wait used to end 120 s after the download started, whatever its progress, so every
// video that needed longer than two minutes failed. It now ends only when the offscreen document
// has been silent for stallMs, or when the reported progress has not changed for frozenMs (the
// conversion pulse keeps sending while a conversion hangs).
const HLS_STALL_TIMEOUT_MS = 120000;
const HLS_FROZEN_TIMEOUT_MS = 15 * 60 * 1000;
function createHlsResultWatchdog({ stallMs, frozenMs, onTimeout, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let stallTimer = null;
  let frozenTimer = null;
  let lastSeen = null;
  let stopped = false;
  const stop = () => {
    stopped = true;
    if (stallTimer != null) clearTimer(stallTimer);
    if (frozenTimer != null) clearTimer(frozenTimer);
    stallTimer = null;
    frozenTimer = null;
  };
  const fire = (kind) => {
    if (stopped) return;
    stop();
    onTimeout(kind);
  };
  const armStall = () => {
    if (stallTimer != null) clearTimer(stallTimer);
    stallTimer = setTimer(() => fire('stalled'), stallMs);
  };
  const armFrozen = () => {
    if (frozenTimer != null) clearTimer(frozenTimer);
    frozenTimer = setTimer(() => fire('frozen'), frozenMs);
  };
  return {
    start() {
      if (stopped) return;
      armStall();
      armFrozen();
    },
    // Any progress message proves the offscreen document is alive; a changed value or status
    // proves the download itself moved.
    progress(value, status) {
      if (stopped) return;
      armStall();
      const seen = `${Number(value)}|${status == null ? '' : String(status)}`;
      if (seen !== lastSeen) {
        lastSeen = seen;
        armFrozen();
      }
    },
    stop,
  };
}
function hlsTimeoutMessage(kind) {
  return kind === 'frozen'
    ? `Timed out while waiting for HLS conversion result (conversion did not finish in ${Math.round(HLS_FROZEN_TIMEOUT_MS / 60000)} min).`
    : `Timed out while waiting for HLS conversion result (no progress for ${Math.round(HLS_STALL_TIMEOUT_MS / 1000)}s).`;
}
// whop:failure:end

async function downloadWhoppVideo(taskOrVideoInfo, options = {}) {
  const opts = options || {};
  const utils = opts.utils || null;
  const abortSignal = opts.abortSignal || null;
  const queueDownloadId = opts.queueDownloadId || null;

  let videoInfo = null;
  if (taskOrVideoInfo && typeof taskOrVideoInfo === 'object') {
    if (taskOrVideoInfo.videoInfo && typeof taskOrVideoInfo.videoInfo === 'object') {
      videoInfo = { ...taskOrVideoInfo.videoInfo };
    } else {
      videoInfo = { ...taskOrVideoInfo };
    }
  } else if (typeof taskOrVideoInfo === 'string') {
    const normalized = normalizeWhoppUrl(taskOrVideoInfo);
    videoInfo = { url: normalized, downloadUrl: normalized };
  }

  if (!videoInfo) {
    throw new Error('Invalid Whop download payload');
  }

  const directUrl = normalizeWhoppUrl(videoInfo.downloadUrl || videoInfo.url);
  if (!directUrl || !isWhoppMediaUrl(directUrl)) {
    throw new Error('No valid Whop media URL provided');
  }

  const title = (videoInfo.title && String(videoInfo.title).trim()) || 'Whop Video';
  const inferredExt = (() => {
    try {
      const parsed = new URL(directUrl);
      const match = parsed.pathname.match(/\.([a-z0-9]{2,5})(?:$|[?#])/i);
      if (match) return match[0];
    } catch (_) {}
    return '.mp4';
  })();
  // Prefer a title-derived filename to avoid stale filenames carried from earlier page-level metadata.
  const preferredName = `${slugifyWhoppTitle(title)}${inferredExt}`;
  const fileName = sanitizeWhoppFileName(preferredName);
  __dmCurrentName = fileName;

  const lowerUrl = String(directUrl).toLowerCase();

  try {
    bgLog('info', ' Resolved Whop download target', {
      queueId: queueDownloadId,
      fileName,
      directUrl,
      isHLS: lowerUrl.includes('.m3u8'),
      isDASH: lowerUrl.includes('.mpd'),
    });
  } catch (_) {}

  const utilsContext = utils ? { downloadId: queueDownloadId, filename: fileName } : {};
  try {
    utils?.sendProgressUpdate?.(5, 'Preparing download...', '', utilsContext);
  } catch (_) {}

  if (queueDownloadId != null) {
    try {
      await updateDownloadProgress(String(queueDownloadId), fileName, 0, 0, 5, 'Preparing download...');
    } catch (_) {}
  }

  // HLS/DASH handling via offscreen conversion
  if (lowerUrl.includes('.m3u8')) {
    // Convert HLS to MP4 using offscreen document
    const ok = await ensureOffscreenReady();
    if (!ok) throw new Error('Failed to initialize offscreen converter');

    const requestId = uuidv4();
    const finalName = fileName.replace(/\.(m3u8|mpd)$/i, '.mp4');
    const queueIdString = queueDownloadId != null ? String(queueDownloadId) : null;

    try {
      bgLog('info', ' Dispatching HLS conversion', {
        queueId: queueDownloadId,
        requestId,
        finalName,
      });
    } catch (_) {}

    try { if (queueIdString) registerOffscreenRequest(queueIdString, requestId); } catch (_) {}

    // Track completion via a one-time listener
    const result = await new Promise((resolve) => {
      let settled = false;
      let watchdog = null;
      let abortHandler = null;

      const cleanup = () => {
        try { chrome.runtime.onMessage.removeListener(onMessage); } catch (_) {}
        try { watchdog?.stop(); } catch (_) {}
        try { if (abortHandler && abortSignal) abortSignal.removeEventListener('abort', abortHandler); } catch (_) {}
        try { if (queueIdString) clearOffscreenRequest(queueIdString, requestId); } catch (_) {}
      };

      const resolveOnce = (payload) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(payload);
      };

      const onMessage = (message) => {
        try {
          if (!message || message.requestId !== requestId) return;
          if (message.type === 'CONVERT_HLS_RESULT') {
            resolveOnce(message);
          } else if (message.type === 'CONVERT_HLS_PROGRESS') {
            watchdog?.progress(message.progress, message.status);
          }
        } catch (_) {}
      };
      chrome.runtime.onMessage.addListener(onMessage);

      watchdog = createHlsResultWatchdog({
        stallMs: HLS_STALL_TIMEOUT_MS,
        frozenMs: HLS_FROZEN_TIMEOUT_MS,
        onTimeout: (kind) => {
          // Stop the offscreen work too, so a download reported as failed does not save later.
          try { chrome.runtime.sendMessage({ type: 'CANCEL_OFFSCREEN_REQUEST', requestId }).catch(() => {}); } catch (_) {}
          resolveOnce({
            success: false,
            requestId,
            downloadId: queueIdString,
            error: hlsTimeoutMessage(kind),
          });
        },
      });
      watchdog.start();

      if (abortSignal) {
        abortHandler = () => {
          try { chrome.runtime.sendMessage({ type: 'CANCEL_OFFSCREEN_REQUEST', requestId }).catch(() => {}); } catch (_) {}
          resolveOnce({
            success: false,
            requestId,
            downloadId: queueIdString,
            cancelled: true,
            error: 'Download cancelled',
          });
        };
        abortSignal.addEventListener('abort', abortHandler, { once: true });

        if (abortSignal.aborted) {
          abortHandler();
          return;
        }
      }

      // Send request to offscreen to fetch + convert
      try {
        const dispatch = chrome.runtime.sendMessage({
          type: 'CONVERT_HLS_FROM_URL',
          requestId,
          url: directUrl,
          fileName: finalName,
          downloadId: queueIdString,
        });
        if (dispatch && typeof dispatch.catch === 'function') {
          dispatch.catch((dispatchError) => {
            resolveOnce({
              success: false,
              requestId,
              downloadId: queueIdString,
              error: dispatchError?.message || String(dispatchError),
            });
          });
        }
      } catch (dispatchError) {
        resolveOnce({
          success: false,
          requestId,
          downloadId: queueIdString,
          error: dispatchError?.message || String(dispatchError),
        });
      }
      try { if (queueIdString) updateDownloadProgress(queueIdString, finalName, 0, 0, 10, 'Fetching HLS manifest...'); } catch (_) {}
    });

    if (!result || !result.success) {
      if (result?.cancelled) {
        throw new Error(result?.error || 'Download cancelled');
      }
      try { bgLog('warn', ' HLS conversion failed', { queueId: queueDownloadId, requestId, error: result?.error }); } catch (_) {}
      throw new Error(result?.error || 'HLS conversion failed');
    }
    try { bgLog('info', ' HLS conversion completed', { queueId: queueDownloadId, requestId }); } catch (_) {}
    // Completion and UI clean-up is handled in handleDownloadCompletion caller
    return;
  }

  // Default: direct file download
  try { bgLog('info', ' Starting direct download', { queueId: queueDownloadId, fileName }); } catch (_) {}
  await downloadFile(directUrl, fileName, { utils, abortSignal, queueDownloadId });
}


// Test function to verify offscreen document communication
async function testOffscreenDocument() {
  console.log(" Testing offscreen document communication...");

  try {
    await createOffscreenDocument();

    // Send a simple ping
    const testId = Math.random().toString(36).substring(7);

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error("Offscreen document test timed out"));
      }, 5000);

      const listener = (message) => {
        if (message.type === "PONG" && message.testId === testId) {
          clearTimeout(timeout);
          chrome.runtime.onMessage.removeListener(listener);
          console.log(" Offscreen document test passed!");
          resolve(true);
        }
      };

      chrome.runtime.onMessage.addListener(listener);

      chrome.runtime.sendMessage({
        type: "PING",
        testId: testId,
      });
    });
  } catch (error) {
    console.error(" Offscreen document test failed:", error);
    throw error;
  }
}

// Function to find Whop iframe on third-party sites
async function findWhoppEmbed() {
  console.log(" Searching for Whop embed on current page");

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id) {
      console.warn(" No active tab available to probe for embeds");
      return null;
    }

    try {
      const response = await chrome.tabs.sendMessage(tab.id, { action: 'getAllWhoppEmbeds' });
      if (response && response.success && Array.isArray(response.embeds) && response.embeds.length > 0) {
        console.log(" Found Whop embeds via content script", response.embeds);
        return response.embeds[0];
      }
    } catch (sendError) {
      console.warn(" Content script getAllWhoppEmbeds message failed, falling back to executeScript:", sendError?.message || sendError);
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: () => {
        // Deep shadow DOM query helper
        const deepQueryAll = (rootNode, selector) => {
          const out = [];
          const visited = new Set();
          function visit(node) {
            if (!node || visited.has(node)) return;
            visited.add(node);
            if (node.nodeType === 1) {
              const el = node;
              try { if (el.matches && el.matches(selector)) out.push(el); } catch (_) {}
              try { if (el.shadowRoot) visit(el.shadowRoot); } catch (_) {}
              try {
                const children = el.children || [];
                for (let i = 0; i < children.length; i += 1) visit(children[i]);
              } catch (_) {}
            }
            if (node.nodeType === 9 || node.nodeType === 11) {
              try {
                const ch = node.childNodes || [];
                for (let i = 0; i < ch.length; i += 1) visit(ch[i]);
              } catch (_) {}
            }
          }
          try { visit(rootNode || document); } catch (_) {}
          return out;
        };

        // 1) Look for real <video> with non-blob src/source
        try {
          const videos = deepQueryAll(document, 'video');
          for (const video of videos) {
            const sources = new Set();
            try { if (video.currentSrc) sources.add(video.currentSrc); } catch (_) {}
            try { if (video.src) sources.add(video.src); } catch (_) {}
            try { video.querySelectorAll && video.querySelectorAll('source[src]').forEach((s) => sources.add(s.src)); } catch (_) {}
            for (const src of sources) {
              if (!src || src.startsWith('blob:') || src.startsWith('data:')) continue;
              if (!/whop/i.test(src) && !/\.(mp4|m4v|mov|webm|mpg|mpeg|m3u8|mpd)(?:$|[?#])/i.test(src) && !/stream\.mux\.com/i.test(src)) continue;
              return {
                downloadUrl: src,
                pageUrl: window.location.href,
                pageTitle: document.title,
                elementType: 'video',
                title: video.getAttribute('title') || video.getAttribute('aria-label') || document.title,
              };
            }
          }
        } catch (_) {}

        // 2) Look for Mux components
        try {
          // Prefer direct m3u8 on mux-video
          const muxVideos = deepQueryAll(document, 'mux-video');
          for (const mv of muxVideos) {
            // Prefer cast-src over src
            const src = mv.getAttribute('cast-src') || mv.getAttribute('src');
            if (src && !src.startsWith('blob:')) {
              let poster = null;
              try {
                const host = mv.getRootNode()?.host;
                if (host && host.tagName && host.tagName.toLowerCase() === 'mux-player') {
                  const list = deepQueryAll(host, 'media-poster-image');
                  const p = list && list.length ? list[0] : null;
                  if (p) {
                    poster = p.getAttribute('src');
                    if (!poster && p.shadowRoot) {
                      const img = p.shadowRoot.querySelector('img#image[src]');
                      if (img) poster = img.getAttribute('src');
                    }
                  }
                }
              } catch (_) {}
              return {
                downloadUrl: src,
                pageUrl: window.location.href,
                pageTitle: document.title,
                elementType: 'mux-video',
                title: (mv.getRootNode()?.host?.getAttribute?.('title')) || document.title,
                poster,
              };
            }
          }
          // Fallback to playback-id on mux-player
          const muxPlayers = deepQueryAll(document, 'mux-player');
          for (const mp of muxPlayers) {
            const pid = mp.getAttribute('playback-id') || mp.getAttribute('data-playback-id');
            if (pid) {
              let poster = null;
              try {
                const list = deepQueryAll(mp, 'media-poster-image');
                const p = list && list.length ? list[0] : null;
                if (p) {
                  poster = p.getAttribute('src');
                  if (!poster && p.shadowRoot) {
                    const img = p.shadowRoot.querySelector('img#image[src]');
                    if (img) poster = img.getAttribute('src');
                  }
                }
              } catch (_) {}
              return {
                downloadUrl: `https://stream.mux.com/${pid}.m3u8`,
                pageUrl: window.location.href,
                pageTitle: document.title,
                elementType: 'mux-player',
                title: mp.getAttribute('title') || document.title,
                poster,
              };
            }
          }
        } catch (_) {}

        return null;
      },
    });

    for (const r of results || []) {
      const res = r && r.result;
      if (!res) continue;
      const normalized = res.downloadUrl || res.url;
      if (!normalized) continue;
      const info = {
        id: generateWhoppId(normalized, res.pageUrl || tab.url),
        title: res.title || 'Whop Video',
        downloadUrl: normalized,
        url: normalized,
        pageUrl: res.pageUrl || tab.url,
        isWhoppVideo: true,
        source: res.elementType || 'video-element',
        poster: res.poster || null,
      };
      bgLog('info', " Found Whop embed via executeScript", info);
      return info;
    }
  } catch (error) {
    console.error(" Error finding Whop embed:", error);
  }

  return null;
}


chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  bgLog('debug', " Background received message:", request);

  // These are fire-and-forget messages from the offscreen document or self.
  // We don't send a response, so we don't return true.
  const fireAndForgetTypes = [
    "MERGE_AUDIO_VIDEO",
    "MERGE_SEGMENTS",
    "MERGE_SEGMENTS_RESPONSE",
    "MERGE_SEPARATE_AV_RESPONSE",
    "MERGE_DASH_SEGMENTS",
    "MERGE_DASH_SEGMENTS_RESPONSE",
    "MERGE_RESPONSE",
    "DEBUG_MESSAGE",
    "OFFSCREEN_DOCUMENT_READY",
    "OFFSCREEN_ERROR",
    "DOWNLOAD_COMPLETE_NOTIFICATION",
    "CONVERT_HLS_PROGRESS",
  ];

  if (fireAndForgetTypes.includes(request.type)) {
    handleRequest(request, sender, null); // Pass null for sendResponse to indicate no response needed
    return false; // No async response needed for fire-and-forget
  }

  // All other actions are async and require a response.
  const actionsToProtect = [
    "extractVideoInfo",
    "findWhoppEmbed",
  ];

  if (actionsToProtect.includes(request.action)) {
    chrome.storage.local.get("isActivated", (data) => {
      bgLog('debug',
        " Checking activation for action:",
        request.action,
        "Activated:",
        data.isActivated
      );
      try {
        if (data.isActivated) {
          handleRequest(request, sender, sendResponse);
        } else {
          bgLog('info', " Extension not activated, sending error response");
          sendResponse({
            success: false,
            error: "Please activate the extension with a valid license key.",
          });
        }
      } catch (error) {
        console.error(" Error in activation check:", error);
        sendResponse({
          success: false,
          error: "Error checking activation status.",
        });
      }
    });
    return true; // Indicates async response
  } else if (request.action) {
    // For other async actions that don't require activation
    bgLog('debug', " Action doesn't require activation:", request.action);
    handleRequest(request, sender, sendResponse);
    return true; // Indicates async response
  } else {
    // For messages without action, handle them as fire-and-forget
    bgLog('debug', " Handling message without action:", request.type || "unknown");
    handleRequest(request, sender, null);
    return false; // No async response needed
  }
});

async function handleRequest(request, sender, sendResponse) {
  switch (request.action) {
    case "extractVideoInfo": {
      console.log(" Processing extractVideoInfo request", request?.url);
      (async () => {
        try {
          const targetUrl = normalizeWhoppUrl(request?.url);
          if (!targetUrl) {
            sendResponse && sendResponse({ success: false, error: 'No URL provided' });
            return;
          }

          if (isWhoppMediaUrl(targetUrl)) {
            const info = {
              id: generateWhoppId(targetUrl, request?.url),
              title: request?.title || 'Whop Video',
              downloadUrl: targetUrl,
              url: targetUrl,
              isWhoppVideo: true,
              source: request?.source || 'direct-url',
            };
            sendResponse && sendResponse({ success: true, videoInfo: info });
            return;
          }

          const response = await fetch(targetUrl, { credentials: 'include' });
          if (!response.ok) {
            sendResponse && sendResponse({ success: false, error: `Failed to load page: ${response.status}` });
            return;
          }

          const textContent = await response.text();
          const regex = /(https?:\/\/[^\s"'<>]+whop[^\s"'<>]*?\.(?:mp4|m4v|mov|webm|mpg|mpeg)[^"'<>]*)/i;
          const match = textContent.match(regex);
          if (match && match[1]) {
            const directUrl = normalizeWhoppUrl(match[1]);
            if (directUrl && isWhoppMediaUrl(directUrl)) {
              const info = {
                id: generateWhoppId(directUrl, targetUrl),
                title: request?.title || 'Whop Video',
                downloadUrl: directUrl,
                url: directUrl,
                isWhoppVideo: true,
                source: 'fetched-page',
              };
              sendResponse && sendResponse({ success: true, videoInfo: info });
              return;
            }
          }

          sendResponse && sendResponse({ success: false, error: 'No downloadable media found on page' });
        } catch (error) {
          console.error(' Error in extractVideoInfo:', error);
          sendResponse && sendResponse({ success: false, error: error?.message || String(error) });
        }
      })();
      return true;
    }
    case "whoppEmbedDetected":
      console.log(" Whop embed detected on page:", request.videoInfo);
      // This is just a notification, but we should still send a response if requested
      if (sendResponse) {
        sendResponse({ success: true, message: "Embed detected" });
      }
      break;
    case "testOffscreen":
      console.log(" Processing testOffscreen request");
      testOffscreenDocument()
        .then(() => {
          sendResponse({ success: true, message: "Offscreen test passed!" });
        })
        .catch((error) => {
          sendResponse({ success: false, error: error.message });
        });
      break;
    case "downloadVideo": {
      console.log(" Processing downloadVideo request");
      // Same-asset admission: reserve synchronously before any await; a held key is refused with no
      // Auth call, no downloadId and no work. A start whose key cannot be derived is refused (fail closed).
      const reservation = downloadTaskRegistry.reserveAssetKey(buildTrialDownloadAccessContext(request).assetKey);
      if (!reservation.ok) {
        sendResponse && sendResponse({ success: false, error: reservation.reason === 'active' ? ACTIVE_DOWNLOAD_ERROR : MISSING_ASSET_KEY_ERROR });
        break;
      }
      // Every exit before queueDownload returns (Auth refusal, routing throw, queueing failure) releases the key.
      // Once queued, the registry binds it to that execution and only its own terminal cleanup releases it.
      const admission = { queued: false, trialAccess: null, trialFileLinked: false };
      try {
      try {
        // Consume trial / verify entitlement once per download action.
        // Whop uses a queue, so we gate at enqueue time (once per user click).
        if (globalThis.Auth?.ensureDownloadAccess) {
          admission.trialAccess = await ensureTrialDownloadAccess(request);
        } else if (globalThis.Auth?.checkActivationStatus) {
          const s = await globalThis.Auth.checkActivationStatus();
          if (!s?.isActivated) throw new Error("Please sign in to continue.");
        }

        const rawAsset = (request && typeof request.asset === 'object') ? { ...request.asset } : null;
        const rawAssetType = rawAsset ? inferWhoppAssetType(rawAsset) : null;
        if (rawAsset) {
          rawAsset.type = rawAssetType;
          if (rawAssetType !== 'video') {
            const started = await startWhoppAssetDownload(rawAsset);
            // The asset is one Chrome download: it settles this access's trial hold directly.
            if (admission.trialAccess && Number.isInteger(started?.downloadId)) {
              admission.trialFileLinked = trialReservationTracker.linkAccess(admission.trialAccess, started.downloadId);
            }
            sendResponse && sendResponse({
              success: true,
              message: `${rawAssetType === 'image' ? 'Image' : 'Text'} download started`,
              downloadId: started.downloadId,
              fileName: started.fileName,
              type: started.type,
            });
            break;
          }
        }

        const incomingInfo = rawAsset && rawAssetType === 'video'
          ? { ...rawAsset }
          : ((request && typeof request.videoInfo === 'object') ? { ...request.videoInfo } : {});
        const fallbackUrl = normalizeWhoppUrl(incomingInfo.downloadUrl || incomingInfo.url || request?.url);
        if (fallbackUrl && !incomingInfo.downloadUrl) incomingInfo.downloadUrl = fallbackUrl;
        if (fallbackUrl && !incomingInfo.url) incomingInfo.url = fallbackUrl;
        if (!incomingInfo.id) incomingInfo.id = generateWhoppId(fallbackUrl, incomingInfo.title || incomingInfo.fileName || request?.url || Math.random().toString(36));
        if (!incomingInfo.title) incomingInfo.title = 'Whop Video';
        const id = queueDownload({ videoInfo: incomingInfo }, reservation);
        admission.queued = true;
        rememberTrialAccess(id, admission.trialAccess);
        // If popup provided a primed placeholder id, map it to the real queue id and remove the placeholder card
        try {
          const alias = request && request.requestId ? String(request.requestId) : null;
          if (alias) {
            try { downloadTaskRegistry.attachAlias(String(id), alias); } catch (_) {}
            try { sendDownloadManagerMessage({ action: 'hideDownloadProgress', downloadId: alias }).catch(() => {}); } catch (_) {}
          }
        } catch (_) {}
        sendResponse && sendResponse({ success: true, message: "Download queued", downloadId: id });
      } catch (error) {
        console.error(" Failed to enqueue Whop download:", error);
        sendResponse && sendResponse({ success: false, error: error?.message || String(error) });
      }
      } finally {
        if (!admission.queued) {
          downloadTaskRegistry.releaseReservation(reservation);
          if (!admission.trialFileLinked) releaseUnqueuedTrialAccess(admission.trialAccess);
        }
      }
      break;
    }
    case "openDownloadManager":
      // Gracefully handle openDownloadManager routed to background
      try { sendDownloadManagerMessage({ action: 'openDownloadManager' }); } catch (_) {}
      if (sendResponse) sendResponse({ success: true });
      break;
    case "openPopupForPassword": {
      (async () => {
        try {
          const url = request?.url || null;
          const source = request?.source || 'overlay';
          if (url) {
            try { await chrome.storage.local.set({ whoppPendingUrl: String(url), whoppPendingSource: String(source), whoppPendingRequirePassword: true }); } catch (_) {}
          }
          // Open the regular browser-action popup (anchored to the toolbar icon)
          try {
            if (chrome?.action?.openPopup) {
              await chrome.action.openPopup();
              sendResponse && sendResponse({ success: true });
              return;
            }
          } catch (_) {}
          // If the API isn't available, still report success; the popup can be opened manually
          sendResponse && sendResponse({ success: false, error: 'openPopup unsupported' });
        } catch (e) {
          sendResponse && sendResponse({ success: false, error: e?.message || String(e) });
        }
      })();
      return true;
    }
    case "cancelDownload":
      console.log(" Processing cancelDownload request");
      (async () => {
        try {
          let target = request && request.downloadId != null ? String(request.downloadId) : null;
          if (!target) {
            // Try to infer an active id
            if (__dmCurrentId) target = String(__dmCurrentId);
            else {
              // Pick most recently updated active registry entry
              try {
                let latest = null; let latestTs = -1;
                for (const entry of downloadTaskRegistry.items.values()) {
                  const ts = entry.lastUpdate || 0;
                  if (entry.status === 'downloading' && ts >= latestTs) { latest = entry; latestTs = ts; }
                }
                if (latest) target = String(latest.id);
              } catch (_) {}
            }
          }
          if (!target) {
            sendResponse && sendResponse({ success: false, error: "No downloadId provided" });
            return;
          }
          const success = await cancelDownload(target);
          sendResponse && sendResponse(success
            ? { success: true, message: `Cancellation requested for ${target}` }
            : { success: false, error: `No active download for id ${target}` }
          );
        } catch (e) {
          console.error(' Error in cancelDownload:', e);
          sendResponse && sendResponse({ success: false, error: e?.message || String(e) });
        }
      })();
      return true;
    case "cancelAllDownloads":
      console.log(" Processing cancelAllDownloads request");
      (async () => {
        try {
          const ids = Array.from(downloadTaskRegistry.items.keys());
          const results = await Promise.all(ids.map((id) => cancelDownload(id)));
          const count = results.filter(Boolean).length;
          sendResponse && sendResponse({ success: true, message: `Cancelled ${count} downloads` });
        } catch (e) {
          console.error(' Error in cancelAllDownloads:', e);
          sendResponse && sendResponse({ success: false, error: e?.message || String(e) });
        }
      })();
      return true;
    case "getQueueStatus": {
      try {
        const snapshot = buildDownloadManagerSnapshot();
        sendResponse && sendResponse({ success: true, ...snapshot });
      } catch (error) {
        sendResponse && sendResponse({ success: false, error: error?.message || String(error) });
      }
      return true;
    }
    case "downloadManagerRemoveEntries": {
      (async () => {
        try {
          const ids = Array.isArray(request?.ids)
            ? request.ids.map(String)
            : (Array.isArray(request?.downloadIds) ? request.downloadIds.map(String) : []);
          if (ids.length > 0) {
            await Promise.all(ids.map((id) => propagateDownloadManagerRemoval(id, { noBroadcast: true })));
            sendResponse && sendResponse({ success: true, removed: ids });
            return;
          }
          if (canSyncDownloadState()) {
            try {
              const state = await getPersistedDownloadState();
              const toRemove = Object.entries(state.downloads || {})
                .filter(([, info]) => !!info.isCompleted || !!info.isCancelled || /(failed|error|interrupted)/i.test(info.status || ''))
                .map(([id]) => String(id));
              await Promise.all(toRemove.map((id) => propagateDownloadManagerRemoval(id, { skipStorage: true, noBroadcast: true })));
              for (const id of toRemove) {
                try { await removeDownloadManagerStorageEntry(id); } catch (_) {}
              }
            } catch (_) {}
          }
          sendResponse && sendResponse({ success: true, removed: [] });
        } catch (e) {
          sendResponse && sendResponse({ success: false, error: e?.message || String(e) });
        }
      })();
      return true;
    }
    case "getDownloadSnapshot": {
      (async () => {
        try {
          const items = [];
          for (const [id, entry] of downloadTaskRegistry.items.entries()) {
            items.push({
              id,
              status: entry.status,
              title: entry.videoInfo?.title || entry.videoInfo?.fileName || 'Whop Video',
              progress: entry.progress?.percentage ?? 0,
              downloaded: entry.progress?.downloaded || 0,
              total: entry.progress?.total || 0,
              lastUpdate: entry.lastUpdate || Date.now(),
            });
          }
          const queued = downloadTaskRegistry.getQueuedEntries().map(e => e.id);
          const downloading = downloadTaskRegistry.getActiveEntries().map(e => e.id);
          const state = await getPersistedDownloadState();
          const persisted = [];
          const liveIds = new Set(items.map(i => String(i.id)));
          for (const [pid, info] of Object.entries(state.downloads || {})) {
            if (liveIds.has(String(pid))) continue; // prefer live registry for active ones
            persisted.push({
              id: String(pid),
              filename: info.filename || 'Whop Video',
              status: info.status || 'Downloading...',
              progress: Number.isFinite(info.progress) ? info.progress : 0,
              downloaded: Number.isFinite(info.downloaded) ? info.downloaded : 0,
              total: Number.isFinite(info.total) ? info.total : 0,
              isCompleted: !!info.isCompleted,
              isCancelled: !!info.isCancelled,
              lastUpdate: info.lastUpdate || state.lastUpdate || Date.now(),
            });
          }
          const snapshot = {
            queued,
            downloading,
            active: items,
            persisted,
            maxConcurrent: maxConcurrentDownloads,
            lastUpdate: Date.now(),
          };
          sendResponse && sendResponse({ success: true, snapshot });
        } catch (e) {
          sendResponse && sendResponse({ success: false, error: e?.message || String(e) });
        }
      })();
      return true;
    }
    case "checkDownloadStatus":
      console.log(" Processing checkDownloadStatus request");
      try {
        const inProgress = downloadTaskRegistry.getActiveCount() > 0 || (downloadTaskRegistry.getQueuedEntries()?.length || 0) > 0;
        sendResponse && sendResponse({ success: true, inProgress });
      } catch (e) {
        sendResponse && sendResponse({ success: true, inProgress: false });
      }
      break;
    case "findWhoppEmbed":
      bgLog('info', " Processing findWhoppEmbed request");
      findWhoppEmbed()
        .then((embedInfo) => {
          bgLog('debug', " findWhoppEmbed result:", embedInfo);
          if (embedInfo) {
            const videoUrl = normalizeWhoppUrl(embedInfo.downloadUrl || embedInfo.url || embedInfo.iframeSrc);
            bgLog('info', " Sending success response for findWhoppEmbed");
            sendResponse({
              success: true,
              embedInfo: embedInfo,
              videoUrl: videoUrl,
            });
          } else {
            bgLog('info', " No embed found, sending failure response");
            sendResponse({
              success: false,
              error: "No Whop embed found on this page.",
            });
          }
        })
        .catch((error) => {
          console.error(" Error in findWhoppEmbed promise:", error);
          try {
            sendResponse({
              success: false,
              error: error.message || "Unknown error occurred",
            });
          } catch (responseError) {
            console.error(" Failed to send error response:", responseError);
          }
        });
      break;
    default:
      // Handle fire-and-forget messages here
      switch (request.type) {
        case 'CONVERT_HLS_PROGRESS': {
          const id = request && request.downloadId ? String(request.downloadId) : null;
          if (id) {
            const rawProgress = Number(request.progress);
            // Keep conversion in-progress states below 100 until result message arrives.
            const boundedProgress = Number.isFinite(rawProgress)
              ? Math.max(0, Math.min(99, rawProgress))
              : 0;
            const status = (typeof request.status === 'string' && request.status.trim())
              ? request.status
              : 'Converting HLS stream...';

            try {
              sendProgressToContentScript(
                id,
                request.fileName || 'Video',
                0,
                0,
                boundedProgress,
                status,
                { awaitingUserInteraction: false }
              );
            } catch (_) {}
          }
          break;
        }
        case 'CONVERT_HLS_RESULT': {
          console.log(' HLS conversion result received:', request);
          const id = request && request.downloadId ? String(request.downloadId) : null;
          if (id) {
            if (request.success) {
              try { bgLog('info', ' HLS conversion success', { queueId: id, fileName: request.fileName }); } catch (_) {}
              try { sendProgressToContentScript(id, request.fileName || 'Video', 0, 0, 100, 'Completed', { awaitingUserInteraction: false }); } catch (_) {}
              try { updateGlobalDownloadState(String(id), { filename: request.fileName || 'Video', status: 'Completed', isCompleted: true, progress: 100 }); } catch (_) {}
              try { downloadTaskRegistry.markCompleted(id); } catch (_) {}
              try { propagateDownloadManagerRemoval(id, { skipStorage: false }); } catch (_) {}
            } else {
              try { bgLog('warn', ' HLS conversion reported failure', { queueId: id, error: request.error }); } catch (_) {}
              try { sendProgressToContentScript(id, request.fileName || 'Video', 0, 0, 0, `Failed: ${request.error || 'Error'}`, { awaitingUserInteraction: false }); } catch (_) {}
              try { updateGlobalDownloadState(String(id), { filename: request.fileName || 'Video', status: 'Failed', progress: 0 }); } catch (_) {}
              try { downloadTaskRegistry.markFailed(id, withWhopFailureCode(request.error || 'failed')); } catch (_) {}
              try { propagateDownloadManagerRemoval(id, { skipStorage: false }); } catch (_) {}
            }
          }
          break;
        }
        case "DEBUG_MESSAGE":
          console.log(" OFFSCREEN DEBUG:", request.message);
          break;
        case "MERGE_AUDIO_VIDEO":
          console.log(
            " Ignoring MERGE_AUDIO_VIDEO message in background script"
          );
          break;
        case "MERGE_SEGMENTS":
          console.log(
            " Ignoring MERGE_SEGMENTS message in background script"
          );
          break;
        case "MERGE_SEGMENTS_RESPONSE":
          console.log(
            " Ignoring MERGE_SEGMENTS_RESPONSE message in background script"
          );
          break;
        case "MERGE_DASH_SEGMENTS":
          console.log(
            " Ignoring MERGE_DASH_SEGMENTS message in background script"
          );
          break;
        case "MERGE_DASH_SEGMENTS_RESPONSE":
          console.log(
            " Ignoring MERGE_DASH_SEGMENTS_RESPONSE message in background script"
          );
          break;
        case "MERGE_RESPONSE":
          console.log(
            " Ignoring MERGE_RESPONSE message in background script"
          );
          // Don't send response for fire-and-forget messages
          break;
        case "MERGE_SEPARATE_AV_RESPONSE":
          console.log(
            " Ignoring MERGE_SEPARATE_AV_RESPONSE message in background script"
          );
          break;
        case "OFFSCREEN_DOCUMENT_READY":
          console.log(" Offscreen document is ready.");
          break;
        case "OFFSCREEN_ERROR":
          console.log(" Offscreen document error received.");
          break;
        case "DOWNLOAD_COMPLETE_NOTIFICATION":
          console.log(" Download completion notification received:", request.fileName);
          // Do not decrement activeDownloads here; it is decremented in the
          // specific download flow's finally block to avoid double accounting.
          sendDownloadComplete(`Download completed: ${request.fileName}`);
          break;
        default:
          if (request.action) {
            bgLog('debug', " Unknown action received:", request.action);
            if (sendResponse) {
              sendResponse({
                success: false,
                error: `Unknown action: ${request.action}`,
              });
            }
          } else {
            console.warn(" Unhandled message:", request);
            if (sendResponse) {
              sendResponse({
                success: false,
                error: "Unhandled message type",
              });
            }
          }
      }
  }
}

// Listen for download changes to prevent service worker suspension
chrome.downloads.onChanged.addListener((downloadDelta) => {
  const monitor = downloadMonitors.get(downloadDelta.id);
  if (monitor) {
    if (downloadDelta.totalBytes && typeof downloadDelta.totalBytes.current === 'number') {
      monitor.totalBytes = downloadDelta.totalBytes.current;
    }
    if (downloadDelta.bytesReceived && typeof downloadDelta.bytesReceived.current === 'number') {
      monitor.bytesReceived = downloadDelta.bytesReceived.current;
      if (monitor.totalBytes > 0 && !monitor.finished) {
        const pct = Math.min(95, (monitor.bytesReceived / Math.max(1, monitor.totalBytes)) * 100);
        monitor.notifyProgress?.(pct, 'Downloading...');
      } else if (!monitor.finished) {
        const elapsedSeconds = Math.max(0, (Date.now() - (monitor.startTime || Date.now())) / 1000);
        const bytesFactor = monitor.bytesReceived > 0 ? Math.log10(monitor.bytesReceived + 1) * 8 : 0;
        const timeFactor = Math.min(35, elapsedSeconds * 1.8);
        const syntheticPct = Math.min(94, 12 + bytesFactor + timeFactor);
        monitor.notifyProgress?.(syntheticPct, 'Downloading...');
      }
    }
    if (downloadDelta.state && downloadDelta.state.current) {
      const currentState = downloadDelta.state.current;
      if (currentState === 'complete') {
        monitor.finish?.();
      } else if (currentState === 'interrupted') {
        const reason = downloadDelta.state?.error || downloadDelta.state?.danger || 'Download interrupted';
        monitor.fail?.(new Error(reason));
      }
    }
  }

  if (downloadDelta.state && downloadDelta.state.current === "complete") {
    console.log(` Download completed: ${downloadDelta.id}`);
  }

  if (downloadDelta.state && downloadDelta.state.current === "interrupted") {
    console.log(` Download interrupted: ${downloadDelta.id}`);
  }

  // Keep service worker alive while downloads are active
  if (activeDownloads > 0) {
    console.log(
      ` Keeping service worker alive - ${activeDownloads} active downloads`
    );
  }
});

// Clean up offscreen document when extension shuts down
chrome.runtime.onSuspend.addListener(() => {
  console.log(" Extension suspending, cleaning up offscreen document...");
  closeOffscreenDocument().catch(console.error);
});

console.log(" Background script loaded successfully");
