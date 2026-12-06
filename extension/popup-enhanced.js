(function () {
  const logger = globalThis.sLogger || console;

  const state = {
    assets: {
      page: { url: "", title: "" },
      counts: { videos: 0, images: 0, texts: 0 },
      videos: [],
      images: [],
      texts: [],
    },
    activeTab: "videos",
    renderSignatureByTab: {
      videos: "",
      images: "",
      texts: "",
    },
    expandedTextKeys: {},
    loading: false,
    downloading: false,
    activated: false,
  };

  const els = {
    bootSplash: document.getElementById("bootSplash"),
    activationSection: document.getElementById("activationSection"),
    mainContent: document.getElementById("mainContent"),
    status: document.getElementById("status"),
    refreshBtn: document.getElementById("refreshBtn"),
    downloadAllBtn: document.getElementById("downloadAllBtn"),
    assetList: document.getElementById("assetList"),
    videoCount: document.getElementById("videoCount"),
    imageCount: document.getElementById("imageCount"),
    textCount: document.getElementById("textCount"),
    tabButtons: Array.from(document.querySelectorAll(".tab-btn")),
  };

  function setPopupState(mode) {
    try {
      if (!document.body) return;
      if (mode) {
        document.body.setAttribute("data-popup-state", mode);
      } else {
        document.body.removeAttribute("data-popup-state");
      }
    } catch (_) {}
  }

  function emptyAssets() {
    return {
      page: { url: "", title: "" },
      counts: { videos: 0, images: 0, texts: 0 },
      videos: [],
      images: [],
      texts: [],
    };
  }

  function normalizeAssetUrl(raw) {
    const value = String(raw || "").trim();
    if (!value) return "";
    try {
      return new URL(value).href;
    } catch (_) {
      return value;
    }
  }

  function canonicalMediaAssetKey(rawUrl) {
    const normalized = normalizeAssetUrl(rawUrl);
    if (!normalized) return "";
    try {
      const parsed = new URL(normalized);
      return `${parsed.origin}${parsed.pathname}`.toLowerCase();
    } catch (_) {
      return normalized.toLowerCase();
    }
  }

  function hasTokenLikeParams(rawUrl) {
    const normalized = normalizeAssetUrl(rawUrl);
    if (!normalized) return false;
    try {
      const parsed = new URL(normalized);
      const keys = Array.from(parsed.searchParams.keys()).map((k) => String(k).toLowerCase());
      return keys.some((key) => key === "token" || key === "expires" || key === "signature" || key === "skid");
    } catch (_) {
      return false;
    }
  }

  function scoreAssetTitle(title, pageTitle = "") {
    const value = String(title || "").trim();
    if (!value) return 0;
    const normalized = value.toLowerCase();
    const normalizedPage = String(pageTitle || "").trim().toLowerCase();
    if (normalizedPage && normalized === normalizedPage) return 1;
    if (normalized === "whopp video" || normalized === "whop video") return 1;
    return 3;
  }

  function choosePreferredMediaAsset(existing, incoming, type) {
    const current = { ...(existing || {}) };
    const next = { ...(incoming || {}) };
    const currentUrl = normalizeAssetUrl(current.url || "");
    const nextUrl = normalizeAssetUrl(next.url || "");
    const pageTitle = state.assets?.page?.title || "";

    if (!currentUrl) return next;
    if (!nextUrl) return current;

    const currentHasToken = hasTokenLikeParams(currentUrl);
    const nextHasToken = hasTokenLikeParams(nextUrl);
    if (currentHasToken !== nextHasToken) {
      return nextHasToken ? { ...current, ...next } : current;
    }

    const currentHasQuery = currentUrl.includes("?");
    const nextHasQuery = nextUrl.includes("?");
    if (currentHasQuery !== nextHasQuery) {
      return nextHasQuery ? { ...current, ...next } : current;
    }

    if (type === "video") {
      const currentTitleScore = scoreAssetTitle(current.title, pageTitle);
      const nextTitleScore = scoreAssetTitle(next.title, pageTitle);
      if (nextTitleScore > currentTitleScore) return { ...current, ...next };
      if (currentTitleScore > nextTitleScore) return { ...next, ...current };
    }

    if (nextUrl.length > currentUrl.length) return { ...current, ...next };
    if (currentUrl.length > nextUrl.length) return current;

    return { ...current, ...next };
  }

  function keyForAsset(asset, typeHint) {
    const type = String(typeHint || asset?.type || "").toLowerCase();
    const permalink = String(asset?.permalink || "").trim();

    if (type === "text") {
      const text = String(asset?.text || "").trim();
      if (permalink && text) return `text:${permalink}:${text}`;
      if (text) return `text:${text}`;
      return "";
    }

    const url = String(asset?.url || "").trim();
    if (url) {
      const canonical = canonicalMediaAssetKey(url);
      if (canonical) return `${type || "media"}:${canonical}`;
      return `${type || "media"}:${url}`;
    }
    if (permalink) return `${type || "media"}:${permalink}`;
    return "";
  }

  function mergeUniqueAssets(existing, incoming, type) {
    const merged = [];
    const indexByKey = new Map();

    const addItem = (item) => {
      if (!item || typeof item !== "object") return;
      const key = keyForAsset(item, type);
      if (!key) return;
      const normalized = { ...item };
      if (normalized.url) normalized.url = normalizeAssetUrl(normalized.url);
      if (normalized.downloadUrl) normalized.downloadUrl = normalizeAssetUrl(normalized.downloadUrl);

      if (!indexByKey.has(key)) {
        indexByKey.set(key, merged.length);
        merged.push(normalized);
        return;
      }

      const existingIndex = indexByKey.get(key);
      if (type === "video" || type === "image") {
        merged[existingIndex] = choosePreferredMediaAsset(merged[existingIndex], normalized, type);
      } else {
        merged[existingIndex] = { ...merged[existingIndex], ...normalized };
      }
    };

    (existing || []).forEach(addItem);
    (incoming || []).forEach(addItem);

    return merged;
  }

  function mergeAssets(current, incoming) {
    const next = {
      page: incoming?.page || current?.page || { url: "", title: "" },
      videos: mergeUniqueAssets(current?.videos, incoming?.videos, "video"),
      images: mergeUniqueAssets(current?.images, incoming?.images, "image"),
      texts: mergeUniqueAssets(current?.texts, incoming?.texts, "text"),
    };

    next.counts = {
      videos: next.videos.length,
      images: next.images.length,
      texts: next.texts.length,
    };

    return next;
  }

  function totalCount(assets) {
    return (assets?.counts?.videos || 0) + (assets?.counts?.images || 0) + (assets?.counts?.texts || 0);
  }

  function escapeHtml(value) {
    return String(value || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function clampText(value, max = 180) {
    const text = String(value || "").trim();
    if (text.length <= max) return text;
    return `${text.slice(0, max - 1)}...`;
  }

  function textAssetKey(asset, index) {
    const key = keyForAsset(asset, "text");
    if (key) return key;
    return `text-index-${index}`;
  }

  function setStatus(message, type = "info") {
    if (!els.status) return;
    els.status.textContent = message;
    els.status.className = `status ${type}`;
  }

  function setLoading(isLoading) {
    state.loading = isLoading;
    if (els.refreshBtn) {
      els.refreshBtn.disabled = isLoading || state.downloading;
      els.refreshBtn.textContent = isLoading ? "Scanning..." : "Rescan";
    }
    if (els.downloadAllBtn) {
      els.downloadAllBtn.disabled = isLoading || state.downloading;
    }
  }

  function setMainVisible(visible) {
    if (!els.mainContent) return;
    if (visible) {
      setPopupState("ready");
      els.mainContent.classList.remove("hidden");
      els.mainContent.style.removeProperty("display");
    } else {
      els.mainContent.classList.add("hidden");
      els.mainContent.style.display = "none";
    }
  }

  function setActivationVisible(visible) {
    if (!els.activationSection) return;
    if (visible) {
      setPopupState("auth");
      try { document.body?.setAttribute("data-auth-screen", "visible"); } catch (_) {}
      try { els.activationSection.setAttribute("data-serp-auth-ui", "1"); } catch (_) {}
      els.activationSection.classList.remove("hidden");
      els.activationSection.style.removeProperty("display");
    } else {
      try { document.body?.removeAttribute("data-auth-screen"); } catch (_) {}
      els.activationSection.classList.add("hidden");
      els.activationSection.style.display = "none";
    }
  }

  function updateCounts() {
    els.videoCount.textContent = String(state.assets?.counts?.videos || 0);
    els.imageCount.textContent = String(state.assets?.counts?.images || 0);
    els.textCount.textContent = String(state.assets?.counts?.texts || 0);
  }

  function activeAssets() {
    if (state.activeTab === "videos") return state.assets.videos || [];
    if (state.activeTab === "images") return state.assets.images || [];
    return state.assets.texts || [];
  }

  function tabLabel(tab) {
    if (tab === "videos") return "Videos";
    if (tab === "images") return "Images";
    return "Text posts";
  }

  function renderAssetList(force = false) {
    if (!els.assetList) return;

    const assets = activeAssets();
    const signature = assets
      .map((asset) => `${keyForAsset(asset, state.activeTab)}::${String(asset?.title || "").trim()}::${String(asset?.source || "").trim()}`)
      .join("|");
    if (!force && state.renderSignatureByTab[state.activeTab] === signature) {
      return;
    }
    state.renderSignatureByTab[state.activeTab] = signature;
    els.assetList.innerHTML = "";

    if (!assets.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      empty.innerHTML = `
        <h3>No ${escapeHtml(tabLabel(state.activeTab).toLowerCase())} found</h3>
        <p>Open a Whop post or lesson, scroll visible content, then click <strong>Rescan</strong>.</p>
      `;
      els.assetList.appendChild(empty);
      return;
    }

    assets.forEach((asset, index) => {
      const card = document.createElement("article");
      card.className = "asset-card";
      if (state.activeTab === "texts") {
        card.classList.add("text-card");
      }

      let mediaHtml = "";
      if (state.activeTab === "videos") {
        const thumb = escapeHtml(asset.poster || "");
        const videoSrc = escapeHtml(asset.url || "");
        mediaHtml = thumb
          ? `<img class="asset-thumb" src="${thumb}" alt="Video preview" />`
          : videoSrc
          ? `<video class="asset-thumb video-preview" src="${videoSrc}" preload="metadata" muted playsinline></video>`
          : `<div class="asset-thumb placeholder">VIDEO</div>`;
      } else if (state.activeTab === "images") {
        const src = escapeHtml(asset.url || "");
        mediaHtml = `<img class="asset-thumb" src="${src}" alt="Image preview" />`;
      }

      const title =
        state.activeTab === "texts"
          ? `Post ${index + 1}`
          : asset.title || `${tabLabel(state.activeTab).slice(0, -1)} ${index + 1}`;

      const subline =
        state.activeTab === "videos"
          ? [asset.quality, asset.source].filter(Boolean).join(" | ") || "Whop video"
          : state.activeTab === "images"
          ? [asset.width && asset.height ? `${asset.width}x${asset.height}` : null, asset.source]
              .filter(Boolean)
              .join(" | ") || "Whop image"
          : asset.source || "Post message";

      const bodyText =
        state.activeTab === "texts"
          ? String(asset.text || "").trim()
          : clampText(asset.url || asset.permalink || state.assets?.page?.url || "", 120);

      const textKey = textAssetKey(asset, index);
      const isExpandable = state.activeTab === "texts" && bodyText.length > 220;
      const isExpanded = !!state.expandedTextKeys[textKey];
      const displayText = isExpandable && !isExpanded ? clampText(bodyText, 220) : bodyText;

      card.innerHTML = `
        ${mediaHtml}
        <div class="asset-meta">
          <h3>${escapeHtml(title)}</h3>
          <p class="subline">${escapeHtml(subline)}</p>
          <p class="body">${escapeHtml(displayText)}</p>
          ${isExpandable ? `<button class="expand-btn" type="button" data-text-key="${encodeURIComponent(textKey)}">${isExpanded ? "See less" : "See more"}</button>` : ""}
          <div class="asset-actions">
            <button class="download-btn" type="button">Download</button>
            ${asset.permalink ? `<a class="link-btn" href="${escapeHtml(asset.permalink)}" target="_blank" rel="noreferrer">Open post</a>` : ""}
          </div>
        </div>
      `;

      const btn = card.querySelector(".download-btn");
      if (btn) {
        btn.addEventListener("click", async () => {
          await downloadAsset(asset, btn, state.activeTab);
        });
      }

      const expandBtn = card.querySelector(".expand-btn");
      if (expandBtn) {
        expandBtn.addEventListener("click", () => {
          const encodedKey = String(expandBtn.getAttribute("data-text-key") || "");
          const decodedKey = decodeURIComponent(encodedKey);
          state.expandedTextKeys[decodedKey] = !state.expandedTextKeys[decodedKey];
          renderAssetList(true);
        });
      }

      els.assetList.appendChild(card);
    });
  }

  function renderTabs(forceListRender = false) {
    els.tabButtons.forEach((button) => {
      const tab = button.dataset.tab;
      const isActive = tab === state.activeTab;
      button.classList.toggle("active", isActive);
      button.setAttribute("aria-selected", isActive ? "true" : "false");
    });

    if (els.downloadAllBtn) {
      els.downloadAllBtn.textContent = `Download ${tabLabel(state.activeTab)}`;
    }

    renderAssetList(forceListRender);
  }

  async function getActiveTab() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    return tabs?.[0] || null;
  }

  function isWhopPage(url) {
    if (!url) return false;
    return /https:\/\/([^.]+\.)*whop\.com\//i.test(url);
  }

  async function extractFrameAssets(tab, reset) {
    // A broadcast accepts the first frame response, which may be an empty iframe.
    // Bound every browser call so a detached/nonresponsive frame cannot stall Rescan.
    async function bounded(operation) {
      let timer;
      try {
        return await Promise.race([
          Promise.resolve().then(operation),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("Whop frame extraction timed out.")), 3000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }

    const readFrame = (options) => bounded(() => chrome.tabs.sendMessage(tab.id, {
      action: "extractWhoppAssets",
      resetCache: reset,
    }, options));
    let mainError;
    const mainRead = (async () => {
      try {
        return await readFrame({ frameId: 0 });
      } catch (_) {
        await bounded(() => chrome.scripting.executeScript({
          target: { tabId: tab.id, frameIds: [0] },
          files: ["site-config.js", "logger.js", "content-enhanced.js"],
        }));
        return await readFrame({ frameId: 0 });
      }
    })().catch((error) => {
      mainError = error;
      return null;
    });
    const frameList = bounded(() => chrome.scripting.executeScript({
      target: { tabId: tab.id, allFrames: true },
      func: () => location.hostname === "whop.com" || location.hostname.endsWith(".whop.com"),
    })).catch(() => []);
    const [main, frames] = await Promise.all([mainRead, frameList]);
    const children = (frames || [])
      .filter((frame) => frame.result === true && Number.isInteger(frame.frameId) && frame.frameId > 0)
      .sort((a, b) => a.frameId - b.frameId);
    const responses = await Promise.all(children.map((frame) => readFrame(
      // Pin the discovered document where supported; never retry a vanished
      // document by frame ID (that ID may now belong to a different page).
      frame.documentId ? { documentId: frame.documentId } : { frameId: frame.frameId }
    ).catch(() => null)));
    const successful = [main, ...responses].filter((response) => response?.success && response.assets);
    if (!successful.length) {
      throw mainError || new Error(main?.error || "Could not read assets from this Whop page.");
    }

    let assets = emptyAssets();
    for (const response of successful) {
      assets = mergeAssets(assets, response.assets);
    }
    // Child metadata must not change page identity or trigger a false page reset.
    assets.page = {
      ...(main?.success ? main.assets?.page : {}),
      url: (main?.success && main.assets?.page?.url) || tab.url,
      title: (main?.success && main.assets?.page?.title) || tab.title || "",
    };
    return { success: true, assets };
  }

  async function extractAssets(options = {}) {
    const reset = !!options.reset;
    const tab = await getActiveTab();
    if (!tab?.id || !isWhopPage(tab.url)) {
      setStatus("Open a Whop page first, then rescan.", "warning");
      state.assets = emptyAssets();
      state.assets.page = { url: tab?.url || "", title: tab?.title || "" };
      updateCounts();
      renderAssetList(true);
      return;
    }

    setLoading(true);
    setStatus(reset ? "Refreshing from current page..." : "Scanning this Whop page...", "info");

    try {
      logger.info("extractAssets request", { tabId: tab.id, reset });
      const response = await extractFrameAssets(tab, reset);

      if (!response?.success || !response.assets) {
        throw new Error(response?.error || "Could not read assets from this Whop page.");
      }

      const before = totalCount(state.assets);
      const previousPageUrl = String(state.assets?.page?.url || "");
      const nextPageUrl = String(response?.assets?.page?.url || "");
      const pageChanged = Boolean(previousPageUrl && nextPageUrl && previousPageUrl !== nextPageUrl);

      state.assets = (reset || pageChanged) ? response.assets : mergeAssets(state.assets, response.assets);
      const after = totalCount(state.assets);
      const added = Math.max(0, after - before);

      updateCounts();
      renderTabs(added > 0 || reset || pageChanged);

      if (pageChanged) {
        setStatus(`Page changed. Found ${after} items.`, "success");
      } else if (reset) {
        setStatus(`Refreshed. Found ${after} items.`, "success");
      } else if (added > 0) {
        setStatus(`Added ${added} new items. Total: ${after}.`, "success");
      } else {
        setStatus(`No new items found. Total: ${after}.`, "info");
      }
    } catch (error) {
      logger.error("extractAssets failed", error);
      setStatus(error?.message || String(error), "error");
    } finally {
      setLoading(false);
    }
  }

  function normalizeAssetForDownload(asset, tabHint) {
    const normalized = { ...(asset || {}) };
    const tab = String(tabHint || "").toLowerCase();
    const url = String(normalized.url || "").trim();

    if (tab === "videos") normalized.type = "video";
    else if (tab === "images") normalized.type = "image";
    else if (tab === "texts") normalized.type = "text";
    else if (!normalized.type) normalized.type = "video";

    if (url && normalized.type === "text") {
      normalized.type = "video";
    }

    return normalized;
  }

  // Status line after "Download all": plain wording, accurate failure count. Returns null when the
  // only download failed, so the specific error that downloadAsset already showed stays visible.
  function batchDownloadStatus(started, failed) {
    const total = started + failed;
    if (!failed) return { text: started === 1 ? "Download started." : `Started ${started} downloads.`, type: "success" };
    if (!started) return total === 1 ? null : { text: `None of the ${total} downloads could start.`, type: "error" };
    return { text: `Started ${started} of ${total} downloads. ${failed} could not start.`, type: "warning" };
  }

  async function downloadAsset(asset, buttonRef, tabHint, options = {}) {
  const allowWhileBatch = !!options.allowWhileBatch;
  if (!asset || (state.downloading && !allowWhileBatch)) return false;

    const button = buttonRef || null;
    if (button) {
      button.disabled = true;
      button.textContent = "Starting...";
    }

    try {
      const payload = normalizeAssetForDownload(asset, tabHint);
      if (payload.type !== "text" && !payload.url && !payload.permalink) {
        throw new Error("No direct media URL was found for this item yet. Scroll more content into view and try Rescan.");
      }
      const activeTab = await getActiveTab();
      const tabId = activeTab?.id ?? null;

      logger.info("downloadAsset request", {
        type: payload.type,
        hasUrl: Boolean(payload.url),
        title: String(payload.title || "").slice(0, 80),
        hasPermalink: Boolean(payload.permalink),
        tabId,
      });

      const response = await chrome.runtime.sendMessage({
        action: "downloadVideo",
        asset: payload,
        tabId,
      });

      if (!response?.success) {
        logger.error("downloadAsset response failed", {
          type: payload.type,
          error: response?.error || "Unknown background error",
        });
        throw new Error(response?.error || "Download failed.");
      }

      logger.info("downloadAsset started", {
        downloadId: response.downloadId,
        type: payload.type,
      });
      setStatus("Download started.", "success");
      return true;
    } catch (error) {
      logger.error("downloadAsset failed", error);
      setStatus(error?.message || String(error), "error");
      return false;
    } finally {
      if (button) {
        button.disabled = false;
        button.textContent = "Download";
      }
    }
  }

  async function downloadAllVisible() {
    const assets = activeAssets();
    if (!assets.length) {
      setStatus(`No ${tabLabel(state.activeTab).toLowerCase()} to download.`, "warning");
      return;
    }

    state.downloading = true;
    setLoading(true);
    setStatus(assets.length === 1 ? "Starting download..." : `Starting ${assets.length} downloads...`, "info");

    let started = 0;
    let failed = 0;
    for (let index = 0; index < assets.length; index += 1) {
      const asset = assets[index];
      if (assets.length > 1) setStatus(`Downloading ${index + 1}/${assets.length}...`, "info");
      if (await downloadAsset(asset, null, state.activeTab, { allowWhileBatch: true })) started += 1;
      else failed += 1;
    }

    state.downloading = false;
    setLoading(false);
    const summary = batchDownloadStatus(started, failed);
    if (summary) setStatus(summary.text, summary.type);
  }

  async function waitForAuthApi(maxWaitMs = 3000) {
    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
      const auth = globalThis.Auth;
      if (auth?.checkActivationStatus) {
        return auth;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return null;
  }

  async function getCachedActivationFlag() {
    const key = globalThis.Auth?.storageKeys?.activatedFlag || "isActivated";
    return await new Promise((resolve) => {
      try {
        chrome.storage.local.get([key], (data) => {
          const value = data?.[key];
          resolve(typeof value === "boolean" ? value : null);
        });
      } catch (_) {
        resolve(null);
      }
    });
  }

  async function refreshActivation() {
    try {
      const auth = await waitForAuthApi();
      if (!auth?.checkActivationStatus) {
        throw new Error("Activation services are still loading.");
      }

      const status = await auth.checkActivationStatus();
      const activated = !!status?.isActivated;
      state.activated = activated;

      if (activated) {
        setActivationVisible(false);
        setMainVisible(true);
        setStatus("Whop Downloader ready.", "success");
        await extractAssets();
      } else {
        setMainVisible(false);
        setActivationVisible(true);
        setStatus("Activate to start downloading from Whop.", "info");
      }
    } catch (error) {
      if (String(error?.message || "").includes("still loading")) {
        setStatus("Loading activation status...", "info");
        setTimeout(() => {
          void refreshActivation();
        }, 250);
        return;
      }
      logger.error("refreshActivation failed", error);
      setMainVisible(false);
      setActivationVisible(true);
      setStatus("Activation check failed. Try again.", "error");
    }
  }

  function bindEvents() {
    if (els.refreshBtn) {
      els.refreshBtn.title = "Rescan and add newly visible items. Shift+Click to refresh from scratch.";
      els.refreshBtn.addEventListener("click", (event) => {
        if (!state.loading && state.activated) {
          const hardReset = Boolean(event?.shiftKey);
          if (hardReset) {
            state.renderSignatureByTab.videos = "";
            state.renderSignatureByTab.images = "";
            state.renderSignatureByTab.texts = "";
            state.expandedTextKeys = {};
            state.assets = emptyAssets();
            updateCounts();
            renderTabs(true);
            void extractAssets({ reset: true });
          } else {
            void extractAssets({ reset: false });
          }
        }
      });
    }

    if (els.downloadAllBtn) {
      els.downloadAllBtn.addEventListener("click", () => {
        if (!state.loading && state.activated) {
          void downloadAllVisible();
        }
      });
    }

    els.tabButtons.forEach((button) => {
      button.addEventListener("click", () => {
        const tab = button.dataset.tab;
        if (!tab || tab === state.activeTab) return;
        state.activeTab = tab;
        renderTabs(true);
      });
    });
  }

  async function init() {
    setPopupState("pending");
    bindEvents();
    renderTabs();

    const cachedActivated = await getCachedActivationFlag();
    if (cachedActivated !== true) {
      setMainVisible(false);
      setActivationVisible(true);
    }

    await refreshActivation();

    try {
      els.bootSplash?.classList.add("hidden");
    } catch (_) {}
  }

  void init();
})();
