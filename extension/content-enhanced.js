// Content script for Whop video downloader
// Prevent multiple executions
if (window.whoppDownloaderContentLoaded) {
  console.log("Whop downloader content script already loaded, skipping...");
} else {
  window.whoppDownloaderContentLoaded = true;
  (function(){
    // Only run on whop.com or subdomains
    let __whoppHostOK = false;
    try {
      const h = String(location.hostname || '').toLowerCase();
      __whoppHostOK = (h === 'whop.com') || h.endsWith('.whop.com');
    } catch (_) { __whoppHostOK = false; }
    if (!__whoppHostOK) {
      console.log("Whop content script: non-Whop host detected, exiting.");
      return;
    }
    console.log("Whop downloader content script loaded");

    // Detect standalone media documents (e.g., directly opened MP4)
    const __whoppIsStandaloneMedia = (() => {
      try {
        const ct = String(document.contentType || '').toLowerCase();
        if (ct.startsWith('video/')) return true;
      } catch {}
      try {
        const path = String(location.pathname || '').toLowerCase();
        if (/(\.mp4|\.m4v|\.mov|\.webm|\.mpg|\.mpeg)(?:$|[?#])/i.test(path)) return true;
      } catch {}
      try {
        const soleVideo = document.body && document.body.children && document.body.children.length === 1 && document.body.children[0].tagName && document.body.children[0].tagName.toLowerCase() === 'video';
        if (soleVideo) return true;
      } catch {}
      return false;
    })();

  const BRAND_ACCENT =
    (globalThis.SiteConfig?.COLORS?.brandAccent) || "#7c5cff";
  // Activation gate for overlay and card download controls
  let __whoppIsActivated = false;
  let __whoppEnforceTimer = null;
  function readActivationState(triggerScan = false) {
    try {
      chrome.storage.local.get(['isActivated'], (data) => {
        __whoppIsActivated = !!(data && data.isActivated);
        if (triggerScan && __whoppIsActivated) {
          try { scanForOverlayButtons(document); } catch {}
          try { scanForLibraryCards(document); } catch {}
        }
        if (!__whoppIsActivated) {
          // Proactively remove any injected controls when deactivated
          try { removeOverlayButtons(document); } catch {}
          try { removeCardButtons(document); } catch {}
        }
      });
    } catch (_) {}
  }

  // Hosts/extensions we consider as downloadable media sources
  // Include Mux (HLS) so we can extract <mux-player>/<mux-video> sources
  const WHOPP_MEDIA_HOST_HINTS = ['whop', 'whopp', 'mux.com', 'stream.mux'];
  const WHOPP_EXTENSIONS = ['.mp4', '.m4v', '.mov', '.webm', '.mpg', '.mpeg', '.m3u8', '.mpd'];

  function normalizeWhoppUrl(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('blob:') || trimmed.startsWith('data:')) return null;
    try {
      return new URL(trimmed, window.location.href).href;
    } catch (_) {
      return null;
    }
  }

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

  function inferWhoppTitle(videoEl) {
    const attrTitle =
      videoEl?.getAttribute('data-title') ||
      videoEl?.getAttribute('title') ||
      videoEl?.getAttribute('aria-label');
    if (attrTitle && attrTitle.trim()) return attrTitle.trim();

    try {
      const heading = videoEl?.closest('section, article, div')?.querySelector('h1, h2, h3');
      if (heading && heading.textContent && heading.textContent.trim()) {
        return heading.textContent.trim();
      }
    } catch (_) {}

    if (document.title && document.title.trim()) {
      return document.title.replace(/\s*\|\s*Whopp$/i, '').trim();
    }

    return 'Whop Video';
  }

  function normalizeWhoppTitle(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
  }

  function isGenericWhoppTitle(title) {
    const normalized = normalizeWhoppTitle(title);
    if (!normalized) return true;
    const lower = normalized.toLowerCase();
    const docTitle = normalizeWhoppTitle(document.title || '').toLowerCase();
    if (docTitle && lower === docTitle) return true;
    if (lower === 'whopp video' || lower === 'whop video') return true;
    return false;
  }

  function betterWhoppTitle(primary, secondary) {
    const a = normalizeWhoppTitle(primary);
    const b = normalizeWhoppTitle(secondary);
    if (!a) return b || '';
    if (!b) return a;
    const aGeneric = isGenericWhoppTitle(a);
    const bGeneric = isGenericWhoppTitle(b);
    if (aGeneric !== bGeneric) return aGeneric ? b : a;
    return b.length > a.length ? b : a;
  }

  function titleFromMuxElement(el) {
    try {
      if (!el) return '';
      const direct = normalizeWhoppTitle(el.getAttribute?.('title') || el.getAttribute?.('aria-label') || '');
      if (direct) return direct;

      const rootHost = el.getRootNode && el.getRootNode().host;
      const hostIsMuxPlayer = rootHost && String(rootHost.tagName || '').toLowerCase() === 'mux-player';
      if (hostIsMuxPlayer) {
        const hostTitle = normalizeWhoppTitle(rootHost.getAttribute?.('title') || rootHost.getAttribute?.('aria-label') || '');
        if (hostTitle) return hostTitle;
      }

      const nearestMuxPlayer = el.closest?.('mux-player');
      if (nearestMuxPlayer) {
        const nearestTitle = normalizeWhoppTitle(nearestMuxPlayer.getAttribute?.('title') || nearestMuxPlayer.getAttribute?.('aria-label') || '');
        if (nearestTitle) return nearestTitle;
      }
    } catch (_) {}
    return '';
  }

  function generateWhoppId(url, element) {
    const base = url || element?.id || element?.className || Math.random().toString(36);
    let hash = 0;
    for (let i = 0; i < base.length; i += 1) {
      hash = (hash * 31 + base.charCodeAt(i)) >>> 0;
    }
    return `whopp_${hash.toString(16)}`;
  }

  function describeWhoppContainer(container) {
    if (!container || !(container instanceof Element)) return null;
    if (container.id) return `#${container.id}`;
    if (container.className && typeof container.className === 'string') {
      const classes = container.className.trim().split(/\s+/).filter(Boolean);
      if (classes.length) {
        return `${container.tagName.toLowerCase()}.${classes.slice(0, 3).join('.')}`;
      }
    }
    return container.tagName ? container.tagName.toLowerCase() : null;
  }

  function buildWhoppVideoInfo(downloadUrl, videoEl, container) {
    const title = inferWhoppTitle(videoEl);
    const fileExt = (() => {
      try {
        const parsed = new URL(downloadUrl);
        const match = parsed.pathname.match(/\.([a-z0-9]{2,5})(?:$|[?#])/i);
        if (match) return match[0];
      } catch (_) {}
      return '.mp4';
    })();

    const fileName = `${slugifyWhoppTitle(title)}${fileExt}`;
    const duration = (videoEl && Number.isFinite(videoEl.duration))
      ? Math.round(videoEl.duration)
      : null;

    return {
      id: generateWhoppId(downloadUrl, videoEl),
      title,
      url: downloadUrl,
      downloadUrl,
      fileName,
      duration,
      isWhoppVideo: true,
      source: 'video-element',
      pageUrl: window.location.href,
      element: videoEl || null,
      containerSelector: container ? describeWhoppContainer(container) : null,
    };
  }

  function extractMuxFromElement(el) {
    try {
      if (!el) return null;
      // Prefer direct m3u8 if present on <mux-video>
      const isMuxVideo = el.tagName && el.tagName.toLowerCase() === 'mux-video';
      const isMuxPlayer = el.tagName && el.tagName.toLowerCase() === 'mux-player';

      let src = null;
      if (isMuxVideo) {
        // Prefer cast-src (often has a more broadly accessible manifest URL)
        src = el.getAttribute('cast-src') || el.getAttribute('src') || null;
      }
      if (!src && isMuxPlayer) {
        // Try nested <mux-video>, including shadow DOM descendants.
        const nestedMuxVideo = deepQueryAll(el, 'mux-video[cast-src], mux-video[src]')
          .find((node) => node !== el && (node.getAttribute?.('cast-src') || node.getAttribute?.('src')));
        if (nestedMuxVideo) {
          src = nestedMuxVideo.getAttribute('cast-src') || nestedMuxVideo.getAttribute('src') || null;
        }
      }
      // Fallback for pages where mux-player only exposes playback-id.
      if (!src && isMuxPlayer) {
        const playbackId = el.getAttribute('playback-id') || el.getAttribute('data-playback-id');
        if (playbackId) {
          src = `https://stream.mux.com/${String(playbackId).trim()}.m3u8`;
        }
      }
      const normalized = normalizeWhoppUrl(src);
      if (!normalized || !isWhoppMediaUrl(normalized)) return null;

      // Build info; use mux-player title if present
      const title = titleFromMuxElement(el) || inferWhoppTitle(null);
      // Try to find poster/thumbnail
      let poster = null;
      try {
        const host = isMuxPlayer
          ? el
          : (el.getRootNode && el.getRootNode().host && String(el.getRootNode().host.tagName).toLowerCase() === 'mux-player'
            ? el.getRootNode().host
            : null);
        if (host) {
          // search deeply within host's shadowRoot for media-poster-image
          const posterCandidates = deepQueryAll(host, 'media-poster-image');
          const posterEl = posterCandidates && posterCandidates.length ? posterCandidates[0] : null;
          if (posterEl) {
            poster = posterEl.getAttribute('src');
            if (!poster && posterEl.shadowRoot) {
              const img = posterEl.shadowRoot.querySelector('img#image[src]');
              if (img) poster = img.getAttribute('src');
            }
          }
        }
      } catch (_) {}

      const info = buildWhoppVideoInfo(normalized, null, isMuxPlayer ? el : (isMuxVideo ? el : null));
      info.title = title || info.title;
      info.source = 'mux-player';
      if (poster) { info.poster = poster; info.thumbnail = poster; }
      return info;
    } catch (_) {
      return null;
    }
  }

  function deepQueryAll(rootNode, selector) {
    const out = [];
    const visited = new Set();
    function visit(node) {
      if (!node || visited.has(node)) return;
      visited.add(node);
      // Element matches selector
      if (node.nodeType === 1) {
        const el = node;
        try { if (el.matches && el.matches(selector)) out.push(el); } catch (_) {}
        // Descend into shadow DOM if present
        try { if (el.shadowRoot) visit(el.shadowRoot); } catch (_) {}
        // Children
        try {
          const children = el.children || [];
          for (let i = 0; i < children.length; i += 1) visit(children[i]);
        } catch (_) {}
      }
      // Document or fragment
      if (node.nodeType === 9 || node.nodeType === 11) {
        try {
          const ch = node.childNodes || [];
          for (let i = 0; i < ch.length; i += 1) visit(ch[i]);
        } catch (_) {}
      }
    }
    try { visit(rootNode || document); } catch (_) {}
    return out;
  }

  function canonicalWhoppMediaKey(rawUrl) {
    const normalized = normalizeWhoppUrl(rawUrl);
    if (!normalized) return '';
    try {
      const parsed = new URL(normalized);
      return `${parsed.origin}${parsed.pathname}`.toLowerCase();
    } catch (_) {
      return normalized.toLowerCase();
    }
  }

  function hasAuthTokenLikeParams(rawUrl) {
    const normalized = normalizeWhoppUrl(rawUrl);
    if (!normalized) return false;
    try {
      const parsed = new URL(normalized);
      const keys = Array.from(parsed.searchParams.keys()).map((k) => String(k).toLowerCase());
      return keys.some((key) => key === 'token' || key === 'expires' || key === 'signature' || key === 'skid');
    } catch (_) {
      return false;
    }
  }

  function shouldPreferWhoppVideoCandidate(current, candidate) {
    if (!current) return true;
    const currentUrl = normalizeWhoppUrl(current.downloadUrl || current.url || '');
    const candidateUrl = normalizeWhoppUrl(candidate.downloadUrl || candidate.url || '');
    if (!candidateUrl) return false;
    if (!currentUrl) return true;

    const candidateHasToken = hasAuthTokenLikeParams(candidateUrl);
    const currentHasToken = hasAuthTokenLikeParams(currentUrl);
    if (candidateHasToken !== currentHasToken) {
      return candidateHasToken;
    }

    const candidateHasQuery = candidateUrl.includes('?');
    const currentHasQuery = currentUrl.includes('?');
    if (candidateHasQuery !== currentHasQuery) {
      return candidateHasQuery;
    }

    if (candidateUrl.length !== currentUrl.length) {
      return candidateUrl.length > currentUrl.length;
    }

    const candidateHasPoster = !!(candidate.poster || candidate.thumbnail);
    const currentHasPoster = !!(current.poster || current.thumbnail);
    if (candidateHasPoster !== currentHasPoster) {
      return candidateHasPoster;
    }

    const currentTitle = normalizeWhoppTitle(current.title || '');
    const candidateTitle = normalizeWhoppTitle(candidate.title || '');
    const currentGenericTitle = isGenericWhoppTitle(currentTitle);
    const candidateGenericTitle = isGenericWhoppTitle(candidateTitle);
    if (currentGenericTitle !== candidateGenericTitle) {
      return !candidateGenericTitle;
    }

    return false;
  }

  function collectWhoppVideos(root = document) {
    const results = [];
    const seen = new Set();
    const indexByMediaKey = new Map();

    function registerWhoppVideo(info) {
      if (!info || typeof info !== 'object') return;
      const normalized = normalizeWhoppUrl(info.downloadUrl || info.url || '');
      if (!normalized || !isWhoppMediaUrl(normalized)) return;

      const canonicalKey = canonicalWhoppMediaKey(normalized);
      const normalizedInfo = {
        ...info,
        downloadUrl: normalized,
        url: normalized,
      };

      const existingIndex = canonicalKey ? indexByMediaKey.get(canonicalKey) : undefined;
      if (existingIndex !== undefined) {
        const existing = results[existingIndex] || {};
        const preferIncoming = shouldPreferWhoppVideoCandidate(existing, normalizedInfo);
        const preferred = preferIncoming ? { ...existing, ...normalizedInfo } : { ...normalizedInfo, ...existing };
        const mergedTitle = betterWhoppTitle(existing.title, normalizedInfo.title);
        if (mergedTitle) preferred.title = mergedTitle;
        const finalExt = (() => {
          try {
            const parsed = new URL(preferred.downloadUrl || preferred.url || '');
            const match = parsed.pathname.match(/\.([a-z0-9]{2,5})(?:$|[?#])/i);
            if (match) return match[0];
          } catch (_) {}
          return '.mp4';
        })();
        preferred.fileName = `${slugifyWhoppTitle(preferred.title || 'whop-video')}${finalExt}`;

        if (preferIncoming) {
          results[existingIndex] = preferred;
        }
      } else {
        if (seen.has(normalized)) return;
        results.push(normalizedInfo);
        if (canonicalKey) {
          indexByMediaKey.set(canonicalKey, results.length - 1);
        }
      }

      seen.add(normalized);
    }

    try {
      const videoElements = deepQueryAll(root, 'video');
      videoElements.forEach((videoEl) => {
        if (!(videoEl instanceof HTMLVideoElement)) return;

        const candidates = new Set();
        if (videoEl.currentSrc) candidates.add(normalizeWhoppUrl(videoEl.currentSrc));
        if (videoEl.src) candidates.add(normalizeWhoppUrl(videoEl.src));

        // Check source children (light or shadow descendants handled by deep query)
        const sources = [];
        try { videoEl.querySelectorAll && sources.push(...videoEl.querySelectorAll('source[src]')); } catch (_) {}
        sources.forEach((source) => {
          const normalized = normalizeWhoppUrl(source.src);
          if (normalized) candidates.add(normalized);
        });

        for (const candidate of candidates) {
          if (!candidate || !isWhoppMediaUrl(candidate)) continue;
          const container = videoEl.closest(
            '.video-container, [data-testid="video-container"], .whopp-video-container, .whopp-player-container, [data-whopp-player], .player-wrapper'
          ) || videoEl.parentElement;
          registerWhoppVideo(buildWhoppVideoInfo(candidate, videoEl, container));
          break;
        }
      });

      if (results.length === 0) {
        const posterVideos = deepQueryAll(root, 'video[poster]');
        posterVideos.forEach((videoEl) => {
          const poster = normalizeWhoppUrl(videoEl.poster);
          if (!poster || !isWhoppMediaUrl(poster)) return;
          const container = videoEl.closest(
            '.video-container, [data-testid="video-container"], .whopp-video-container, .whopp-player-container, [data-whopp-player], .player-wrapper'
          ) || videoEl.parentElement;
          registerWhoppVideo(buildWhoppVideoInfo(poster, videoEl, container));
        });
      }

      if (results.length === 0) {
        const meta = root.querySelector('meta[property="og:video"], meta[property="og:video:url"]');
        if (meta && meta.content) {
          const normalized = normalizeWhoppUrl(meta.content);
          if (normalized && isWhoppMediaUrl(normalized)) {
            registerWhoppVideo(buildWhoppVideoInfo(normalized, null, null));
          }
        }
      }
    } catch (error) {
      console.warn('⚠️ Failed to collect Whop videos:', error);
    }
    // Try Mux <mux-player>/<mux-video>
    try {
      const muxNodes = deepQueryAll(root, 'mux-video, mux-player');
      muxNodes.forEach((node) => {
        const info = extractMuxFromElement(node);
        if (!info || !info.downloadUrl) return;
        registerWhoppVideo(info);
      });
    } catch (_) {}

    try {
      const byPlaybackId = new Map();
      const parsePlaybackId = (rawUrl) => {
        const normalized = normalizeWhoppUrl(rawUrl);
        if (!normalized) return '';
        try {
          const parsed = new URL(normalized);
          if (parsed.hostname.toLowerCase() !== 'stream.mux.com') return '';
          const match = parsed.pathname.match(/^\/([^/?#]+)\.m3u8$/i);
          return match ? match[1] : '';
        } catch (_) {
          return '';
        }
      };

      results.forEach((item, idx) => {
        const playbackId = parsePlaybackId(item?.downloadUrl || item?.url || '');
        if (!playbackId) return;
        const list = byPlaybackId.get(playbackId) || [];
        list.push({ index: idx, item });
        byPlaybackId.set(playbackId, list);
      });

      const removeIndexes = new Set();
      for (const entries of byPlaybackId.values()) {
        if (!entries || entries.length < 2) continue;

        const bestTitle = entries.reduce((acc, entry) => betterWhoppTitle(acc, entry?.item?.title), '');
        const preferredEntry = entries.reduce((best, entry) => {
          if (!best) return entry;
          return shouldPreferWhoppVideoCandidate(best.item, entry.item) ? entry : best;
        }, null);

        if (!preferredEntry) continue;
        if (bestTitle) {
          preferredEntry.item.title = bestTitle;
          const ext = (() => {
            try {
              const parsed = new URL(preferredEntry.item.downloadUrl || preferredEntry.item.url || '');
              const match = parsed.pathname.match(/\.([a-z0-9]{2,5})(?:$|[?#])/i);
              if (match) return match[0];
            } catch (_) {}
            return '.mp4';
          })();
          preferredEntry.item.fileName = `${slugifyWhoppTitle(bestTitle)}${ext}`;
        }

        entries.forEach((entry) => {
          if (entry.index !== preferredEntry.index) {
            removeIndexes.add(entry.index);
          }
        });
      }

      if (removeIndexes.size > 0) {
        const filtered = results.filter((_, idx) => !removeIndexes.has(idx));
        results.length = 0;
        results.push(...filtered);
      }
    } catch (_) {}

    return results;
  }

  // Function to extract video information from the current page
  function extractVideoInfo() {
    const videos = collectWhoppVideos(document);
    return videos.length > 0 ? videos[0] : null;
  }

  function getAllWhoppEmbeds() {
    return collectWhoppVideos(document);
  }

  function normalizeWhitespace(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
  }

  function normalizeWhoppPermalink(raw) {
    const normalized = normalizeWhoppUrl(raw);
    if (!normalized) return null;
    try {
      const parsed = new URL(normalized);
      parsed.hash = '';
      return parsed.toString();
    } catch (_) {
      return normalized;
    }
  }

  function nearestWhoppPermalink(node) {
    if (!node || !(node instanceof Element)) return normalizeWhoppPermalink(window.location.href);
    const anchor =
      node.closest('a[href]') ||
      node.querySelector('a[href*="/joined/"], a[href*="/app/"], a[href]');
    const href = anchor?.getAttribute?.('href') || anchor?.href || '';
    return normalizeWhoppPermalink(href) || normalizeWhoppPermalink(window.location.href);
  }

  function inferImageTitle(img, index) {
    const alt = normalizeWhitespace(img?.getAttribute?.('alt') || '');
    if (alt && !/^profile picture$/i.test(alt)) return alt;

    const nearbyHeading = img?.closest('figure, article, section, div')?.querySelector?.('h1, h2, h3, h4, strong');
    const headingText = normalizeWhitespace(nearbyHeading?.textContent || '');
    if (headingText) return headingText;

    return `Whop Image ${index + 1}`;
  }

  function collectWhoppImages(root = document) {
    const out = [];
    const seen = new Set();
    const blockedPattern = /(avatar|profile|emoji|icon|logo|default_avatars|analytics\.twitter|adsct)/i;

    const images = deepQueryAll(root, 'img');
    images.forEach((img, index) => {
      const src = normalizeWhoppUrl(
        img?.currentSrc ||
        img?.getAttribute?.('src') ||
        img?.src ||
        ''
      );
      if (!src || seen.has(src)) return;

      const alt = normalizeWhitespace(img?.getAttribute?.('alt') || '');
      const width = Number(img?.naturalWidth || img?.width || 0);
      const height = Number(img?.naturalHeight || img?.height || 0);
      const area = width * height;

      if (width < 140 || height < 90 || area < 30000) return;
      if (blockedPattern.test(src) || blockedPattern.test(alt)) return;

      seen.add(src);
      out.push({
        id: generateWhoppId(src, `img_${index}`),
        type: 'image',
        title: inferImageTitle(img, out.length),
        url: src,
        width,
        height,
        permalink: nearestWhoppPermalink(img),
        source: 'image-element',
        pageUrl: window.location.href,
      });
    });

    return out.slice(0, 50);
  }

  function cleanTextBody(raw) {
    const lines = String(raw || '')
      .split(/\n+/)
      .map((line) => normalizeWhitespace(line))
      .filter(Boolean)
      .filter((line) => !/^(like|share)$/i.test(line))
      .filter((line) => !/^\d[\d,]*$/.test(line));
    return normalizeWhitespace(lines.join('\n\n'));
  }

  function extractCandidateTextFromNode(node) {
    if (!node) return '';
    const paragraphs = Array.from(node.querySelectorAll('p, li, blockquote'))
      .map((el) => normalizeWhitespace(el.textContent || ''))
      .filter((text) => text.length >= 20);
    if (paragraphs.length > 0) {
      return cleanTextBody(paragraphs.join('\n\n'));
    }
    return cleanTextBody(node.innerText || node.textContent || '');
  }

  function collectWhoppTextPosts(root = document) {
    const out = [];
    const seen = new Set();
    const candidates = Array.from(
      root.querySelectorAll(
        'article, [role="article"], button, div[role="button"][id$="_content"], div[id^="post_"][id$="_content"], div[id^="post_"][id$="_container"]'
      )
    );

    candidates.forEach((node, index) => {
      if (!(node instanceof Element)) return;
      if (node.closest('nav, aside, [role="navigation"], [role="complementary"], header, footer')) return;

      const raw = normalizeWhitespace(node.innerText || node.textContent || '');
      if (raw.length < 120) return;

      const text = extractCandidateTextFromNode(node);
      if (text.length < 80) return;

      const engagementHints = /(?:\blike\b.*\bshare\b|\bshare\b.*\blike\b)/i.test(raw);
      const paragraphCount = node.querySelectorAll('p').length;
      const hasPostId = /^post_/i.test(String(node.id || ''));
      if (!engagementHints && !hasPostId && paragraphCount < 2 && text.length < 200) return;

      const key = `${text.slice(0, 220)}|${nearestWhoppPermalink(node) || ''}`;
      if (seen.has(key)) return;
      seen.add(key);

      const heading = normalizeWhitespace(
        node.querySelector('h1, h2, h3, h4, strong')?.textContent || ''
      );
      const firstLine = normalizeWhitespace(text.split('\n')[0] || '');
      const title = heading || firstLine.slice(0, 80) || `Whop Post ${index + 1}`;

      out.push({
        id: generateWhoppId(key, `text_${index}`),
        type: 'text',
        title,
        text,
        permalink: nearestWhoppPermalink(node),
        source: 'post-text',
        pageUrl: window.location.href,
      });
    });

    if (out.length === 0) {
      const fallbackNodes = Array.from(root.querySelectorAll('main p, main li, [role="main"] p, [role="main"] li'));
      fallbackNodes.forEach((node, index) => {
        const text = cleanTextBody(node.textContent || '');
        if (text.length < 100) return;
        const key = text.slice(0, 220);
        if (seen.has(key)) return;
        seen.add(key);
        out.push({
          id: generateWhoppId(key, `fallback_text_${index}`),
          type: 'text',
          title: `Whop Notes ${out.length + 1}`,
          text,
          permalink: normalizeWhoppPermalink(window.location.href),
          source: 'content-text',
          pageUrl: window.location.href,
        });
      });
    }

    return out.slice(0, 50);
  }

  function extractWhoppAssets() {
    const videos = getAllWhoppEmbeds();
    const images = collectWhoppImages(document);
    const texts = collectWhoppTextPosts(document);
    return {
      page: {
        url: window.location.href,
        title: document.title || 'Whop',
      },
      counts: {
        videos: videos.length,
        images: images.length,
        texts: texts.length,
      },
      videos,
      images,
      texts,
    };
  }

  // Listen for messages from popup
  chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    const action = request?.action;
    if (action === "getVideoInfo") {
      const videoInfo = extractVideoInfo();
      if (videoInfo) {
        sendResponse({ success: true, videoInfo });
      } else {
        sendResponse({ success: false, error: "No Whop video detected" });
      }
      return true;
    }

    if (action === "getAllWhoppEmbeds") {
      const allEmbeds = getAllWhoppEmbeds();
      sendResponse({ success: allEmbeds.length > 0, embeds: allEmbeds });
      return true;
    }

    if (action === "extractWhoppAssets") {
      const assets = extractWhoppAssets();
      sendResponse({ success: true, assets });
      return true;
    }

    return false;
  });

  // Cross-tab UI synchronization and DOM bridge
  async function requestDownloadSnapshot() {
    try {
      const resp = await chrome.runtime.sendMessage({ action: 'getDownloadSnapshot' });
      if (resp && resp.success) {
        try {
          window.dispatchEvent(new CustomEvent('whoppDownloader:stateSnapshot', { detail: resp.snapshot }));
        } catch (_) {}
      }
    } catch (e) {
      // ignore
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      requestDownloadSnapshot();
    }
  });

  window.addEventListener('whoppDownloader:requestSnapshot', () => {
    requestDownloadSnapshot();
  });

  window.addEventListener('whoppDownloader:cancelDownload', (ev) => {
    try {
      const detail = ev?.detail || {};
      const downloadId = detail.downloadId != null ? String(detail.downloadId) : null;
      if (!downloadId) return;
      chrome.runtime.sendMessage({ action: 'cancelDownload', downloadId });
    } catch (_) {}
  });

  window.addEventListener('whoppDownloader:clearCompleted', () => {
    try {
      chrome.runtime.sendMessage({ action: 'downloadManagerRemoveEntries' });
    } catch (_) {}
  });

  window.addEventListener('whoppDownloader:openManager', () => {
    try { chrome.runtime.sendMessage({ action: 'openDownloadManager' }); } catch (_) {}
  });

  // Function to periodically check for new Whop embeds (for dynamic content)
  function checkForNewEmbeds() {
    const videoInfo = extractVideoInfo();
    if (!videoInfo) return;
    console.log("Whop video detected:", videoInfo);
    // Dedupe notifications to background (avoid spam)
    try {
      const sig = String(videoInfo.downloadUrl || videoInfo.url || videoInfo.id || 'none');
      const now = Date.now();
      if (!window.__whoppLastEmbedSig) { window.__whoppLastEmbedSig = sig; window.__whoppLastEmbedTs = now; }
      const same = window.__whoppLastEmbedSig === sig;
      const recent = (now - (window.__whoppLastEmbedTs || 0)) < 6000;
      if (same && recent) return;
      window.__whoppLastEmbedSig = sig; window.__whoppLastEmbedTs = now;
    } catch {}

    // Optionally notify the background script about new embeds
    try {
      if (chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage({
          action: "whoppEmbedDetected",
          videoInfo: videoInfo,
        }).catch(() => {});
      }
    } catch (_) {}
  }

  // ===========================
  // Inline overlay download button (mirrors Vimeo behaviour)
  // ===========================
  const OVERLAY_BUTTON_ID = "whopp-download-overlay-btn";
  const OVERLAY_ACCENT = BRAND_ACCENT;
  const overlayInjected = new WeakSet();

  const OVERLAY_CONTAINER_SELECTOR = 
    ".video-container, [data-testid='video-container'], .whopp-video-container, .whopp-player-container, [data-whopp-player], .player-wrapper";

  function findOverlayContainers(root = document) {
    const containers = new Set();
    try {
      const videos = root.querySelectorAll('video');
      videos.forEach((videoEl) => {
        if (!(videoEl instanceof HTMLVideoElement)) return;
        const container = videoEl.closest(OVERLAY_CONTAINER_SELECTOR) || videoEl.parentElement || videoEl;
        if (container instanceof Element) containers.add(container);
      });
      // Also consider Mux <mux-player> components as containers
      root.querySelectorAll('mux-player, mux-video').forEach((muxEl) => {
        const container = muxEl.closest(OVERLAY_CONTAINER_SELECTOR) || muxEl;
        if (container instanceof Element) containers.add(container);
      });
    } catch (error) {
      console.warn("⚠️ Error locating Whop video containers:", error);
    }
    return Array.from(containers);
  }

  function ensureOverlayPositioning(container) {
    try {
      if (!container || !container.tagName) return;
      const tn = String(container.tagName).toLowerCase();
      // Never change positioning on these elements to avoid breaking native viewers
      if (tn === 'video' || tn === 'body' || tn === 'html') return;
      const style = getComputedStyle(container);
      if (!style.position || style.position === "static") {
        container.style.position = "relative";
      }
    } catch {}
  }

  function resolveVideoInfoFromContainer(container) {
    if (!container) return null;
    const videos = collectWhoppVideos(container);
    if (videos.length > 0) return videos[0];

    const attrUrl = container.getAttribute('data-share-url') || container.dataset?.shareUrl || null;
    const normalized = normalizeWhoppUrl(attrUrl);
    if (normalized && isWhoppMediaUrl(normalized)) {
      return buildWhoppVideoInfo(normalized, null, container);
    }

    return null;
  }

  function createOverlayButton() {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = `${OVERLAY_BUTTON_ID}-${Math.random().toString(36).slice(2, 7)}`;
    btn.textContent = "Download";
    btn.title = "Download this Whop video";
    btn.style.cssText = [
      "position:absolute",
      "top:12px",
      "right:12px",
      "z-index:2147483647",
      "padding:7px 12px",
      "font-size:12px",
      "font-weight:600",
      `background:${OVERLAY_ACCENT}`,
      "color:#fff",
      "border:none",
      "border-radius:8px",
      "box-shadow:0 2px 10px rgba(0,0,0,0.35)",
      "cursor:pointer",
      "opacity:0.94",
      "transition:opacity .2s ease, transform .1s ease",
      "user-select:none",
      "pointer-events:auto",
    ].join(";");
    btn.onmouseenter = () => (btn.style.opacity = "1");
    btn.onmouseleave = () => (btn.style.opacity = "0.94");
    btn.onmousedown = () => (btn.style.transform = "scale(0.97)");
    btn.onmouseup = () => (btn.style.transform = "scale(1)");
    return btn;
  }

  function attachOverlayButton(container) {
    if (!__whoppIsActivated) return;
    if (__whoppIsStandaloneMedia) return; // Avoid interfering with native media viewer
    if (!container || overlayInjected.has(container)) return;

    if (container.querySelector(`[id^='${OVERLAY_BUTTON_ID}']`)) {
      overlayInjected.add(container);
      return;
    }

    ensureOverlayPositioning(container);
    const btn = createOverlayButton();

    btn.addEventListener(
      "click",
      async (event) => {
        event.preventDefault();
        event.stopPropagation();

        const previousLabel = btn.textContent;
        btn.disabled = true;
        btn.textContent = "Starting...";

        try {
          // Ensure the download manager is visible
          try {
            if (globalThis.globalDownloadManager) {
              globalThis.globalDownloadManager.show();
            } else {
              chrome.runtime.sendMessage({ action: "openDownloadManager" });
            }
          } catch {}

          const videoInfo = resolveVideoInfoFromContainer(container) || extractVideoInfo();
          if (!videoInfo || !(videoInfo.downloadUrl || videoInfo.url)) {
            throw new Error('No Whop video detected in this container');
          }

          const targetUrl = videoInfo.downloadUrl || videoInfo.url;

          await chrome.runtime.sendMessage({
            action: "downloadVideo",
            url: targetUrl,
            videoInfo,
            selectedQualityIndex: null,
          });
        } catch (error) {
          console.warn("⚠️ Failed to start Whop download from overlay:", error);
        } finally {
          btn.disabled = false;
          btn.textContent = previousLabel;
        }
      },
      { capture: true }
    );

    try {
      const tn = String(container.tagName || '').toLowerCase();
      // Avoid injecting directly into <video>, <body>, or <html>
      if (tn === 'video' || tn === 'body' || tn === 'html') {
        overlayInjected.add(container);
        try { ensureViewportDownloadButton(); } catch (_) {}
        return;
      }
      container.appendChild(btn);
    } catch (_) {
      try { ensureViewportDownloadButton(); } catch (_) {}
      return;
    }
    overlayInjected.add(container);
  }

  function scanForOverlayButtons(root = document) {
    if (!__whoppIsActivated) return;
    if (__whoppIsStandaloneMedia) return; // Do not inject overlays on standalone media documents
    try {
      const containers = findOverlayContainers(root);
      if (!containers || containers.length === 0) {
        // If no suitable containers found but we have a <video>, use viewport fallback
        if (document.querySelector('video')) { try { ensureViewportDownloadButton(); } catch (_) {} }
        return;
      }
      try { removeViewportDownloadButton(); } catch (_) {}
      containers.forEach((container) => attachOverlayButton(container));
    } catch (error) {
      console.warn("⚠️ Error scanning for Whop overlay containers:", error);
    }
  }

  function removeOverlayButtons(root = document) {
    try {
      root.querySelectorAll(`[id^='${OVERLAY_BUTTON_ID}']`).forEach((el) => { try { el.remove(); } catch (_) {} });
    } catch (_) {}
  }

  // ===========================
  // Standalone media floating button (safe for raw MP4 pages)
  // ===========================
  const STANDALONE_BUTTON_ID = "whopp-standalone-download";
  function createStandaloneButton() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = STANDALONE_BUTTON_ID;
    btn.textContent = 'Download';
    btn.title = 'Download this Whop video';
    btn.style.cssText = [
      'position:fixed',
      'top:12px',
      'right:12px',
      'z-index:2147483647',
      'padding:7px 12px',
      'font-size:12px',
      'font-weight:600',
      `background:${OVERLAY_ACCENT}`,
      'color:#fff',
      'border:none',
      'border-radius:8px',
      'box-shadow:0 2px 10px rgba(0,0,0,0.35)',
      'cursor:pointer',
      'opacity:0.94',
      'transition:opacity .2s ease, transform .1s ease',
      'user-select:none',
      'pointer-events:auto',
    ].join(';');
    btn.onmouseenter = () => (btn.style.opacity = '1');
    btn.onmouseleave = () => (btn.style.opacity = '0.94');
    btn.onmousedown = () => (btn.style.transform = 'scale(0.97)');
    btn.onmouseup = () => (btn.style.transform = 'scale(1)');
    return btn;
  }

  // ===========================
  // Viewport fallback button for tricky layouts
  // ===========================
  const VIEWPORT_BUTTON_ID = 'whopp-viewport-download';
  function createViewportDownloadButton() {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.id = VIEWPORT_BUTTON_ID;
    btn.textContent = 'Download';
    btn.title = 'Download this Whop video';
    btn.style.cssText = [
      'position:fixed',
      'top:12px',
      'right:12px',
      'z-index:2147483647',
      'padding:7px 12px',
      'font-size:12px',
      'font-weight:600',
      `background:${OVERLAY_ACCENT}`,
      'color:#fff',
      'border:none',
      'border-radius:8px',
      'box-shadow:0 2px 10px rgba(0,0,0,0.35)',
      'cursor:pointer',
      'opacity:0.94',
      'transition:opacity .2s ease, transform .1s ease',
      'user-select:none',
      'pointer-events:auto',
    ].join(';');
    btn.onmouseenter = () => (btn.style.opacity = '1');
    btn.onmouseleave = () => (btn.style.opacity = '0.94');
    btn.onmousedown = () => (btn.style.transform = 'scale(0.97)');
    btn.onmouseup = () => (btn.style.transform = 'scale(1)');
    btn.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopPropagation();
      const prev = btn.textContent;
      btn.disabled = true;
      btn.textContent = 'Starting...';
      try {
        const info = extractVideoInfo();
        if (!info || !(info.downloadUrl || info.url)) throw new Error('No Whop video detected');
        const url = info.downloadUrl || info.url;
        await chrome.runtime.sendMessage({ action: 'downloadVideo', url, videoInfo: info, selectedQualityIndex: null });
      } catch (e) {
        console.warn('⚠️ Failed to start download (viewport fallback):', e);
      } finally {
        btn.disabled = false;
        btn.textContent = prev;
      }
    }, { capture: true });
    return btn;
  }
  function ensureViewportDownloadButton() {
    try {
      if (!__whoppIsActivated || __whoppIsStandaloneMedia) { removeViewportDownloadButton(); return; }
      if (document.getElementById(VIEWPORT_BUTTON_ID)) return;
      const btn = createViewportDownloadButton();
      (document.body || document.documentElement).appendChild(btn);
    } catch {}
  }
  function removeViewportDownloadButton() { try { const el = document.getElementById(VIEWPORT_BUTTON_ID); if (el) el.remove(); } catch {} }

  function removeStandaloneButton() {
    try { const el = document.getElementById(STANDALONE_BUTTON_ID); if (el) el.remove(); } catch {}
  }

  function ensureStandaloneDownloadButton() {
    try {
      if (!__whoppIsActivated || !__whoppIsStandaloneMedia) { removeStandaloneButton(); return; }
      if (document.getElementById(STANDALONE_BUTTON_ID)) return; // already present
      const btn = createStandaloneButton();
      btn.addEventListener('click', async (event) => {
        event.preventDefault();
        event.stopPropagation();
        const prev = btn.textContent;
        btn.disabled = true;
        btn.textContent = 'Starting...';
        try {
          const info = extractVideoInfo();
          if (!info || !(info.downloadUrl || info.url)) throw new Error('No Whop video detected');
          const url = info.downloadUrl || info.url;
          await chrome.runtime.sendMessage({ action: 'downloadVideo', url, videoInfo: info, selectedQualityIndex: null });
        } catch (e) {
          console.warn('⚠️ Failed to start download on standalone page:', e);
        } finally {
          btn.disabled = false;
          btn.textContent = prev;
        }
      }, { capture: true });
      (document.body || document.documentElement).appendChild(btn);
    } catch (e) {
      // ignore
    }
  }

  // ===========================
  // Library card download button
  // ===========================
  const CARD_BUTTON_CLASS = "whopp-download-card-button";
  let cardButtonStyleInjected = false;

  function ensureCardButtonStyles() {
    if (cardButtonStyleInjected) return;
    try {
      const head = document.head || document.documentElement;
      if (!head) return;
      const existing = head.querySelector(
        `style[data-whopp-button='card']`
      );
      if (existing) {
        cardButtonStyleInjected = true;
        return;
      }
      const style = document.createElement("style");
      style.type = "text/css";
      style.setAttribute("data-whopp-button", "card");
      style.textContent = `
.${CARD_BUTTON_CLASS} {
  position: absolute;
  bottom: 12px;
  right: 12px;
  width: 40px;
  height: 40px;
  border-radius: 9999px;
  background: ${BRAND_ACCENT};
  color: #fff;
  border: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.28);
  cursor: pointer;
  opacity: 0.94;
  transition: opacity 0.2s ease, transform 0.15s ease, box-shadow 0.15s ease;
  z-index: 2147483646;
  padding: 0;
}
.${CARD_BUTTON_CLASS}:hover {
  opacity: 1;
  transform: translateY(-1px);
  box-shadow: 0 10px 20px rgba(0, 0, 0, 0.35);
}
.${CARD_BUTTON_CLASS}:active {
  transform: scale(0.94);
}
.${CARD_BUTTON_CLASS}:disabled {
  opacity: 0.6;
  cursor: progress;
  box-shadow: 0 4px 10px rgba(0, 0, 0, 0.2);
}
.${CARD_BUTTON_CLASS} svg {
  width: 18px;
  height: 18px;
  pointer-events: none;
}
`;
      head.appendChild(style);
      cardButtonStyleInjected = true;
    } catch (error) {
      console.warn("⚠️ Unable to inject Whop card button styles:", error);
    }
  }

  function resolveLibraryCardInfo(article, fallbackContainer) {
    const videosInArticle = collectWhoppVideos(article);
    if (videosInArticle.length > 0) return videosInArticle[0];

    const dataShare = article?.getAttribute('data-share-url') || article?.dataset?.shareUrl || fallbackContainer?.getAttribute('data-share-url') || fallbackContainer?.dataset?.shareUrl;
    const normalized = normalizeWhoppUrl(dataShare);
    if (normalized && isWhoppMediaUrl(normalized)) {
      return buildWhoppVideoInfo(normalized, null, fallbackContainer || article);
    }

    return null;
  }

  function attachCardDownloadButton(article) {
    if (!__whoppIsActivated) return;
    if (!(article instanceof HTMLElement)) return;
    if (article.querySelector(`.${CARD_BUTTON_CLASS}`)) return;

    const videoEl = article.querySelector("video");
    if (!videoEl) return;

    const anchorCandidate =
      videoEl.closest("[class*='relative']") ||
      videoEl.closest("[class*='ThumbnailWrapper']") ||
      videoEl.parentElement ||
      article;

    if (!(anchorCandidate instanceof HTMLElement)) return;

    ensureOverlayPositioning(anchorCandidate);
    ensureCardButtonStyles();

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = CARD_BUTTON_CLASS;
    btn.title = "Download this Whop video";
    btn.setAttribute("aria-label", "Download this Whop video");
    btn.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v10"/><path d="M7.5 10.5 12 15l4.5-4.5"/><path d="M6 18h12"/></svg>';

    const videoTitle =
      article.querySelector("h3, [data-testid='video-title'], [data-whopp-title]")?.textContent?.trim() || null;

    btn.addEventListener(
      "click",
      async (event) => {
        event.preventDefault();
        event.stopPropagation();

        const videoInfo = resolveLibraryCardInfo(article, anchorCandidate) || extractVideoInfo();
        if (!videoInfo || !(videoInfo.downloadUrl || videoInfo.url)) return;
        const targetUrl = videoInfo.downloadUrl || videoInfo.url;

        btn.disabled = true;

        try {
          try {
            if (globalThis.globalDownloadManager) {
              globalThis.globalDownloadManager.show();
            } else {
              chrome.runtime.sendMessage({ action: "openDownloadManager" });
            }
          } catch (_) {}

          const enrichedInfo = {
            ...videoInfo,
            title: videoInfo?.title || videoTitle || 'Whop Video',
            source: videoInfo?.source || 'library-card',
          };

          await chrome.runtime.sendMessage({ action: 'downloadVideo', url: targetUrl, videoInfo: enrichedInfo, selectedQualityIndex: null });
        } catch (error) {
          console.warn("⚠️ Failed to start Whop download from library card:", error);
        } finally {
          btn.disabled = false;
        }
      },
      { capture: true }
    );

    anchorCandidate.appendChild(btn);
  }

  function scanForLibraryCards(root = document) {
    if (!__whoppIsActivated) return;
    if (__whoppIsStandaloneMedia) return;
    try {
      root
        .querySelectorAll("article[data-videoid], [data-whopp-video-card]")
        .forEach((article) => attachCardDownloadButton(article));
    } catch (error) {
      console.warn("⚠️ Error scanning for Whop library cards:", error);
    }
  }

  function removeCardButtons(root = document) {
    try {
      root.querySelectorAll(`.${CARD_BUTTON_CLASS}`).forEach((el) => { try { el.remove(); } catch (_) {} });
    } catch (_) {}
  }

  function inferThumbnailUrl(videoEl, container) {
    // 1. Check video poster attribute
    if (videoEl && videoEl.poster) {
      const normalizedPoster = normalizeWhoppUrl(videoEl.poster);
      if (normalizedPoster) return normalizedPoster;
    }

    // 2. Search for an <img> with alt="product image" within the container
    const searchRoot = container || videoEl?.parentElement;
    if (searchRoot) {
      const imgEl = searchRoot.querySelector('img[alt="product image"]');
      if (imgEl) {
        const currentSrc = imgEl.getAttribute('src');
        const srcset = imgEl.getAttribute('srcset');

        // Prioritize srcset if available and contains a valid image URL
        if (srcset) {
          const firstSrcsetCandidate = srcset.split(',').map(s => s.trim().split(' ')[0]).filter(Boolean)[0];
          // Relax video extension check for srcset if it's from an image optimization service
          if (firstSrcsetCandidate && (firstSrcsetCandidate.includes('img-v2-prod.whop.com') || !/\.(mp4|m4v|mov|webm|mpg|mpeg)(?:$|[?#])/i.test(firstSrcsetCandidate))) {
            return normalizeWhoppUrl(firstSrcsetCandidate);
          }
        }
        // Fallback to src if it's not a video URL or if it's from an image optimization service
        if (currentSrc && (currentSrc.includes('img-v2-prod.whop.com') || !/\.(mp4|m4v|mov|webm|mpg|mpeg)(?:$|[?#])/i.test(currentSrc))) {
          return normalizeWhoppUrl(currentSrc);
        }
      }
    }

    // 3. Check for background-image style on the container or its immediate children
    if (container) {
      const elementsToCheck = [container, ...Array.from(container.children)];
      for (const el of elementsToCheck) {
        try {
          const style = getComputedStyle(el);
          const bgImage = style.backgroundImage;
          if (bgImage && bgImage !== 'none') {
            const match = bgImage.match(/url\("?([^"]+)"?\)/);
            if (match && match[1]) {
              const normalizedBg = normalizeWhoppUrl(match[1]);
              // Relax video extension check for background images if it's from an image optimization service or data URL
              if (normalizedBg && (normalizedBg.includes('img-v2-prod.whop.com') || normalizedBg.startsWith('data:image/') || !/\.(mp4|m4v|mov|webm|mpg|mpeg)(?:$|[?#])/i.test(normalizedBg))) {
                return normalizedBg;
              }
            }
          }
        } catch (_) {}
      }
    }

    return null;
  }

  function buildWhoppVideoInfo(downloadUrl, videoEl, container) {
    const title = inferWhoppTitle(videoEl);
    const fileExt = (() => {
      try {
        const parsed = new URL(downloadUrl);
        const match = parsed.pathname.match(/\.([a-z0-9]{2,5})(?:$|[?#])/i);
        if (match) return match[0];
      } catch (_) {}
      return '.mp4';
    })();

    const fileName = `${slugifyWhoppTitle(title)}${fileExt}`;
    const duration = (videoEl && Number.isFinite(videoEl.duration))
      ? Math.round(videoEl.duration)
      : null;

    const info = {
      id: generateWhoppId(downloadUrl, videoEl),
      title,
      url: downloadUrl,
      downloadUrl,
      fileName,
      duration,
      isWhoppVideo: true,
      source: 'video-element',
      pageUrl: window.location.href,
      element: videoEl || null,
      containerSelector: container ? describeWhoppContainer(container) : null,
    };

    // Infer and add thumbnail/poster
    const thumbnailUrl = inferThumbnailUrl(videoEl, container);
    if (thumbnailUrl) {
      info.thumbnail = thumbnailUrl;
      info.poster = thumbnailUrl; // Use poster for consistency
    }

    return info;
  }

  // Initial pass for any already-rendered players
  try {
    // Ensure a clean slate until activation is confirmed
    removeOverlayButtons(document);
    removeCardButtons(document);
    readActivationState(true);
    // Light enforcement loop: keep cleanup running until activated, then stop
    if (!__whoppEnforceTimer) {
      __whoppEnforceTimer = setInterval(() => {
        if (__whoppIsActivated) { clearInterval(__whoppEnforceTimer); __whoppEnforceTimer = null; return; }
        try { removeOverlayButtons(document); } catch {}
        try { removeCardButtons(document); } catch {}
      }, 800);
    }
  } catch {}

  // Auto-detect when page loads
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      setTimeout(checkForNewEmbeds, 1000);
      setTimeout(() => scanForOverlayButtons(document), 1100);
      setTimeout(() => scanForLibraryCards(document), 1200);
      setTimeout(() => ensureStandaloneDownloadButton(), 900);
    });
  } else {
    setTimeout(checkForNewEmbeds, 1000);
    setTimeout(() => scanForOverlayButtons(document), 1100);
    setTimeout(() => scanForLibraryCards(document), 1200);
    setTimeout(() => ensureStandaloneDownloadButton(), 900);
  }

  // Also check for dynamically loaded content
  let lastEmbedCheck = Date.now();
  let lastOverlayScan = Date.now();
  let lastLibraryScan = Date.now();
  const observer = new MutationObserver(() => {
    // Throttle checks to avoid performance issues
    const now = Date.now();
    if (now - lastEmbedCheck > 2000) {
      lastEmbedCheck = now;
      setTimeout(checkForNewEmbeds, 500);
    }
    if (now - lastOverlayScan > 800) {
      lastOverlayScan = now;
      requestAnimationFrame(() => scanForOverlayButtons(document));
    }
    if (now - lastLibraryScan > 800) {
      lastLibraryScan = now;
      requestAnimationFrame(() => scanForLibraryCards(document));
    }
    // Keep standalone button alive if needed
    if (__whoppIsStandaloneMedia) {
      requestAnimationFrame(() => ensureStandaloneDownloadButton());
    }
  });

  // Start observing changes to the DOM
  observer.observe(document.body, {
    childList: true,
    subtree: true,
  });

  // Clean up observer when page unloads
  window.addEventListener("beforeunload", () => {
    observer.disconnect();
  });

  // React to activation changes live
  try {
    if (chrome && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && Object.prototype.hasOwnProperty.call(changes, 'isActivated')) {
          __whoppIsActivated = !!changes.isActivated.newValue;
          if (__whoppIsActivated) {
            try { scanForOverlayButtons(document); } catch {}
            try { scanForLibraryCards(document); } catch {}
            try { fixProductImageThumbnails(document); } catch {} // Add this line
          } else {
            try { removeOverlayButtons(document); } catch {}
            try { removeCardButtons(document); } catch {}
          }
        }
      });
    }
  } catch (_) {}
  })();
} // End of guard condition
