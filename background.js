// Handles the toolbar action and routes commands to the YouTube Music tab.
// Must stay service-worker-safe for Chrome: no DOM.

const ext = globalThis.browser ?? globalThis.chrome;

const PLAYER_PAGE = "popup/popup.html";
let openingPlayer = null;

async function syncPlayerAction() {
  const { playerWindow } = await ext.storage.local.get("playerWindow");
  await ext.action.setPopup({ popup: playerWindow && ext.windows?.create ? "" : PLAYER_PAGE });
}

function refreshPlayerAction() {
  syncPlayerAction().catch((error) => console.error("Could not set player mode", error));
}

ext.runtime.onStartup.addListener(refreshPlayerAction);
ext.runtime.onInstalled.addListener(refreshPlayerAction);
ext.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.playerWindow) refreshPlayerAction();
});

async function focusPlayerWindow(id) {
  if (!Number.isInteger(id)) return false;
  try {
    const player = await ext.windows.get(id);
    await ext.windows.update(id, {
      ...(player.state === "minimized" ? { state: "normal" } : {}),
      focused: true,
    });
    return true;
  } catch {
    return false;
  }
}

async function openPlayerWindow() {
  // Session storage survives service-worker suspension. Window IDs are
  // session-local and must never be persisted across browser restarts.
  const { playerWindowId } = await ext.storage.session.get("playerWindowId");
  if (await focusPlayerWindow(playerWindowId)) return;

  // A browser-restored player can answer even with fresh session storage.
  const restored = await ext.runtime.sendMessage({ type: "getPlayerWindow" }).catch(() => null);
  if (await focusPlayerWindow(restored?.playerWindowId)) {
    await ext.storage.session.set({ playerWindowId: restored.playerWindowId });
    return;
  }
  const player = await ext.windows.create({
    url: ext.runtime.getURL(`${PLAYER_PAGE}?window=1`),
    type: "popup",
    width: 466,
    height: 540,
  });
  await ext.storage.session.set({ playerWindowId: player.id });
}

// The browser dispatches this only when the toolbar has no native popup.
ext.action.onClicked?.addListener(() => {
  if (openingPlayer || !ext.windows?.create) return;
  openingPlayer = openPlayerWindow()
    .catch((error) => console.error("Could not open player window", error))
    .finally(() => { openingPlayer = null; });
});

const SHORTCUT_COMMANDS = {
  "play-pause": "playPause",
  "next-track": "next",
  "previous-track": "previous",
  "toggle-like": "toggleLike",
  // No default keys (browsers cap suggested keys at four) - users bind them
  // via Manage Extension Shortcuts / chrome://extensions/shortcuts.
  "volume-up": "volumeUp",
  "volume-down": "volumeDown",
  "toggle-dislike": "toggleDislike",
};

async function findMusicTab() {
  const tabs = await ext.tabs.query({ url: "https://music.youtube.com/*" });
  if (tabs.length === 0) return null;
  // Same ranking the popup uses: audible first, discarded last (they have no
  // content script to hear the command), most recently used within a group -
  // otherwise a stray restored tab first in query order swallows shortcuts.
  const rank = (tab) => (tab.audible ? 0 : tab.discarded ? 2 : 1);
  return tabs
    .slice()
    .sort((a, b) => rank(a) - rank(b) || (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0];
}

// ---- toolbar icon state dot (green playing, yellow paused, gray off) ----

const DOT_COLORS = { playing: "#22c55e", paused: "#eab308", none: "#9ca3af" };
let currentIndicator = null;
let requestedIndicator = "none";

// The icon mark (mirrors icons/icon.svg) drawn vectorially per size - scaled
// rasters looked mushy. Card colors are the palette's deep variants.
const ICON_CARDS = {
  red: "#d93a32",
  orange: "#e07b1a",
  yellow: "#c99b06",
  green: "#1e9e44",
  teal: "#0f8a96",
  blue: "#2673d4",
  purple: "#7c5ce0",
  pink: "#d94a8c",
};
const ICON_RING = "rgba(255, 255, 255, 0.9)";
// [x, y1, y2] per audio line
const ICON_LINES = [
  [32, 57.6, 67.2],
  [44.8, 44.8, 80],
  [57.6, 35.2, 92.8],
  [70.4, 51.2, 73.6],
  [83.2, 41.6, 83.2],
  [96, 57.6, 67.2],
];

function drawIconBase(ctx, size, card) {
  const k = size / 128;
  ctx.beginPath();
  ctx.roundRect(2 * k, 2 * k, 124 * k, 124 * k, 30 * k);
  ctx.fillStyle = card;
  ctx.fill();
  ctx.beginPath();
  ctx.roundRect(10 * k, 10 * k, 108 * k, 108 * k, 24 * k);
  ctx.strokeStyle = ICON_RING;
  ctx.lineWidth = Math.max(1, 3.5 * k);
  ctx.stroke();
  ctx.strokeStyle = "#ffffff";
  ctx.lineCap = "round";
  ctx.lineWidth = Math.max(1, 8 * k);
  ctx.beginPath();
  for (const [x, y1, y2] of ICON_LINES) {
    ctx.moveTo(x * k, y1 * k);
    ctx.lineTo(x * k, y2 * k);
  }
  ctx.stroke();
}

// Deep-variant clamp for the "auto" accent - matches ICON_CARDS' character
// (the popup applies the same numbers for its light theme).
function hslToHex(h, s, l) {
  const f = (n) => {
    const k = (n + h * 12) % 12;
    const c = l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
    return Math.round(c * 255)
      .toString(16)
      .padStart(2, "0");
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

async function setIndicator(indicator) {
  requestedIndicator = indicator;
  let stored = null;
  let memo = null;
  try {
    const data = await ext.storage.local.get(["settings", "autoAccentMemo"]);
    stored = data.settings ?? null;
    memo = data.autoAccentMemo ?? null;
  } catch {
    stored = null;
  }
  // Setting off → no dot, but still the crisp vector-drawn icon.
  const target = stored?.statusDot !== false ? indicator : "plain";
  let card = ICON_CARDS.red;
  if (stored?.accentIcon) {
    if (stored.accent === "auto") {
      // The content script memos the current track's [h, s]; grayscale art
      // (pick: null) or no memo yet falls back to red - and so does "none"
      // (no YTM tab): the memo outlives the song, the tint should not.
      const pick = indicator === "none" ? null : memo?.pick;
      if (Array.isArray(pick)) {
        card = hslToHex(pick[0], Math.min(Math.max(pick[1], 0.5), 0.75), 0.42);
      }
    } else {
      card = ICON_CARDS[stored.accent] ?? ICON_CARDS.red;
    }
  }
  const cacheKey = `${target}|${card}`;
  if (cacheKey === currentIndicator) return;
  currentIndicator = cacheKey;
  try {
    const imageData = {};
    // 64 serves HiDPI toolbars asking for 32@2x.
    for (const size of [16, 32, 64]) {
      const canvas = new OffscreenCanvas(size, size);
      const ctx = canvas.getContext("2d");
      drawIconBase(ctx, size, card);
      if (target !== "plain") {
        // Dot overlaps the top-right corner like a notification badge.
        const radius = Math.max(3, Math.round(size * 0.2));
        ctx.beginPath();
        ctx.arc(size - radius - 0.5, radius + 0.5, radius, 0, Math.PI * 2);
        ctx.fillStyle = DOT_COLORS[target] ?? DOT_COLORS.none;
        ctx.fill();
        ctx.lineWidth = Math.max(1, size / 16);
        ctx.strokeStyle = "#1a1a1a";
        ctx.stroke();
      }
      imageData[size] = ctx.getImageData(0, 0, size, size);
    }
    await ext.action.setIcon({ imageData });
  } catch {
    // Canvas unavailable - leave the static manifest icon.
  }
}

ext.runtime.onMessage.addListener((msg) => {
  if (msg?.type === "playbackState") setIndicator(msg.indicator);
});

// React to the status-dot/accent settings flipping while we're running,
// and to the auto-accent memo changing on track changes.
ext.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && (changes.settings || changes.autoAccentMemo)) {
    setIndicator(requestedIndicator);
  }
});

// ---- lyrics (YouTube Music, with LRCLIB for missing timestamps or text) ----
// Fetching lives here so content can prefetch and the popup gets cache hits.

const LYRICS_CACHE_LIMIT = 40;
// Bump when matching logic changes to drop stale cached entries.
const LYRICS_CACHE_VERSION = 6;
// One budget for the whole get → search → title-only search chain.
const LRCLIB_TIMEOUT_MS = 6000;

async function readLyricsCache() {
  const stored = await ext.storage.local.get(["lyricsCache", "lyricsCacheVersion"]);
  return stored.lyricsCacheVersion === LYRICS_CACHE_VERSION ? stored.lyricsCache ?? {} : {};
}

// Keep accents and punctuation from getting in the way of track matching.
function normalizeName(name) {
  return (name ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function nameVariants(name) {
  const text = (name ?? "").normalize("NFKC");
  const groups = /\(([^()]*)\)|\[([^\[\]]*)\]/g;
  const main = normalizeName(text.replace(groups, ""));
  const variants = new Set([main, normalizeName(text)]);
  // A title or artist in another script is often listed in parentheses,
  // e.g. "Through the Night (밤편지)" or "IU (아이유)".
  const usesLatin = /\p{Script=Latin}/u.test(main);
  for (const group of text.matchAll(groups)) {
    const alias = normalizeName(group[1] ?? group[2]);
    if (/\p{L}/u.test(alias) && /\p{Script=Latin}/u.test(alias) !== usesLatin) {
      variants.add(alias);
    }
  }
  return [...variants].filter(Boolean);
}

const hasSyncedLyrics = (entry) => Boolean(entry?.syncedLyrics?.trim());

// Fuzzy search returns wrong songs - demand a title match + artist overlap.
function pickLyricsHit(hits, track) {
  if (!Array.isArray(hits) || !hits.length) return null;
  const titles = nameVariants(track.title);
  const artists = nameVariants(track.artist);
  const distance = (hit) => Math.abs((hit.duration ?? 0) - track.duration);
  const candidates = hits.filter((hit) => {
    if (distance(hit) > 10 || !nameVariants(hit.trackName).some((name) => titles.includes(name))) {
      return false;
    }
    return nameVariants(hit.artistName).some((credit) =>
      artists.some((artist) => ` ${credit} `.includes(` ${artist} `) || ` ${artist} `.includes(` ${credit} `))
    );
  });
  candidates.sort(
    (a, b) => Number(hasSyncedLyrics(b)) - Number(hasSyncedLyrics(a)) || distance(a) - distance(b)
  );
  return candidates[0] ?? null;
}

async function lrclibSearch(query, signal) {
  const res = await fetch(`https://lrclib.net/api/search?${new URLSearchParams(query)}`, {
    signal,
  });
  // A server error is not a miss - throw so the caller skips the cache.
  if (!res.ok) throw new Error(`lrclib search failed: ${res.status}`);
  return res.json();
}

async function lrclibLookup(track) {
  const signal = AbortSignal.timeout(LRCLIB_TIMEOUT_MS);
  // Exact lookup first - duration (±2s server-side) is what makes it precise.
  const params = new URLSearchParams({
    track_name: track.title,
    artist_name: track.artist,
    duration: String(Math.round(track.duration)),
  });
  if (track.album) params.set("album_name", track.album);
  const res = await fetch(`https://lrclib.net/api/get?${params}`, { signal });
  let fallback = res.ok ? await res.json() : null;
  if (hasSyncedLyrics(fallback) || fallback?.instrumental) return fallback;
  try {
    // Search even if the exact lookup only has plain text. The title-only
    // search also covers bilingual and multi-artist bylines.
    for (const query of [
      { track_name: track.title, artist_name: track.artist },
      { track_name: track.title },
    ]) {
      const hit = pickLyricsHit(await lrclibSearch(query, signal), track);
      if (hasSyncedLyrics(hit)) return hit;
      fallback ??= hit;
    }
  } catch (error) {
    if (!fallback) throw error;
  }
  return fallback;
}

// { lyrics: "" } is a definite miss; null means the bridge couldn't tell.
async function ytmLyrics(videoId, tabId) {
  if (!videoId) return null;
  try {
    tabId ??= (await findMusicTab())?.id;
    if (tabId == null) return null;
    const result = await ext.tabs.sendMessage(tabId, { type: "getYtmLyrics", videoId });
    return typeof result?.lyrics === "string" ? result : null;
  } catch {
    return null;
  }
}

// One lookup per track at a time - the popup joins the in-flight prefetch.
const lyricsInflight = new Map();

function getLyrics(track, tabId) {
  if (!track?.title) return Promise.resolve(null);
  const key = track.videoId || `${track.title}|${track.artist}`;
  if (lyricsInflight.has(key)) return lyricsInflight.get(key);
  const pending = doGetLyrics(track, tabId).finally(() => lyricsInflight.delete(key));
  lyricsInflight.set(key, pending);
  return pending;
}

async function doGetLyrics(track, tabId) {
  try {
    if (track.videoId) {
      const cache = await readLyricsCache();
      if (cache[track.videoId]) return cache[track.videoId];
    }
    const ytm = await ytmLyrics(track.videoId, tabId);
    let data = null;
    let lookupFailed = false;
    if (!ytm?.timed?.length) {
      try {
        data = await lrclibLookup(track);
      } catch {
        lookupFailed = true;
      }
    }
    const synced = data?.syncedLyrics?.trim() ?? "";
    const useYtm = Boolean(ytm?.lyrics && !synced);
    const entry = {
      synced,
      timed: ytm?.timed ?? [],
      plain: useYtm ? ytm.lyrics : (data?.plainLyrics ?? ""),
      provider: useYtm ? "ytm" : "lrclib",
      source: useYtm ? ytm.source : "",
      instrumental: !useYtm && Boolean(data?.instrumental),
      error: !useYtm && (lookupFailed || Boolean(track.videoId && !ytm && !data)),
      at: Date.now(),
    };
    // Retry transient misses on the next play so plain text can gain timing.
    if (track.videoId && ytm && !lookupFailed) {
      const cache = await readLyricsCache();
      cache[track.videoId] = entry;
      const keys = Object.keys(cache);
      if (keys.length > LYRICS_CACHE_LIMIT) {
        keys.sort((a, b) => (cache[a].at ?? 0) - (cache[b].at ?? 0));
        for (const key of keys.slice(0, keys.length - LYRICS_CACHE_LIMIT)) delete cache[key];
      }
      await ext.storage.local.set({
        lyricsCache: cache,
        lyricsCacheVersion: LYRICS_CACHE_VERSION,
      });
    }
    return entry;
  } catch {
    return null;
  }
}

ext.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "fetchLyrics") {
    getLyrics(msg.track, msg.tabId ?? sender.tab?.id).then(sendResponse);
    return true; // async response
  }
  return false;
});

// No YTM tab left → disconnected dot (the closing tab may still be queryable).
async function checkTabsGone(excludeTabId) {
  const tabs = await ext.tabs.query({ url: "https://music.youtube.com/*" });
  if (tabs.every((tab) => tab.id === excludeTabId)) setIndicator("none");
}
ext.tabs.onRemoved.addListener((tabId) => checkTabsGone(tabId));
ext.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url && !changeInfo.url.startsWith("https://music.youtube.com/")) {
    checkTabsGone(tabId);
    return;
  }
  // Without the "tabs" permission the browser strips changeInfo.url (and
  // tab.url) for hosts we have no permission on - so a YTM tab navigating to
  // another site looks like a load with no url at all. That absence is the
  // signal: an unknown-URL load can only be a non-YTM page.
  if (changeInfo.status === "loading" && !changeInfo.url && !tab?.url) {
    checkTabsGone(tabId);
  }
});

// Tabs that were open before the extension could reach them have no content
// script, and asking the user to reload would cut playback. A tab that
// already holds a copy refuses the second one (a SyntaxError on its
// redeclared globals, which executeScript still resolves on), so this only
// ever reaches the tabs without one.
async function attachToOpenTabs() {
  const tabs = await ext.tabs.query({ url: "https://music.youtube.com/*" });
  for (const tab of tabs) {
    if (tab.discarded) continue;
    Promise.resolve(
      ext.scripting.executeScript({ target: { tabId: tab.id }, files: ["content/content.js"] })
    ).catch(() => {});
  }
}

// Site access granted at runtime: Firefox's per-site switch, Chrome's "on
// click".
ext.permissions?.onAdded?.addListener(({ origins = [] }) => {
  if (!origins.some((origin) => origin.startsWith("https://music.youtube.com/"))) return;
  attachToOpenTabs();
});

// Chrome never injects into tabs that are already open, so a first click
// with YouTube Music playing met a tab that could not answer.
ext.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === "install" || reason === "update") attachToOpenTabs().catch(() => {});
});

// The browser opens this page after the extension is removed. It carries the
// version only; the browser throws on a URL it will not accept.
try {
  ext.runtime.setUninstallURL(
    `https://ytmc.benesmartin.cz/uninstalled/?v=${encodeURIComponent(ext.runtime.getManifest().version)}`,
  );
} catch {
  // No uninstall page then; nothing else depends on it.
}

// On (re)start, ask the content script for the real state instead of
// assuming disconnected.
(async () => {
  await setIndicator("none");
  const tab = await findMusicTab();
  if (!tab) return;
  try {
    await ext.tabs.sendMessage(tab.id, { type: "queryPlayback" });
  } catch {
    // Content script not ready; it will report when it loads.
  }
})();

ext.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== "sleep-timer") return;
  const tab = await findMusicTab();
  if (!tab) return;
  try {
    await ext.tabs.sendMessage(tab.id, { type: "command", command: "pause" });
  } catch {
    // Content script not reachable; nothing to pause.
  }
});

ext.commands.onCommand.addListener(async (name) => {
  const command = SHORTCUT_COMMANDS[name];
  if (!command) return;
  const tab = await findMusicTab();
  if (!tab) return;
  try {
    await ext.tabs.sendMessage(tab.id, { type: "command", command });
  } catch {
    // Tab exists but the content script isn't ready (e.g. mid-reload); ignore.
  }
});
