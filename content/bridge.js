// Runs in the PAGE context (injected by content.js), where YTM's internal
// player API is reachable. Talks to the content script via window.postMessage.
// Keep this layer as thin as possible - it's the first thing to break when
// YTM changes internals.

(() => {
  const FROM_BRIDGE = "ytmc-bridge";
  const FROM_CONTENT = "ytmc-content";

  // Reloads inject fresh copies while old ones keep listening - only the
  // newest generation may act.
  const generation = (window.__ytmcBridgeGeneration =
    (window.__ytmcBridgeGeneration ?? 0) + 1);
  const isCurrent = () => window.__ytmcBridgeGeneration === generation;

  const player = () => document.getElementById("movie_player");
  const volumeSlider = () => document.querySelector("ytmusic-player-bar #volume-slider");
  // The wiz-experiment miniplayer's slider is a plain range input.
  const rangeVolumeSlider = () =>
    document.querySelector("ytmusic-miniplayer .ytMusicMiniPlayerVolumeWrapper input");

  // YTM's player bar sometimes keeps the PREVIOUS track's byline after a
  // transition (user report 2026-08-17: right art and title, stale artist and
  // album). The queue row is keyed by videoId, so it cannot describe another
  // song - read the byline there and let the content script prefer it.
  const BYLINE_ARTIST_PAGE = /ARTIST|USER_CHANNEL/;
  const pageTypeOf = (run) =>
    run?.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs
      ?.browseEndpointContextMusicConfig?.pageType ?? "";

  function nowPlayingRenderer(videoId) {
    try {
      const q = document.querySelector("ytmusic-player-queue")?.queue?.store?.store?.getState()
        ?.queue;
      for (const entry of [...(q?.items ?? []), ...(q?.automixItems ?? [])]) {
        const primary = queueRendererOf(entry);
        const counterpart =
          entry?.playlistPanelVideoWrapperRenderer?.counterpart?.[0]?.counterpartRenderer
            ?.playlistPanelVideoRenderer ?? null;
        if (primary?.videoId === videoId) return primary;
        if (counterpart?.videoId === videoId) return counterpart;
      }
    } catch (err) {
      return null;
    }
    return null;
  }

  function nowPlayingByline() {
    const videoId = player()?.getVideoData?.()?.video_id ?? null;
    if (!videoId) return null;
    const runs = nowPlayingRenderer(videoId)?.longBylineText?.runs ?? [];
    if (!runs.length) return null;
    const artists = runs
      .filter((run) => BYLINE_ARTIST_PAGE.test(pageTypeOf(run)))
      .map((run) => ({
        name: run.text,
        // Same shape the player bar's own anchors use.
        url: `channel/${run.navigationEndpoint.browseEndpoint.browseId}`,
      }));
    const albumRun = runs.find((run) => /ALBUM/.test(pageTypeOf(run)));
    const year = runs.map((run) => run.text).join("").match(/(\d{4})\s*$/)?.[1] ?? "";
    return {
      videoId,
      artists,
      album: albumRun
        ? { name: albumRun.text, url: `browse/${albumRun.navigationEndpoint.browseEndpoint.browseId}` }
        : null,
      year,
    };
  }

  function postStatus() {
    const p = player();
    if (!isCurrent() || !p?.getVolume) return;
    watchRatings();
    watchPlays();
    watchStatusStore();
    window.postMessage(
      {
        source: FROM_BRIDGE,
        type: "status",
        volume: p.getVolume(),
        muted: p.isMuted(),
        // -1 unstarted, 1 playing, 2 paused, 3 buffering, 5 cued
        playerState: p.getPlayerState?.() ?? null,
        videoId: p.getVideoData?.()?.video_id ?? null,
        // ATV = album track, OMV = official video, UGC = plain upload
        videoType: p.getPlayerResponse?.()?.videoDetails?.musicVideoType ?? null,
        byline: nowPlayingByline(),
        // The signed-in miniplayer shows no thumbs - the store rates for it.
        rating: playingRating(),
        // NONE / ALL / ONE
        repeatMode: appStore()?.getState?.()?.queue?.repeatMode ?? null,
      },
      window.location.origin
    );
  }

  // App state lives in the volume slider; setVolume() alone gets snapped back.
  function setVolume(value) {
    const clamped = Math.min(100, Math.max(0, value));
    const slider = volumeSlider();
    const range = rangeVolumeSlider();
    if (slider) {
      slider.value = clamped;
      slider.dispatchEvent(new CustomEvent("change", { bubbles: true, composed: true }));
    } else if (range) {
      range.value = String(clamped);
      range.dispatchEvent(new Event("input", { bubbles: true }));
      range.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      player()?.setVolume?.(clamped);
    }
    postStatus();
  }

  // ---- library toggle (needs Polymer element data, page-context only) ----

  // Menu automations must not overlap - a second open kills both.
  let menuBusy = Promise.resolve();
  function withHiddenMenu(worker) {
    const run = menuBusy.then(() => runWithHiddenMenu(worker));
    menuBusy = run.catch(() => {});
    return run;
  }

  async function runWithHiddenMenu(worker) {
    const menuButton = document.querySelector(
      "ytmusic-player-bar ytmusic-menu-renderer #button-shape button, ytmusic-miniplayer .ytMusicMiniPlayerMenuButton button"
    );
    if (!menuButton) return null;
    const veil = document.createElement("style");
    veil.textContent =
      "ytmusic-popup-container { opacity: 0 !important; pointer-events: none !important; }";
    document.head.append(veil);
    try {
      menuButton.click();
      for (let attempt = 0; attempt < 20; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const result = worker();
        if (result != null) return result;
      }
      return null;
    } finally {
      // A beat before closing, or the clicked action gets cancelled.
      await new Promise((resolve) => setTimeout(resolve, 200));
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      document.body.click();
      setTimeout(() => veil.remove(), 250);
    }
  }

  // Both library states share one bookmark icon; state comes from Polymer
  // data when readable, else from keyword-matching the localized label.
  // The icon is drawn 250ms+ after the item's data lands, so the data's icon
  // type finds the item first: LIBRARY_ADD/LIBRARY_SAVED, or since 2026-10
  // BOOKMARK_BORDER/BOOKMARK with the state in isToggled.
  const LIBRARY_ICON = 'path[d^="M14.25 1.5"]';
  const LIBRARY_ICON_TYPE = /LIBRARY|BOOKMARK/;
  const ADD_ICON_TYPE = /ADD|BORDER/;
  const REMOVE_WORDS =
    /odstranit|odebrat|remove|entfernen|supprimer|retirer|eliminar|quitar|rimuovi|remover|usuń|verwijder|ta bort|poista|fjern|удалить|убрать|削除|삭제|移除|删除/i;
  const ADD_WORDS =
    /uložit|přidat|save|add|speichern|hinzufügen|enregistrer|ajouter|guardar|añadir|agregar|salva|aggiungi|salvar|adicionar|zapisz|dodaj|opslaan|toevoegen|spara|lägg till|tallenna|lisää|lagre|legg til|сохранить|добавить|保存|追加|저장|추가/i;

  function libraryStateFromText(text) {
    if (REMOVE_WORDS.test(text)) return true;
    if (ADD_WORDS.test(text)) return false;
    return null;
  }

  // Distinguishes "menu not ready" from "no library item" (user uploads).
  function menuRendered() {
    return document.querySelector("ytmusic-menu-popup-renderer [role='menuitem']") !== null;
  }

  const itemData = (item) => item.data ?? item.__data?.data ?? null;

  function findLibrary() {
    const toggles = [...document.querySelectorAll("ytmusic-toggle-menu-service-item-renderer")];
    const item =
      toggles.find((t) => LIBRARY_ICON_TYPE.test(itemData(t)?.defaultIcon?.iconType ?? "")) ??
      toggles.find((t) => t.querySelector(LIBRARY_ICON)) ??
      null;
    if (!item) return null;
    const shownText = item.querySelector("yt-formatted-string.text")?.textContent?.trim() ?? "";

    // Prefer Polymer data when a build exposes it; fall back to keywords.
    let inLibrary = null;
    const data = itemData(item);
    const defaultIcon = data?.defaultIcon?.iconType ?? "";
    if (LIBRARY_ICON_TYPE.test(defaultIcon)) {
      const defaultText = (data?.defaultText?.runs ?? []).map((r) => r.text).join("").trim();
      const toggled = shownText ? shownText !== defaultText : data.isToggled;
      inLibrary = typeof toggled === "boolean" ? toggled === ADD_ICON_TYPE.test(defaultIcon) : null;
    } else {
      inLibrary = libraryStateFromText(shownText);
    }
    return { item, inLibrary };
  }

  const probeLibrary = () =>
    withHiddenMenu(() => {
      if (!menuRendered()) return null;
      const found = findLibrary();
      return { available: Boolean(found), inLibrary: found?.inLibrary ?? null };
    });

  const toggleLibrary = () =>
    withHiddenMenu(() => {
      if (!menuRendered()) return null;
      const found = findLibrary();
      if (!found) return { available: false, inLibrary: null };
      found.item.click();
      return {
        available: true,
        inLibrary: found.inLibrary === null ? null : !found.inLibrary,
      };
    });

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // Autoplay workaround: play → muted play → unmute; report re-blocks honestly.
  async function forcePlay() {
    const p = player();
    const media = document.querySelector("video");
    if (!p?.playVideo || !media) return false;
    p.playVideo();
    await wait(350);
    if (!media.paused) return true;

    media.muted = true;
    p.playVideo();
    await wait(450);
    if (media.paused) {
      media.muted = false;
      return false;
    }
    media.muted = false;
    await wait(350);
    if (media.paused || media.muted) {
      // Unmute got re-blocked - don't leave it playing silently.
      p.pauseVideo?.();
      media.muted = false;
      return false;
    }
    postStatus();
    return true;
  }

  // yt-navigate keeps the whole app in sync - but with a pre-existing queue
  // YTM sometimes HALF-applies it: the player swaps the audio while the
  // queue/watch page never rebuild (the stale-UI desync). So success means
  // the player switched AND the queue changed; anything less falls back to
  // a real watch navigation, which reloads the page but always lands
  // coherent.
  // YTM resumes history plays mid-track (position persists server-side);
  // an explicit play should start at the top. The resume seek can land a
  // couple of seconds AFTER playback starts, and countering it with a
  // plain seek-to-0 replayed whatever the user already heard (an audible
  // "restart"). Watch for the forward JUMP instead and put playback back
  // where it was - 0 before any audio, otherwise a near-seamless continue.
  // A deliberate seek must never be undone by the guard below.
  let lastUserSeekAt = 0;

  async function restartIfResumed() {
    const startedAt = Date.now();
    let heard = 0;
    // The resume seek can land a couple of seconds in, so the 5s watch
    // stays - but it used to correct EVERY forward jump in that window,
    // which threw a user seeking into a freshly started song back to the
    // beginning, repeatedly (reported 2026-08-11). Correct at most once,
    // stand down on a deliberate seek, and never touch a track the user has
    // actually been listening to.
    // A pre-roll ad outlasts the watch, and the resume lands when the song
    // itself starts - so ad time doesn't count. A flag still set after ~3 min
    // is stuck (Brave), and the song under it has been playing: give up.
    // The guard belongs to one song; a pre-roll already carries the song's id.
    const videoId = () => player()?.getVideoData?.()?.video_id;
    const adShowing = () => player()?.classList?.contains("ad-showing");
    const guarded = videoId();
    let adPolls = 0;
    for (let attempt = 0; attempt < 50; attempt++) {
      while (adShowing() && adPolls < 720) {
        adPolls += 1;
        await wait(250);
      }
      if (adShowing() || lastUserSeekAt > startedAt || videoId() !== guarded) return;
      const t = player()?.getCurrentTime?.() ?? 0;
      if (t > heard + 5 && heard < 3) {
        player()?.seekTo?.(heard, true);
        return;
      }
      if (t > heard) heard = t;
      await wait(100);
    }
  }

  // Set once the play path gives up on in-page navigation: the page is about
  // to unload, and anything this bridge copy still had to do is lost.
  let fallbackNavigation = false;

  // YTM starts a play inside the dispatch, which is how watchPlays tells the
  // bridge's own navigations from a play made in the tab.
  let navigating = false;
  function navigate(app, endpoint) {
    navigating = true;
    app.dispatchEvent(
      new CustomEvent("yt-navigate", { bubbles: true, composed: true, detail: { endpoint } })
    );
    navigating = false;
  }

  async function playVideo({ videoId, playlistId, params, videoType } = {}) {
    if (!videoId) return false;
    // Watch the HIGHLIGHTED row, not the queue order - a restored queue
    // hydrating its automix continuations changes the order without any
    // navigation, which read as success while the app stayed stale.
    const highlightIds = () => {
      const state = document.querySelector("ytmusic-player-queue")?.queue?.store?.store
        ?.getState()?.queue;
      const combined = (state?.items ?? []).concat(state?.automixItems ?? []);
      const entry = combined[currentQueueIndex(state, null)];
      const counterpart =
        entry?.playlistPanelVideoWrapperRenderer?.counterpart?.[0]?.counterpartRenderer
          ?.playlistPanelVideoRenderer;
      return [queueRendererOf(entry)?.videoId, counterpart?.videoId].filter(Boolean);
    };
    const app = document.querySelector("ytmusic-app");
    if (app) {
      const before = highlightIds().join();
      // startTimeSeconds asks for a fresh start outright; the watcher below
      // still guards against a late server-side resume seek. The music
      // config block is what native endpoints carry - WITHOUT it the router
      // half-applies the event in some states (audio swaps, queue stays),
      // the root of the whole desync family. ATV fits song rows by default.
      const watchEndpoint = {
        videoId,
        startTimeSeconds: 0,
        watchEndpointMusicSupportedConfigs: {
          watchEndpointMusicConfig: {
            musicVideoType: videoType || "MUSIC_VIDEO_TYPE_ATV",
          },
        },
      };
      if (playlistId) watchEndpoint.playlistId = playlistId;
      if (params) watchEndpoint.params = params;
      // Some queue states HALF-apply the first dispatch (audio switches,
      // queue stays) but complete on a second identical one - retry ONCE,
      // then reload. More rounds just delay the inevitable (measured: a
      // stuck state cost 5s before the fallback even started).
      let restartWatcher = false;
      for (let round = 0; round < 2; round++) {
        navigate(app, { watchEndpoint });
        for (let attempt = 0; attempt < (round === 0 ? 10 : 7); attempt++) {
          await wait(150);
          if (player()?.getVideoData?.()?.video_id !== videoId) continue;
          // The audio has swapped - start guarding against a resume seek
          // NOW, not after coherence (retries can add 1.5s+ of played-
          // from-the-middle audio otherwise).
          if (!restartWatcher) {
            restartWatcher = true;
            restartIfResumed();
          }
          // Success = the highlight moved onto our song (any rendition id
          // of the row) or onto a different row than before the dispatch.
          const now = highlightIds();
          if (now.includes(videoId) || (now.length && now.join() !== before)) return true;
        }
      }
    }
    // Pause first: YTM's leave-confirmation guards PLAYING music, and the
    // audio is being replaced anyway. Let the response reach the popup
    // before the page goes away. The marker tells the next bridge copy to
    // undo a mid-track resume.
    player()?.pauseVideo?.();
    const url = `${location.origin}/watch?v=${encodeURIComponent(videoId)}${
      playlistId ? `&list=${encodeURIComponent(playlistId)}` : ""
    }&ytmc_restart=1`;
    fallbackNavigation = true;
    setTimeout(() => location.assign(url), 50);
    return true;
  }

  // Fallback navigations carry ytmc_restart: strip it, then make sure the
  // track starts from the top once playback begins.
  if (new URLSearchParams(location.search).has("ytmc_restart")) {
    const cleaned = new URL(location.href);
    cleaned.searchParams.delete("ytmc_restart");
    history.replaceState(history.state, "", cleaned.toString());
    (async () => {
      for (let attempt = 0; attempt < 40; attempt++) {
        await wait(250);
        if ((player()?.getCurrentTime?.() ?? 0) > 0) break;
      }
      await restartIfResumed();
    })();
  }

  function queueRendererOf(entry) {
    return (
      entry?.playlistPanelVideoRenderer ??
      entry?.playlistPanelVideoWrapperRenderer?.primaryRenderer?.playlistPanelVideoRenderer ??
      null
    );
  }

  function entryMatchesId(entry, videoId) {
    if (!videoId) return false;
    const counterpart =
      entry?.playlistPanelVideoWrapperRenderer?.counterpart?.[0]?.counterpartRenderer
        ?.playlistPanelVideoRenderer;
    return queueRendererOf(entry)?.videoId === videoId || counterpart?.videoId === videoId;
  }

  // Where the playing row sits in items[] + automixItems[] concatenated.
  // The DOM highlight leads: in the seed+automix queue shape the store's
  // selectedItemIndex and renderer `selected` flags lag one song behind the
  // actual playback (play-next landed right BEFORE the playing track), while
  // the highlighted row - which mirrors the combined store order - stays
  // live. videoId is unambiguous unless the same track is queued twice; the
  // store fields close out as fallbacks.
  function currentQueueIndex(state, currentId) {
    const combined = (state?.items ?? []).concat(state?.automixItems ?? []);
    const rows = [...document.querySelectorAll("ytmusic-player-queue-item")].filter(
      (row) => !row.closest("#counterpart-renderer")
    );
    const domIndex = rows.findIndex((row) => row.hasAttribute("selected"));
    if (domIndex >= 0 && domIndex < combined.length) return domIndex;
    const byId = combined.reduce(
      (found, entry, index) => (entryMatchesId(entry, currentId) ? [...found, index] : found),
      []
    );
    if (byId.length === 1) return byId[0];
    const live = state?.selectedItemIndex;
    if (Number.isInteger(live) && live >= 0 && live < combined.length) return live;
    const selected = combined.findIndex((entry) => {
      const counterpart =
        entry?.playlistPanelVideoWrapperRenderer?.counterpart?.[0]?.counterpartRenderer
          ?.playlistPanelVideoRenderer;
      return queueRendererOf(entry)?.selected === true || counterpart?.selected === true;
    });
    if (selected >= 0) return selected;
    return byId.length ? byId[0] : -1;
  }

  // ---- ratings ----
  // Every thumb YTM renders shows its app store's likeStatus.videos[id],
  // falling back to the rating baked into its own renderer. A native press
  // writes that store, then the server, through the app's own
  // "yt-service-request" action - and going through the same action keeps
  // every thumb on the page coherent. A direct like/* call skips the store,
  // which is what sank the row thumbs pulled before 1.3.0.
  const appStore = () => document.querySelector("ytmusic-player-queue")?.queue?.store?.store ?? null;

  function storedRatings() {
    return appStore()?.getState?.()?.likeStatus?.videos ?? null;
  }

  const likeButtonOf = (renderer) =>
    (renderer?.menu?.menuRenderer?.topLevelButtons ?? []).find((b) => b?.likeButtonRenderer)
      ?.likeButtonRenderer;

  // List rows carry a like button renderer; queue rows only a library
  // toggle, which tells liked from not but never shows a dislike.
  function rendererRating(renderer) {
    const menu = renderer?.menu?.menuRenderer;
    const button = likeButtonOf(renderer);
    if (button?.likeStatus) return button.likeStatus;
    const toggle = (menu?.items ?? []).find(
      (item) => item?.toggleMenuServiceItemRenderer?.defaultServiceEndpoint?.likeEndpoint
    )?.toggleMenuServiceItemRenderer;
    if (toggle) return toggle.isToggled ? "LIKE" : "INDIFFERENT";
    return null;
  }

  // YTM's own thumb on a row rates its like button's target, which is not
  // always the row's id: Liked Music lists a liked music video under its
  // song's id, and that row's button targets the video.
  function ratedIdOf(videoId, renderer) {
    return likeButtonOf(renderer)?.target?.videoId ?? videoId;
  }

  function ratingOf(videoId, renderer) {
    const ratedId = ratedIdOf(videoId, renderer);
    return (ratedId && storedRatings()?.[ratedId]) || rendererRating(renderer);
  }

  // Songs and their music videos are rated separately (counterparts), and
  // Liked Music lists a liked video under its song's id - so an unlike that
  // misses the other version leaves the song liked. Likes and dislikes stay
  // on the pressed version; an unlike also clears the other version's LIKE
  // (never its dislike).
  // exact: rowId is the row's own like target (ratedIdOf), the version it
  // shows as liked - the press is for that one whichever version is playing.
  async function rateVideo(rowId, status, previous, exact) {
    const videoId = exact ? rowId : playingVersionOf(rowId);
    const outcome = await rateInOrder(videoId, status, previous);
    // A newer press took this one's place and answers for the row.
    if (outcome === "superseded") return true;
    const ok = outcome === "ok";
    // The popup lit the row before asking. A failure that never reached the
    // store, or rolled back another id, changes nothing watchRatings would
    // push for this row - so tell the row what the page holds.
    if (!ok) {
      window.postMessage(
        {
          source: FROM_BRIDGE,
          type: "ratings",
          ratings: { [rowId]: storedRatings()?.[videoId] ?? previous ?? "INDIFFERENT" },
        },
        window.location.origin
      );
    }
    if (!ok || status !== "INDIFFERENT") return ok;
    const other = await counterpartOf(videoId);
    if (!other || (storedRatings()?.[other] ?? (await serverRating(other))) !== "LIKE") return true;
    const cleared = await rateInOrder(other, "INDIFFERENT", "LIKE");
    return cleared === "ok" || cleared === "superseded";
  }

  // YTM applies two ratings of one video in the order they land, not the
  // order they were sent: an unlike 120ms behind a like left the server
  // liked. So a video's next rating goes out only once the one before it has
  // settled, and of several waiting only the newest. A timeout settles
  // nothing - that write may still land - so a rating waiting behind one is
  // dropped as failed rather than sent into the same race, and so is every
  // press on that video until the request answers or is given up on.
  const ratingLanes = new Map();
  const RATING_GIVEN_UP_MS = 20000;

  // Resolves like sendRating, or "superseded" for a rating that a newer one
  // replaced before it went out.
  function rateInOrder(videoId, status, previous) {
    return new Promise((resolve) => {
      const waiting = { status, previous, resolve };
      const lane = ratingLanes.get(videoId);
      if (lane?.stalled) {
        resolve("timeout");
        return;
      }
      if (lane) {
        lane.waiting?.resolve("superseded");
        lane.waiting = waiting;
        return;
      }
      ratingLanes.set(videoId, { waiting });
      drainRatings(videoId);
    });
  }

  async function drainRatings(videoId) {
    const lane = ratingLanes.get(videoId);
    while (lane.waiting) {
      const { status, previous, resolve } = lane.waiting;
      lane.waiting = null;
      const flight = {};
      const outcome = await sendRating(videoId, status, previous, flight).catch(() => "refused");
      resolve(outcome);
      if (outcome === "timeout") {
        lane.waiting?.resolve("timeout");
        lane.waiting = null;
        lane.stalled = true;
        await Promise.race([flight.answered, wait(RATING_GIVEN_UP_MS)]);
        break;
      }
    }
    ratingLanes.delete(videoId);
  }

  // A row and the player can hold different versions of one track (Liked
  // Music plays a liked music video from its song row). Rating the playing
  // version is what the player bar shows; the queue entry pairing the two
  // ids proves they are one track.
  function playingVersionOf(videoId) {
    const playing = player()?.getVideoData?.()?.video_id;
    if (!videoId || !playing || playing === videoId) return videoId;
    const queue = appStore()?.getState?.()?.queue;
    const entries = [...(queue?.items ?? []), ...(queue?.automixItems ?? [])];
    const paired = entries.some(
      (entry) => entryMatchesId(entry, playing) && entryMatchesId(entry, videoId)
    );
    return paired ? playing : videoId;
  }

  async function watchNext(videoId) {
    return innertubeRequest("next", { videoId }).catch(() => null);
  }

  async function counterpartOf(videoId) {
    const data = await watchNext(videoId);
    const entries =
      data?.contents?.singleColumnMusicWatchNextResultsRenderer?.tabbedRenderer
        ?.watchNextTabbedResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.musicQueueRenderer
        ?.content?.playlistPanelRenderer?.contents ?? [];
    for (const entry of entries) {
      const wrapper = entry?.playlistPanelVideoWrapperRenderer;
      if (wrapper?.primaryRenderer?.playlistPanelVideoRenderer?.videoId !== videoId) continue;
      return (
        wrapper.counterpart?.[0]?.counterpartRenderer?.playlistPanelVideoRenderer?.videoId ?? null
      );
    }
    return null;
  }

  async function serverRating(videoId) {
    const data = await watchNext(videoId);
    return (
      (data?.playerOverlays?.playerOverlayRenderer?.actions ?? []).find(
        (action) => action?.likeButtonRenderer?.target?.videoId === videoId
      )?.likeButtonRenderer.likeStatus ?? null
    );
  }

  // previous: what the row showed, for the rollback when the server refuses.
  // Resolves "ok", "timeout" or "refused" - the last also when nothing was
  // sent.
  // flight: receives the request's own answer, which outlives the timeout.
  async function sendRating(videoId, status, previous, flight) {
    const app = document.querySelector("ytmusic-app");
    const store = appStore();
    if (!videoId || !app || !store || !storedRatings()) return "refused";
    const before = storedRatings()[videoId] ?? previous ?? "INDIFFERENT";
    const action = {
      actionName: "yt-service-request",
      optionalAction: false,
      args: [app, { likeEndpoint: { status, target: { videoId } } }],
      returnValue: [],
    };
    app.dispatchEvent(
      new CustomEvent("yt-action", { bubbles: true, composed: true, detail: action })
    );
    const request = action.returnValue[0]?.ajaxPromise;
    if (!request) return "refused";
    const setStored = (value) =>
      store.dispatch({ type: "SET_VIDEO_LIKE_STATUS", payload: { id: videoId, status: value } });
    if (storedRatings()[videoId] !== status) setStored(status);
    // The handle is a Closure promise: Promise.resolve adopts it (a bare
    // await on it hung in the probes). A timeout is not a refusal - the
    // write may still land - so only a refusal rolls back.
    const answered = Promise.resolve(request).then(
      (res) => (res?.error || res?.data?.error ? "refused" : "ok"),
      () => "refused"
    );
    if (flight) flight.answered = answered;
    const outcome = await Promise.race([answered, wait(10000).then(() => "timeout")]);
    if (outcome === "refused") setStored(before);
    return outcome;
  }

  // Ratings changed anywhere on the page - a row press, YTM's own thumbs -
  // reach the popup's rows without a refetch. State lives on the function:
  // postStatus calls this before the rest of the script has run.
  function watchRatings() {
    const store = appStore();
    if (!store?.subscribe || watchRatings.store === store) return;
    watchRatings.store = store;
    watchRatings.last = storedRatings();
    store.subscribe(() => {
      if (!isCurrent()) return;
      const now = storedRatings();
      if (!now || now === watchRatings.last) return;
      const changed = {};
      for (const [id, status] of Object.entries(now)) {
        if (watchRatings.last?.[id] !== status) changed[id] = status;
      }
      watchRatings.last = now;
      if (Object.keys(changed).length) {
        window.postMessage(
          { source: FROM_BRIDGE, type: "ratings", ratings: changed },
          window.location.origin
        );
      }
    });
  }

  // Play-next / add-to-queue: get_queue renderers → ADD_ITEMS, mirroring the
  // captured native payload (no shuffleEnabled key). atEnd appends after the
  // last user item - the native "Add to queue" spot; automix suggestions stay
  // behind it. One dispatch however many renderers, so a whole album inserts
  // as one block in queue order.
  function insertQueueItems(items, atEnd, expectedId) {
    const store = document.querySelector("ytmusic-player-queue")?.queue?.store?.store;
    if (!store?.dispatch || !store?.getState) return false;
    if (!items.length) return false;
    const state = store.getState()?.queue;
    const currentId = player()?.getVideoData?.()?.video_id ?? null;
    const currentIndex = currentQueueIndex(state, currentId);
    const target = atEnd
      ? (state?.items?.length ?? 0)
      : currentIndex >= 0
        ? currentIndex + 1
        : (state?.items?.length ?? 0);
    try {
      store.dispatch({
        type: "ADD_ITEMS",
        payload: {
          nextQueueItemId: state?.nextQueueItemId,
          index: target,
          items,
          shouldAssignIds: true,
        },
      });
    } catch (err) {
      return false;
    }
    // Fire-and-forget dispatch; success = the first renderer sits at the
    // target spot (growth alone would mask a misplaced insert).
    const after = store.getState()?.queue;
    const combined = (after?.items ?? []).concat(after?.automixItems ?? []);
    return entryMatchesId(combined[target], queueRendererOf(items[0])?.videoId ?? expectedId);
  }

  function queueContents(data) {
    return (data?.queueDatas ?? []).map((d) => d?.content).filter(Boolean);
  }

  async function queueVideoNext(videoId, atEnd) {
    if (!videoId) return false;
    const data = await innertubeRequest("music/get_queue", { videoIds: [videoId] });
    return insertQueueItems(queueContents(data), atEnd, videoId);
  }

  // get_queue has no documented ceiling on videoIds and an imported queue can
  // be hundreds long, so ask in chunks - but concatenate and insert ONCE.
  // Chunked inserts would reverse the block order in the play-next case
  // (every chunk targets the same index) and are pointless in the append one.
  const QUEUE_FETCH_CHUNK = 30;
  const QUEUE_FETCH_PARALLEL = 4;
  // Extra requests one fetch may spend halving 404'd runs. They go out in the
  // same waves of four, and content.js's rowFetchLeash has to outlast them.
  const QUEUE_FETCH_RETRIES = 60;
  // strict: any failed chunk fails the whole fetch, for callers that answer
  // plain success and so can't report a partial result.
  async function fetchQueueItems(videoIds, { strict = false } = {}) {
    let runs = [];
    for (let at = 0; at < videoIds.length; at += QUEUE_FETCH_CHUNK) {
      runs.push({ at, ids: videoIds.slice(at, at + QUEUE_FETCH_CHUNK) });
    }
    // A chunk that comes back empty or fails is a dead id run, not a reason
    // to drop everything after it. A few in flight at once: a 2,000-track
    // list all at once invites a 429.
    // One id YTM does not know 404s its whole request, though, so a 404'd
    // run goes round again as two halves until the dead ids stand alone.
    // Any other failure would fail the halves too.
    const fetched = [];
    let lost = false;
    let retries = strict ? 0 : QUEUE_FETCH_RETRIES;
    while (runs.length) {
      const halves = [];
      let next = 0;
      const worker = async () => {
        while (next < runs.length) {
          const { at, ids } = runs[next++];
          const failure = {};
          const data = await innertubeRequest("music/get_queue", { videoIds: ids }, failure).catch(
            () => null
          );
          if (data) {
            fetched.push({ at, items: queueContents(data) });
          } else if (failure.status === 404 && ids.length > 1 && retries >= 2) {
            retries -= 2;
            const half = Math.ceil(ids.length / 2);
            halves.push({ at, ids: ids.slice(0, half) }, { at: at + half, ids: ids.slice(half) });
          } else {
            lost = true;
          }
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(QUEUE_FETCH_PARALLEL, runs.length) }, worker)
      );
      runs = halves;
    }
    if (strict && lost) return [];
    return fetched.sort((a, b) => a.at - b.at).flatMap((run) => run.items);
  }

  // Replace the queue with an imported one. There is no verified "clear the
  // store" dispatch, and inventing one would put the app in a state its own
  // navigation never produces - so the first track is a REAL play through the
  // hardened watch path (which rebuilds the queue coherently) and the rest is
  // appended behind it. A play that falls back to location.assign takes this
  // bridge copy with it, so the rest is reported as not added.
  // Returns the imported count, 0 when nothing played, -1 when the first
  // track plays but the rest could not be appended, or -2 when a newer
  // import took over before the rest went in, or the user played something
  // else while this one waited to begin.
  let importGeneration = 0;
  // Plays the user asked for: the popup's, counted as the command arrives,
  // and those made in the tab, which watchPlays sees start.
  let userPlays = 0;
  async function queueReplace(videoIds) {
    if (!videoIds?.length) return 0;
    const generation = ++importGeneration;
    const plays = userPlays;
    const rest = videoIds.slice(1);
    await waitForLastPlayToSettle();
    if (generation !== importGeneration || plays !== userPlays) return -2;
    fallbackNavigation = false;
    const played =
      (await replayForImport(videoIds[0])) || (await playVideo({ videoId: videoIds[0] }));
    if (!played) return 0;
    if (!rest.length) return 1;
    if (fallbackNavigation) return -1;
    const added = await appendImported(videoIds[0], rest, generation);
    if (added === null) return -2;
    return added < 0 ? -1 : 1 + added;
  }

  // YTM adds a queue's autoplay rows whenever their request comes back, even
  // after a newer play has cleared that queue. Rows that land between the
  // newer play's clear and its own first row make YTM file the new track
  // under autoplay too, and an import's rest then goes in above it. Nothing
  // in the store marks them pending. They are asked for as a play's first
  // row lands - when isGenerating falls, whoever started the play - or as a
  // restored session loads, and are a second or two away: a queue still
  // without them that soon after is waiting for them, a later one gets none.
  const AUTOPLAY_ROWS_MS = 5000;
  let queueBuiltAt = Date.now();

  // A repeat change raises no player event, and the player overlay (the
  // playing track's rating) lands with the next response, after the play
  // started - re-post when either moves. So can the playing track's queue
  // row, the only album source on the wiz bar.
  function watchStatusStore() {
    const store = appStore();
    if (!store?.subscribe || watchStatusStore.store === store) return;
    watchStatusStore.store = store;
    let repeat = store.getState()?.queue?.repeatMode;
    let overlay = store.getState()?.playerPage?.playerOverlay;
    let rows = store.getState()?.queue?.items;
    let automix = store.getState()?.queue?.automixItems;
    let byline = JSON.stringify(nowPlayingByline());
    store.subscribe(() => {
      const state = store.getState();
      let bylineMoved = false;
      if (state?.queue?.items !== rows || state?.queue?.automixItems !== automix) {
        rows = state?.queue?.items;
        automix = state?.queue?.automixItems;
        const now = JSON.stringify(nowPlayingByline());
        bylineMoved = now !== byline;
        byline = now;
      }
      if (
        !bylineMoved &&
        state?.queue?.repeatMode === repeat &&
        state?.playerPage?.playerOverlay === overlay
      ) {
        return;
      }
      repeat = state?.queue?.repeatMode;
      overlay = state?.playerPage?.playerOverlay;
      postStatus();
    });
  }

  function watchPlays() {
    const store = appStore();
    if (!store?.subscribe || watchPlays.store === store) return;
    watchPlays.store = store;
    let generating = Boolean(store.getState()?.queue?.isGenerating);
    let items = store.getState()?.queue?.items;
    store.subscribe(() => {
      const queue = store.getState()?.queue;
      const now = Boolean(queue?.isGenerating);
      // A play raises isGenerating, then clears the queue. One that starts
      // while the play before it is still generating shows only as a second
      // clear: another empty items array.
      const cleared = now && queue.items !== items && !queue.items?.length;
      if (((now && !generating) || cleared) && !navigating) userPlays++;
      if (generating && !now) queueBuiltAt = Date.now();
      generating = now;
      items = queue?.items;
    });
  }

  // A press this session lands in likeStatus.videos; before that, the player
  // overlay's like button (what the classic bar's thumbs render) knows.
  function playingRating() {
    const videoId = player()?.getVideoData?.()?.video_id ?? null;
    if (!videoId) return null;
    const stored = storedRatings()?.[videoId];
    if (stored) return stored;
    const overlay = (
      appStore()?.getState?.()?.playerPage?.playerOverlay?.playerOverlayRenderer?.actions ?? []
    ).find((action) => action?.likeButtonRenderer)?.likeButtonRenderer;
    if (overlay?.likeStatus && overlay.target?.videoId === videoId) return overlay.likeStatus;
    return ratingOf(videoId, nowPlayingRenderer(videoId));
  }

  // At most 3s, which content.js's leash for an import allows for.
  async function waitForLastPlayToSettle() {
    watchPlays();
    for (let attempt = 0; attempt < 30; attempt++) {
      const queue = appStore()?.getState?.()?.queue;
      const autoplayRowsDue =
        Date.now() - queueBuiltAt < AUTOPLAY_ROWS_MS &&
        queue?.autoplay &&
        !queue.isInfinite &&
        queue.items?.length &&
        !queue.automixItems?.length;
      if (!queue?.isGenerating && !autoplayRowsDue) return;
      await wait(100);
    }
  }

  // Track one of an import can be the track already playing (a backup of
  // this very queue). playVideo's endpoint carries a start time, and for the
  // playing track YTM takes that as a seek: the old queue stays and the rest
  // lands behind it. Without a start time it is a fresh play that rebuilds
  // the queue. The highlight never leaves the track, so a new entry under it
  // is the only sign the rebuild is in.
  async function replayForImport(videoId) {
    const app = document.querySelector("ytmusic-app");
    const highlighted = () => {
      const state = appStore()?.getState?.()?.queue;
      return (state?.items ?? []).concat(state?.automixItems ?? [])[currentQueueIndex(state, null)];
    };
    const stale = highlighted();
    if (!app || !entryMatchesId(stale, videoId)) return false;
    navigate(app, {
      watchEndpoint: {
        videoId,
        watchEndpointMusicSupportedConfigs: {
          watchEndpointMusicConfig: { musicVideoType: "MUSIC_VIDEO_TYPE_ATV" },
        },
      },
    });
    for (let attempt = 0; attempt < 20; attempt++) {
      await wait(200);
      const entry = highlighted();
      if (entry === stale || !entryMatchesId(entry, videoId)) continue;
      restartIfResumed();
      return true;
    }
    return false;
  }

  // The play resolves as soon as the app is coherent; the store settles a
  // beat later, and appending into a half-built queue lands in the wrong
  // spot. Wait for the played track to show up as current, not a fixed beat.
  async function waitForQueueSettled(videoId) {
    for (let attempt = 0; attempt < 20; attempt++) {
      const state = document.querySelector("ytmusic-player-queue")?.queue?.store?.store?.getState?.()
        ?.queue;
      const combined = (state?.items ?? []).concat(state?.automixItems ?? []);
      if (state && entryMatchesId(combined[currentQueueIndex(state, videoId)], videoId)) return true;
      await wait(200);
    }
    return false;
  }

  // How many of the rest went in: 0 when every id was dead (no renderer came
  // back), -1 when the rows arrived but the store refused the insert.
  // A newer import replaced the queue while this one fetched: its rows
  // would land behind the wrong first track.
  async function appendImported(playedId, rest, generation = importGeneration) {
    if (!rest?.length) return 0;
    const items = await fetchQueueItems(rest);
    if (!items.length) return 0;
    await waitForQueueSettled(playedId);
    await wait(200);
    if (generation !== importGeneration) return null;
    return insertQueueItems(items, true, rest[0]) ? items.length : -1;
  }

  // Whole album/playlist queueing - what YTM's own header ⋯ menu does with
  // its queueAddEndpoint. get_queue takes the OLAK5uy_/PL id directly and
  // returns every renderer in one response, in order. videoIds is the
  // fallback for ids get_queue declines to expand (and the only path for a
  // shelf with no playlist of its own).
  async function queuePlaylistNext(playlistId, atEnd, videoIds) {
    if (!playlistId && !videoIds?.length) return false;
    let items = [];
    if (playlistId) {
      const data = await innertubeRequest("music/get_queue", {
        playlistId: playlistId.replace(/^VL/, ""),
      }).catch(() => null);
      items = queueContents(data);
    }
    if (!items.length && videoIds?.length) items = await fetchQueueItems(videoIds, { strict: true });
    return insertQueueItems(items, atEnd, videoIds?.[0]);
  }

  // MOVE_ITEM only reaches queue.items - automix indices are rejected.
  async function queueMove(fromIndex, toIndex) {
    const store = document.querySelector("ytmusic-player-queue")?.queue?.store?.store;
    if (!store?.dispatch || !store?.getState) return false;
    const q = store.getState()?.queue;
    const itemCount = q?.items?.length ?? 0;
    if (
      !Number.isInteger(fromIndex) ||
      !Number.isInteger(toIndex) ||
      fromIndex === toIndex ||
      fromIndex >= itemCount ||
      toIndex >= itemCount
    ) {
      return false;
    }
    const order = (entries) =>
      (entries ?? []).map((entry) => queueRendererOf(entry)?.videoId ?? "").join();
    const before = order(q.items);
    try {
      store.dispatch({ type: "MOVE_ITEM", payload: { fromIndex, toIndex } });
    } catch (err) {
      return false;
    }
    // The dispatch is fire-and-forget; success = the order actually changed.
    return order(store.getState()?.queue?.items) !== before;
  }

  // The queue store knows thumbs/videoIds before DOM images lazy-load.
  function readQueueData() {
    const queueEl = document.querySelector("ytmusic-player-queue");
    let items = null;
    // automixItems holds radio continuations; getItems() omits them.
    try {
      const state =
        queueEl?.queue?.store?.store?.getState?.() ?? queueEl?.queue?.store?.getState?.();
      const q = state?.queue;
      if (q) items = [...(q.items ?? []), ...(q.automixItems ?? [])];
    } catch {
      // fall through to getItems
    }
    if (!Array.isArray(items) || !items.length) {
      try {
        items = queueEl?.queue?.getItems?.() ?? null;
      } catch {
        items = null;
      }
    }
    if (!Array.isArray(items) || !items.length) {
      // Store unreadable → player playlist; every videoId has a static thumb.
      const ids = player()?.getPlaylist?.() ?? null;
      if (Array.isArray(ids) && ids.length) {
        return ids.map((id) => ({
          videoId: id ?? null,
          title: "",
          thumb: id ? `https://i.ytimg.com/vi/${id}/mqdefault.jpg` : "",
        }));
      }
      return null;
    }
    // Prefer artist-linked runs; endpoint-less bylines alternate names with
    // localized "and" runs - drop separators, comma-join.
    const ARTIST_PAGE = /ARTIST|USER_CHANNEL/;
    const SEPARATOR_RUN = /^[\s ]*(•|,|&|\+|a|and|y|e|i|et|en|ve|und|och|og|ja|и)[\s ]*$/i;
    const linkedArtists = (byline) =>
      (byline?.runs ?? [])
        .filter((run) =>
          ARTIST_PAGE.test(
            run.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs
              ?.browseEndpointContextMusicConfig?.pageType ?? ""
          )
        )
        .map((run) => run.text);
    const bylineArtists = (renderer) => {
      const linked = linkedArtists(renderer?.shortBylineText).length
        ? linkedArtists(renderer?.shortBylineText)
        : linkedArtists(renderer?.longBylineText);
      if (linked.length) return linked.join(", ");
      const short = (renderer?.shortBylineText?.runs ?? []).map((run) => run.text);
      if (short.length > 1) {
        const names = short.filter((text) => !SEPARATOR_RUN.test(text));
        if (names.length) return names.join(", ");
      }
      return short.join("");
    };
    const mapped = items.map((entry) => {
      const renderer = queueRendererOf(entry);
      // Wrapped entries may only carry a thumb on the hidden counterpart.
      const counterpart =
        entry?.playlistPanelVideoWrapperRenderer?.counterpart?.[0]?.counterpartRenderer
          ?.playlistPanelVideoRenderer ?? null;
      const thumbs =
        renderer?.thumbnail?.thumbnails ?? counterpart?.thumbnail?.thumbnails ?? [];
      const videoId = renderer?.videoId ?? counterpart?.videoId ?? null;
      return {
        videoId,
        rating: ratingOf(videoId, renderer),
        title: (renderer?.title?.runs ?? []).map((run) => run.text).join(""),
        artist: bylineArtists(renderer),
        thumb: thumbs.length
          ? thumbs[thumbs.length - 1].url
          : videoId
            ? `https://i.ytimg.com/vi/${videoId}/mqdefault.jpg`
            : "",
      };
    });
    // Patch unrecognized renderers from the player playlist when aligned.
    const ids = player()?.getPlaylist?.() ?? null;
    if (Array.isArray(ids) && ids.length === mapped.length) {
      mapped.forEach((entry, i) => {
        if (!entry.videoId) entry.videoId = ids[i] ?? null;
        if (!entry.thumb && ids[i]) entry.thumb = `https://i.ytimg.com/vi/${ids[i]}/mqdefault.jpg`;
      });
    }
    return mapped;
  }

  // ---- internal API plumbing ----

  // Page context reuses ytcfg + cookies; SAPISIDHASH auths the calls.
  const cfgGet = (key) => window.ytcfg?.get?.(key) ?? window.ytcfg?.data_?.[key];

  async function sapisidHash() {
    const match = document.cookie.match(/(?:^|;\s*)(?:SAPISID|__Secure-3PAPISID)=([^;]+)/);
    if (!match) return null; // signed out - there is no account history
    const ts = Math.floor(Date.now() / 1000);
    const input = new TextEncoder().encode(`${ts} ${match[1]} ${location.origin}`);
    const digest = await crypto.subtle.digest("SHA-1", input);
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    return `SAPISIDHASH ${ts}_${hex}`;
  }

  // Why the most recent innertubeRequest gave up. A null return says only
  // "no data"; setups we can't reproduce (Edge app windows, work profiles)
  // are diagnosed from the reason, so callers can name it in their error.
  let lastRequestFailure = null;

  // failure: an object that receives the HTTP status of a refused request.
  async function innertubeRequest(path, body, failure) {
    const endpoint = path.split("?")[0];
    const context = cfgGet("INNERTUBE_CONTEXT");
    if (!context) {
      lastRequestFailure = `${endpoint}: no INNERTUBE_CONTEXT on the page`;
      return null;
    }
    const headers = { "content-type": "application/json", "x-origin": location.origin };
    const auth = await sapisidHash();
    if (auth) {
      headers.authorization = auth;
      // multi-account sessions break without the right account index
      headers["x-goog-authuser"] = String(cfgGet("SESSION_INDEX") ?? "0");
    }
    const key = cfgGet("INNERTUBE_API_KEY");
    const sep = path.includes("?") ? "&" : "?";
    const url = `/youtubei/v1/${path}${sep}prettyPrint=false${key ? `&key=${encodeURIComponent(key)}` : ""}`;
    const res = await fetch(url, {
      method: "POST",
      credentials: "include",
      headers,
      body: JSON.stringify({ context, ...body }),
    });
    if (!res.ok) {
      lastRequestFailure = `${endpoint}: HTTP ${res.status}`;
      if (failure) failure.status = res.status;
      return null;
    }
    return res.json();
  }

  // ---- shared list-item parsing (history + search rows) ----

  const columnText = (column) =>
    (column?.musicResponsiveListItemFlexColumnRenderer?.text?.runs ?? [])
      .map((run) => run.text)
      .join("");

  // Byline mixes artists/album/views/date: prefer artist-page runs, then any
  // linked run, then text before the first bullet.
  function artistText(column) {
    const runs = column?.musicResponsiveListItemFlexColumnRenderer?.text?.runs ?? [];
    const pageTypeOf = (run) =>
      run.navigationEndpoint?.browseEndpoint?.browseEndpointContextSupportedConfigs
        ?.browseEndpointContextMusicConfig?.pageType ?? "";
    const artists = runs
      .filter((run) => /ARTIST|USER_CHANNEL/.test(pageTypeOf(run)))
      .map((run) => run.text);
    if (artists.length) return artists.join(", ");
    const linked = runs.filter((run) => run.navigationEndpoint).map((run) => run.text);
    if (linked.length) return linked.join(", ");
    return runs.map((run) => run.text).join("").split("•")[0].trim();
  }

  function parseListItem(entry) {
    const renderer = entry?.musicResponsiveListItemRenderer;
    if (!renderer) return null;
    const thumbs = renderer.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails ?? [];
    // playlistId/params from the play overlay make playback build the proper queue.
    const endpoint =
      renderer.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
        ?.playNavigationEndpoint?.watchEndpoint ?? null;
    // YTM's own "Remove from playlist" menu entry carries the exact edit
    // payload - replay it verbatim instead of hand-building one. Rows
    // that can't be removed (other people's playlists, Liked Music)
    // simply don't have the entry.
    const removeEndpoint =
      (renderer.menu?.menuRenderer?.items ?? [])
        .map((item) => item?.menuServiceItemRenderer?.serviceEndpoint?.playlistEditEndpoint)
        .find((ep) =>
          // The action name is often absent in menu payloads - the
          // removedVideoId/setVideoId pair is what identifies removal.
          ep?.actions?.some(
            (a) =>
              a?.action === "ACTION_REMOVE_VIDEO_FROM_PLAYLIST" ||
              (a?.removedVideoId && a?.setVideoId)
          )
        ) ?? null;
    const videoId = renderer.playlistItemData?.videoId ?? endpoint?.videoId ?? null;
    return {
      videoId,
      ratedId: ratedIdOf(videoId, renderer),
      rating: ratingOf(videoId, renderer),
      setVideoId: renderer.playlistItemData?.playlistSetVideoId ?? null,
      removeEndpoint,
      playlistId: endpoint?.playlistId ?? null,
      params: endpoint?.params ?? null,
      videoType:
        endpoint?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig
          ?.musicVideoType ?? null,
      title: columnText(renderer.flexColumns?.[0]),
      artist: artistText(renderer.flexColumns?.[1]),
      duration:
        renderer.fixedColumns?.[0]?.musicResponsiveListItemFixedColumnRenderer?.text?.runs?.[0]
          ?.text ??
        // Search rows keep the duration at the end of the byline instead.
        columnText(renderer.flexColumns?.[1]).match(/((?:\d+:)?\d+:\d{2})\s*$/)?.[1] ??
        "",
      thumb: thumbs.length ? thumbs[thumbs.length - 1].url : "",
    };
  }

  // ---- account history (the real music.youtube.com/history data) ----

  async function fetchHistory() {
    try {
      if (!(await sapisidHash())) return { signedOut: true, sections: [] };
      const data = await innertubeRequest("browse", { browseId: "FEmusic_history" });
      if (!data) return null;
      const shelves =
        data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content
          ?.sectionListRenderer?.contents ?? [];
      const sections = [];
      for (const shelf of shelves) {
        const renderer = shelf?.musicShelfRenderer;
        if (!renderer) continue;
        const items = (renderer.contents ?? []).map(parseListItem).filter((i) => i?.title);
        if (!items.length) continue;
        sections.push({
          // localized period header: "Today", "Yesterday", month names, …
          header: (renderer.title?.runs ?? []).map((run) => run.text).join(""),
          items,
        });
      }
      return { signedOut: false, sections };
    } catch (err) {
      return null;
    }
  }

  // ---- home feed (the shelves of music.youtube.com's own home page) ----

  const runsText = (text) => (text?.runs ?? []).map((run) => run.text).join("");

  function musicWatchTabs(data) {
    const tabs = data?.contents?.singleColumnMusicWatchNextResultsRenderer?.tabbedRenderer
      ?.watchNextTabbedResultsRenderer?.tabs ?? [];
    return tabs.map((entry) => entry.tabRenderer).filter(Boolean);
  }

  // Tile subtitles read "Song • Artist" / "Channel • 69K views", all
  // localized: prefer the linked runs (artist and channel pages), else drop
  // the leading type word.
  function tileSubtitle(text) {
    const runs = text?.runs ?? [];
    const linked = runs.filter((run) => run.navigationEndpoint).map((run) => run.text);
    if (linked.length) return linked.join(", ");
    const parts = runsText(text)
      .split("•")
      .map((part) => part.trim())
      .filter(Boolean);
    return (parts.length > 1 ? parts.slice(1) : parts).join(" • ");
  }

  // Home carousels hold two shapes. Tiles (musicTwoRowItemRenderer) are songs
  // when they carry a watchEndpoint - album/playlist tiles carry a
  // browseEndpoint instead and are skipped, this tab lists songs to start
  // from. Row-shaped shelves (quick picks) parse as history/search rows do.
  function parseHomeTile(entry) {
    const renderer = entry?.musicTwoRowItemRenderer;
    const watch = renderer?.navigationEndpoint?.watchEndpoint;
    if (!watch?.videoId) return null;
    const thumbs =
      renderer.thumbnailRenderer?.musicThumbnailRenderer?.thumbnail?.thumbnails ?? [];
    return {
      videoId: watch.videoId,
      setVideoId: null,
      removeEndpoint: null,
      // Song tiles ship an RDAMVM radio playlist - playing one IS a radio.
      playlistId: watch.playlistId ?? null,
      params: watch.params ?? null,
      videoType:
        watch.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig?.musicVideoType ??
        null,
      title: runsText(renderer.title),
      artist: tileSubtitle(renderer.subtitle),
      duration: "",
      thumb: thumbs.length
        ? thumbs[thumbs.length - 1].url
        : `https://i.ytimg.com/vi/${watch.videoId}/mqdefault.jpg`,
    };
  }

  // Collects song shelves; returns a continuation token if one rides along.
  function collectHomeShelves(sections, shelves) {
    let token = null;
    for (const section of sections ?? []) {
      const riderToken =
        section?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
      if (riderToken) {
        token = riderToken;
        continue;
      }
      const renderer = section?.musicCarouselShelfRenderer;
      if (!renderer) continue;
      const items = (renderer.contents ?? [])
        .map((entry) =>
          entry?.musicResponsiveListItemRenderer ? parseListItem(entry) : parseHomeTile(entry)
        )
        .filter((item) => item?.title && item.videoId);
      if (!items.length) continue;
      shelves.push({
        // localized shelf title: "Quick picks", "Listen again", …
        header: runsText(renderer.header?.musicCarouselShelfBasicHeaderRenderer?.title),
        items,
      });
    }
    return token;
  }

  // One page = 3 shelves, so a page can easily be all albums and playlists
  // (nothing this tab shows). Keep paging until something renders, else the
  // popup would sit on an empty list waiting for a scroll it can't do.
  async function fetchHomePage(continuation) {
    if (continuation) {
      const query = `ctoken=${encodeURIComponent(continuation)}&continuation=${encodeURIComponent(continuation)}&type=next`;
      const next = await innertubeRequest(`browse?${query}`, { continuation });
      if (!next) return null;
      const source = next?.continuationContents?.sectionListContinuation;
      return {
        source,
        sections:
          source?.contents ??
          (next?.onResponseReceivedActions ?? []).flatMap(
            (action) => action?.appendContinuationItemsAction?.continuationItems ?? []
          ),
      };
    }
    const data = await innertubeRequest("browse", { browseId: "FEmusic_home" });
    if (!data) return null;
    const source =
      data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content
        ?.sectionListRenderer;
    return { source, sections: source?.contents ?? [] };
  }

  async function fetchHome(continuation) {
    try {
      // Home is personalized; signed out there is nothing to recommend.
      if (!(await sapisidHash())) return { signedOut: true, shelves: [], continuation: null };
      const shelves = [];
      let token = continuation ?? null;
      for (let page = 0; page < 4; page++) {
        const result = await fetchHomePage(page === 0 ? continuation : token);
        if (!result) return shelves.length ? { signedOut: false, shelves, continuation: null } : null;
        token =
          collectHomeShelves(result.sections, shelves) ??
          result.source?.continuations?.[0]?.nextContinuationData?.continuation ??
          null;
        if (shelves.length || !token) break;
      }
      return { signedOut: false, shelves, continuation: token };
    } catch (err) {
      return null;
    }
  }

  // ---- search (internal search API, same row shape as history) ----

  // Filter params as sent by YTM's own chips. Only the head picks the type;
  // YTM's tail reorders its chips per query, and this fixed one works for all.
  const SEARCH_FILTERS = {
    songs: "EgWKAQIIAWoMEA4QChADEAQQCRAF",
    videos: "EgWKAQIQAWoMEA4QChADEAQQCRAF",
    albums: "EgWKAQIYAWoMEA4QChADEAQQCRAF",
    featuredPlaylists: "EgeKAQQoADgBagwQDhAKEAMQBBAJEAU=",
    communityPlaylists: "EgeKAQQoAEABagwQDhAKEAMQBBAJEAU=",
  };

  async function searchFiltered(query, params) {
    const data = await innertubeRequest("search", { query, params });
    if (!data) return null;
    const shelves =
      data?.contents?.tabbedSearchResultsRenderer?.tabs?.[0]?.tabRenderer?.content
        ?.sectionListRenderer?.contents ?? [];
    const items = [];
    for (const shelf of shelves) {
      for (const entry of shelf?.musicShelfRenderer?.contents ?? []) {
        const item = parseListItem(entry);
        if (item?.title && item.videoId) items.push(item);
      }
    }
    return items;
  }

  async function searchMusic(query) {
    try {
      const [songs, videos] = await Promise.all([
        searchFiltered(query, SEARCH_FILTERS.songs),
        searchFiltered(query, SEARCH_FILTERS.videos),
      ]);
      if (!songs && !videos) return null;
      return { songs: songs ?? [], videos: videos ?? [] };
    } catch (err) {
      return null;
    }
  }

  // Album and playlist rows, in the shape of the Playlists tab's tiles. The
  // row's thumbnail play button carries the audio playlist (OLAK5uy_ for an
  // album), which is what Play needs - an album's browseId does not play.
  function parseCollectionRow(entry, pageType) {
    const r = entry?.musicResponsiveListItemRenderer;
    const browse = r?.navigationEndpoint?.browseEndpoint;
    const type =
      browse?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType;
    if (!browse?.browseId || type !== pageType) return null;
    const column = (i) => runsText(r.flexColumns?.[i]?.musicResponsiveListItemFlexColumnRenderer?.text);
    const play =
      r.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
        ?.playNavigationEndpoint?.watchPlaylistEndpoint?.playlistId;
    const title = column(0);
    if (!title) return null;
    return {
      browseId: browse.browseId,
      playlistId: play ?? (browse.browseId.startsWith("VL") ? browse.browseId.slice(2) : null),
      title,
      subtitle: column(1),
      thumb: rowThumb(r.thumbnail),
    };
  }

  function rowThumb(thumbnail) {
    const thumbs = thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails ?? [];
    return (thumbs.find((t) => t.width >= 120) ?? thumbs[thumbs.length - 1])?.url ?? "";
  }

  // An album tile from an album page's carousel, shaped like parseCollectionRow's.
  function parseAlbumTile(entry) {
    const r = entry?.musicTwoRowItemRenderer;
    const browse = r?.navigationEndpoint?.browseEndpoint;
    const type =
      browse?.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType;
    const title = runsText(r?.title);
    if (!browse?.browseId || type !== "MUSIC_PAGE_TYPE_ALBUM" || !title) return null;
    return {
      browseId: browse.browseId,
      playlistId:
        r.thumbnailOverlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer
          ?.playNavigationEndpoint?.watchPlaylistEndpoint?.playlistId ?? null,
      title,
      subtitle: runsText(r.subtitle),
      thumb: rowThumb(r.thumbnailRenderer),
    };
  }

  async function searchRows(query, params, pageType) {
    const data = await innertubeRequest("search", { query, params });
    if (!data) return null;
    const shelves =
      data?.contents?.tabbedSearchResultsRenderer?.tabs?.[0]?.tabRenderer?.content
        ?.sectionListRenderer?.contents ?? [];
    return shelves
      .flatMap((shelf) => shelf?.musicShelfRenderer?.contents ?? [])
      .map((entry) => parseCollectionRow(entry, pageType))
      .filter(Boolean);
  }

  async function searchCollections(query, kind) {
    try {
      if (kind === "albums") return await searchRows(query, SEARCH_FILTERS.albums, "MUSIC_PAGE_TYPE_ALBUM");
      if (kind !== "playlists") return null;
      const [featured, community] = await Promise.all([
        searchRows(query, SEARCH_FILTERS.featuredPlaylists, "MUSIC_PAGE_TYPE_PLAYLIST"),
        searchRows(query, SEARCH_FILTERS.communityPlaylists, "MUSIC_PAGE_TYPE_PLAYLIST"),
      ]);
      if (!featured && !community) return null;
      const seen = new Set();
      return [...(featured ?? []), ...(community ?? [])].filter(
        (row) => !seen.has(row.browseId) && seen.add(row.browseId)
      );
    } catch (err) {
      return null;
    }
  }

  // ---- playlists (library list, tracks, play, add-current) ----

  // Collects tiles; returns a continuation token if one rides along.
  function collectPlaylistItems(items, playlists) {
    let token = null;
    for (const item of items ?? []) {
      const riderToken =
        item?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
      if (riderToken) {
        token = riderToken;
        continue;
      }
      const renderer = item?.musicTwoRowItemRenderer;
      const browseId = renderer?.navigationEndpoint?.browseEndpoint?.browseId ?? "";
      // Skips the "New playlist" tile and non-playlist entries.
      if (!browseId.startsWith("VL")) continue;
      const thumbs =
        renderer.thumbnailRenderer?.musicThumbnailRenderer?.thumbnail?.thumbnails ?? [];
      playlists.push({
        id: browseId,
        title: (renderer.title?.runs ?? []).map((run) => run.text).join(""),
        subtitle: (renderer.subtitle?.runs ?? []).map((run) => run.text).join(""),
        thumb: thumbs.length ? thumbs[thumbs.length - 1].url : "",
      });
    }
    return token;
  }

  // Loading the WHOLE library up front is what made this the one call that
  // failed outright for people with many playlists: ~25 tiles per request,
  // all of it sequential, against the popup's 10s budget - and a repeating
  // token spun the full page cap every time (blinkertoon, 2026-07-18:
  // "no reply from the YTM tab (timeout)", History fine in the same session).
  // Now it returns what fits in PAGE_BUDGET_MS with a token, and the popup
  // pages the rest in on scroll.
  const PLAYLIST_PAGE_BUDGET_MS = 5000;

  async function getPlaylists(continuation) {
    try {
      if (!(await sapisidHash())) return { signedOut: true };
      const playlists = [];
      const deadline = Date.now() + PLAYLIST_PAGE_BUDGET_MS;
      const seenTokens = new Set(); // a token that repeats would loop forever
      let token = continuation ?? null;
      if (!token) {
        const data = await innertubeRequest("browse", { browseId: "FEmusic_liked_playlists" });
        // Named failures instead of null - the popup logs them for reports
        // from setups we can't reproduce (Edge app windows, work profiles).
        if (!data) return { error: `liked_playlists browse failed - ${lastRequestFailure ?? "no response"}` };
        const sections =
          data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content
            ?.sectionListRenderer?.contents ??
          data?.contents?.twoColumnBrowseResultsRenderer?.secondaryContents?.sectionListRenderer
            ?.contents ??
          [];
        const grid = sections.find((s) => s.gridRenderer)?.gridRenderer;
        token =
          collectPlaylistItems(grid?.items, playlists) ??
          grid?.continuations?.[0]?.nextContinuationData?.continuation ??
          null;
      }
      while (token && !seenTokens.has(token) && Date.now() < deadline) {
        seenTokens.add(token);
        const query = `ctoken=${encodeURIComponent(token)}&continuation=${encodeURIComponent(token)}&type=next`;
        const next = await innertubeRequest(`browse?${query}`, { continuation: token });
        if (!next) {
          // Nothing collected yet means this IS the failure, not the end of
          // the library - saying so beats "No playlists in your library yet".
          if (!playlists.length) {
            return { error: `playlists continuation failed - ${lastRequestFailure ?? "no response"}` };
          }
          break;
        }
        const gridCont = next?.continuationContents?.gridContinuation;
        const contItems =
          gridCont?.items ??
          (next?.onResponseReceivedActions ?? []).flatMap(
            (action) => action?.appendContinuationItemsAction?.continuationItems ?? []
          );
        token =
          collectPlaylistItems(contItems, playlists) ??
          gridCont?.continuations?.[0]?.nextContinuationData?.continuation ??
          null;
      }
      // A token that came back around is exhausted, not more pages.
      return { playlists, continuation: token && !seenTokens.has(token) ? token : null };
    } catch (err) {
      return { error: `playlists parse failed: ${err}` };
    }
  }

  // Collects shelf rows; returns a continuation token if one rides along.
  function collectShelfTracks(items, tracks) {
    let token = null;
    for (const item of items ?? []) {
      const riderToken =
        item?.continuationItemRenderer?.continuationEndpoint?.continuationCommand?.token;
      if (riderToken) {
        token = riderToken;
        continue;
      }
      const parsed = parseListItem(item);
      if (parsed?.title) tracks.push(parsed);
    }
    return token;
  }

  // One ~100-row page per call; the popup pages via the returned token
  // (infinite scroll). Loading everything up front took ~30 sequential
  // requests on a 3000-track library.
  async function getPlaylistTracks(browseId, continuation) {
    try {
      let items;
      let contSource; // wherever a legacy continuation might ride
      if (continuation) {
        const query = `ctoken=${encodeURIComponent(continuation)}&continuation=${encodeURIComponent(continuation)}&type=next`;
        const next = await innertubeRequest(`browse?${query}`, { continuation });
        if (!next) return null;
        contSource = next?.continuationContents?.musicPlaylistShelfContinuation;
        items =
          contSource?.contents ??
          (next?.onResponseReceivedActions ?? []).flatMap(
            (action) => action?.appendContinuationItemsAction?.continuationItems ?? []
          );
      } else {
        const data = await innertubeRequest("browse", { browseId });
        if (!data) return null;
        const sections =
          data?.contents?.singleColumnBrowseResultsRenderer?.tabs?.[0]?.tabRenderer?.content
            ?.sectionListRenderer?.contents ??
          data?.contents?.twoColumnBrowseResultsRenderer?.secondaryContents?.sectionListRenderer
            ?.contents ??
          [];
        const shelf = sections.find((s) => s.musicPlaylistShelfRenderer)
          ?.musicPlaylistShelfRenderer;
        if (!shelf) return null;
        contSource = shelf;
        items = shelf.contents;
      }
      const tracks = [];
      const token =
        collectShelfTracks(items, tracks) ??
        contSource?.continuations?.[0]?.nextContinuationData?.continuation ??
        null;
      return { tracks, continuation: token };
    } catch (err) {
      return null;
    }
  }

  // ---- albums (the release behind the playing song) ----
  // Albums arrive WHOLE: one musicShelfRenderer in secondaryContents, no
  // continuation even at 80+ tracks, so none of the playlist paging applies.
  // Rows carry no thumbnail of their own and some releases leave the artist
  // column blank - the header supplies both.
  async function getAlbum(browseId) {
    try {
      if (!browseId) return null;
      const data = await innertubeRequest("browse", { browseId });
      if (!data) return null;
      const columns = data?.contents?.twoColumnBrowseResultsRenderer;
      const header = (
        columns?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer?.contents ?? []
      ).find((section) => section.musicResponsiveHeaderRenderer)?.musicResponsiveHeaderRenderer;
      const sections = columns?.secondaryContents?.sectionListRenderer?.contents ?? [];
      const shelf = sections.find((section) => section.musicShelfRenderer)?.musicShelfRenderer;
      if (!header && !shelf) return null;
      // "Other versions" (editions that search collapses into one result) and
      // the personal "Releases for you" differ only by their localized title
      // and by item size: MEDIUM for versions, SMALL for releases.
      const versions = sections
        .map((section) => section.musicCarouselShelfRenderer)
        .find((carousel) => carousel?.itemSize === "COLLECTION_STYLE_ITEM_SIZE_MEDIUM");
      const versionAlbums = (versions?.contents ?? []).map(parseAlbumTile).filter(Boolean);
      const thumbs = header?.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails ?? [];
      const thumb = thumbs.length ? thumbs[thumbs.length - 1].url : "";
      const artist = runsText(header?.straplineTextOne);
      // Parsed here rather than through collectShelfTracks: there is no
      // continuation to collect, and the row's track number is worth keeping
      // (album rows have no art, so the number takes the thumbnail's place).
      const tracks = [];
      for (const entry of shelf?.contents ?? []) {
        const track = parseListItem(entry);
        if (!track?.title) continue;
        track.index = runsText(entry.musicResponsiveListItemRenderer?.index);
        // Some releases leave the artist column blank - the header knows.
        if (!track.artist) track.artist = artist;
        tracks.push(track);
      }
      return {
        browseId,
        title: runsText(header?.title),
        // Both localized by YTM ("Album • 2013", "13 songs • 1 hour 14
        // minutes") - shown verbatim, same as the home shelf headers.
        subtitle: runsText(header?.subtitle),
        meta: runsText(header?.secondSubtitle),
        artist,
        thumb,
        // The OLAK5uy_ audio playlist, not the MPRE browseId, is what plays
        // an album; every row carries it and so does the header's button.
        playlistId: tracks.find((track) => track.playlistId)?.playlistId ?? null,
        tracks,
        otherVersions: versionAlbums.length
          ? {
              title: runsText(versions.header?.musicCarouselShelfBasicHeaderRenderer?.title),
              albums: versionAlbums,
            }
          : null,
      };
    } catch (err) {
      return null;
    }
  }

  // ---- lyrics (YTM's own Lyrics tab) ----
  // The watch response gives us the lyrics browse ID. The mobile browse
  // response can include line timing; the desktop shelf usually has text.
  const LYRICS_MOBILE_CLIENT = { clientName: "ANDROID_MUSIC", clientVersion: "7.21.50" };

  function readLyricsBrowse(data) {
    const contents = data?.contents;
    const model = contents?.elementRenderer?.newElement?.type?.componentType?.model;
    if (contents?.messageRenderer || model?.musicMessageModel) return { lyrics: "", source: "" };
    const timed = model?.timedLyricsModel?.lyricsData;
    if (Array.isArray(timed?.timedLyricsData)) {
      const lines = timed.timedLyricsData.map((line) => {
        const rawStart = line?.cueRange?.startTimeMilliseconds;
        const start = rawStart == null || rawStart === "" ? NaN : Number(rawStart);
        return {
          text: typeof line?.lyricLine === "string" ? line.lyricLine.trim() : "",
          t: Number.isFinite(start) && start >= 0 ? start / 1000 : null,
        };
      }).filter((line) => line.text);
      if (lines.length) {
        return {
          lyrics: lines.map((line) => line.text).join("\n"),
          timed: lines.some((line) => line.t !== null) ? lines : [],
          source: typeof timed.sourceMessage === "string" ? timed.sourceMessage : "",
        };
      }
    }
    const shelf = (contents?.sectionListRenderer?.contents ?? []).find(
      (section) => section.musicDescriptionShelfRenderer
    )?.musicDescriptionShelfRenderer;
    return shelf ? {
      lyrics: runsText(shelf.description).replace(/\r\n?/g, "\n").trim(),
      source: runsText(shelf.footer).trim(),
    } : null;
  }

  async function getLyrics(videoId) {
    try {
      if (!videoId) return null;
      const next = await innertubeRequest("next", { videoId });
      const tabs = musicWatchTabs(next);
      if (!tabs.length) return null;
      const tab = tabs.find((renderer) => renderer.endpoint?.browseEndpoint?.browseId?.startsWith("MPLYt"));
      if (!tab || tab.unselectable) return { lyrics: "", source: "" };
      const { browseId } = tab.endpoint.browseEndpoint;
      const web = cfgGet("INNERTUBE_CONTEXT");
      const { hl, gl, visitorData } = web?.client ?? {};
      const mobile = readLyricsBrowse(await innertubeRequest("browse", {
        browseId,
        context: {
          client: { ...LYRICS_MOBILE_CLIENT, hl, gl, visitorData },
          user: web?.user ?? {},
        },
      }).catch(() => null));
      if (mobile?.lyrics) return mobile;

      // The current session or client version can affect the mobile reply.
      return readLyricsBrowse(await innertubeRequest("browse", { browseId }));
    } catch (err) {
      return null;
    }
  }

  // Comments and replies come back from the watch endpoint. The renderer
  // orders them, while the comment text and metadata live in the entities.
  function commentContinuation(items = []) {
    return items.findLast((item) => item?.continuationItemRenderer)?.continuationItemRenderer
      ?.continuationEndpoint?.continuationCommand?.token ?? null;
  }

  function readComments(data) {
    if (!data) return null;
    const actions = [
      ...(data.onResponseReceivedEndpoints ?? []),
      ...(data.onResponseReceivedActions ?? []),
    ];
    const rows = actions.flatMap((action) =>
      (action.reloadContinuationItemsCommand ?? action.appendContinuationItemsAction)?.continuationItems ?? []
    );
    if (!rows.length) return null;
    const entities = new Map();
    for (const mutation of data.frameworkUpdates?.entityBatchUpdate?.mutations ?? []) {
      const entity = mutation.payload?.commentEntityPayload;
      if (entity) entities.set(mutation.entityKey, entity);
    }
    const comments = [];
    for (const row of rows) {
      const thread = row.commentThreadRenderer;
      const renderer = thread?.commentViewModel ?? row.commentViewModel;
      const view = renderer?.commentViewModel ?? renderer;
      const entity = entities.get(view?.commentKey);
      const classic = thread?.comment?.commentRenderer ?? row.commentRenderer;
      const id = entity?.properties?.commentId ?? view?.commentId ?? classic?.commentId;
      const text = entity?.properties?.content?.content ?? runsText(classic?.contentText);
      if (!id || typeof text !== "string" || !text.trim()) continue;
      const replies = thread?.replies?.commentRepliesRenderer;
      comments.push({
        id,
        text,
        author: entity?.author?.displayName || runsText(classic?.authorText) || classic?.authorText?.simpleText || "",
        published: entity?.properties?.publishedTime || runsText(classic?.publishedTimeText),
        likes: entity?.toolbar?.likeCountNotliked || runsText(classic?.voteCount) || classic?.voteCount?.simpleText || "",
        replyLabel: runsText(replies?.viewReplies?.buttonRenderer?.text),
        replyToken: commentContinuation(replies?.subThreads ?? replies?.contents),
      });
    }
    return { comments, continuation: commentContinuation(rows) };
  }

  async function getComments(videoId, continuation) {
    try {
      if (!continuation) {
        if (!videoId) return null;
        const tabs = musicWatchTabs(await innertubeRequest("next", { videoId }));
        if (!tabs.length) return null;
        // The localized tab title can change, but comments are the watch
        // tab whose content reloads through a section-list continuation.
        for (const tab of tabs) {
          const entries = tab.content?.sectionListRenderer?.continuations ?? [];
          continuation = entries.find((entry) => entry.reloadContinuationData)?.reloadContinuationData?.continuation;
          if (continuation) break;
        }
        if (!continuation) return { unavailable: true };
      }
      return readComments(await innertubeRequest("next", { continuation }));
    } catch {
      return null;
    }
  }

  // Whole-playlist play via the app router.
  async function playPlaylist(playlistId, shuffle) {
    const app = document.querySelector("ytmusic-app");
    if (!app || !playlistId) return false;
    const pid = playlistId.replace(/^VL/, "");
    const watchPlaylistEndpoint = { playlistId: pid };
    // The params blob YTM's own shuffle buttons carry on this endpoint.
    if (shuffle) watchPlaylistEndpoint.params = "wAEB8gECKAE%3D";
    navigate(app, { watchPlaylistEndpoint });
    for (let attempt = 0; attempt < 10; attempt++) {
      await wait(200);
      if (player()?.getPlaylistId?.() === pid) return true;
    }
    return false;
  }

  // Returns "added", "duplicate" or "error". DEDUPE_OPTION_CHECK makes the
  // API refuse songs already in the playlist (STATUS_FAILED) instead of
  // silently adding them twice.
  async function addToPlaylist(playlistId, videoId) {
    if (!playlistId || !videoId) return "error";
    try {
      const data = await innertubeRequest("browse/edit_playlist", {
        playlistId: playlistId.replace(/^VL/, ""),
        actions: [
          {
            action: "ACTION_ADD_VIDEO",
            addedVideoId: videoId,
            dedupeOption: "DEDUPE_OPTION_CHECK",
          },
        ],
      });
      if (data?.status === "STATUS_SUCCEEDED") return "added";
      if (data?.status === "STATUS_FAILED") return "duplicate";
      return "error";
    } catch (err) {
      return "error";
    }
  }

  // The endpoint comes verbatim from the row's own menu (parseListItem).
  async function removeFromPlaylist(endpoint) {
    if (!endpoint?.playlistId || !endpoint?.actions?.length) return false;
    try {
      const data = await innertubeRequest("browse/edit_playlist", {
        ...endpoint,
        // Menu payloads may omit the action name; the API wants it.
        actions: endpoint.actions.map((a) => ({
          action: "ACTION_REMOVE_VIDEO_FROM_PLAYLIST",
          ...a,
        })),
      });
      return data?.status === "STATUS_SUCCEEDED";
    } catch (err) {
      return false;
    }
  }

  const announceReady = () =>
    window.postMessage({ source: FROM_BRIDGE, type: "ready" }, window.location.origin);

  window.addEventListener("message", async (e) => {
    if (!isCurrent()) return;
    if (e.source !== window || e.data?.source !== FROM_CONTENT) return;
    const { command, payload, requestId } = e.data;
    // A content script that started AFTER this bridge missed the announce.
    if (command === "ping") {
      announceReady();
      return;
    }
    if (command === "forcePlay") {
      const result = await forcePlay();
      window.postMessage(
        { source: FROM_BRIDGE, type: "response", requestId, result },
        window.location.origin
      );
      return;
    }
    if (command === "playVideoById") {
      userPlays++;
      const result = await playVideo(payload);
      window.postMessage(
        { source: FROM_BRIDGE, type: "response", requestId, result },
        window.location.origin
      );
      return;
    }
    if (command === "queueMove") {
      const result = await queueMove(payload.fromIndex, payload.toIndex);
      window.postMessage(
        { source: FROM_BRIDGE, type: "response", requestId, result },
        window.location.origin
      );
      return;
    }
    if (command === "queueVideoNext" || command === "queueVideoLast") {
      const result = await queueVideoNext(payload.videoId, command === "queueVideoLast");
      window.postMessage(
        { source: FROM_BRIDGE, type: "response", requestId, result },
        window.location.origin
      );
      return;
    }
    if (command === "rateVideo") {
      const result = await rateVideo(
        payload.videoId,
        payload.rating,
        payload.previous,
        payload.exact
      );
      window.postMessage(
        { source: FROM_BRIDGE, type: "response", requestId, result },
        window.location.origin
      );
      return;
    }
    if (command === "queueImport") {
      const result = await queueReplace(payload.videoIds);
      window.postMessage(
        { source: FROM_BRIDGE, type: "response", requestId, result },
        window.location.origin
      );
      return;
    }
    if (command === "queuePlaylistNext" || command === "queuePlaylistLast") {
      const result = await queuePlaylistNext(
        payload.playlistId,
        command === "queuePlaylistLast",
        payload.videoIds
      );
      window.postMessage(
        { source: FROM_BRIDGE, type: "response", requestId, result },
        window.location.origin
      );
      return;
    }
    if (command === "search") {
      const result = payload.kind
        ? await searchCollections(payload.query, payload.kind)
        : await searchMusic(payload.query);
      window.postMessage(
        { source: FROM_BRIDGE, type: "response", requestId, result },
        window.location.origin
      );
      return;
    }
    if (
      command === "getPlaylists" ||
      command === "getPlaylistTracks" ||
      command === "getAlbum" ||
      command === "getLyrics" ||
      command === "getComments" ||
      command === "playPlaylist" ||
      command === "addToPlaylist" ||
      command === "removeFromPlaylist"
    ) {
      const handlers = {
        getPlaylists: () => getPlaylists(payload.continuation),
        getPlaylistTracks: () => getPlaylistTracks(payload.browseId, payload.continuation),
        getAlbum: () => getAlbum(payload.browseId),
        getLyrics: () => getLyrics(payload.videoId),
        getComments: () => getComments(payload.videoId, payload.continuation),
        playPlaylist: () => {
          userPlays++;
          return playPlaylist(payload.playlistId, payload.shuffle);
        },
        addToPlaylist: () => addToPlaylist(payload.playlistId, payload.videoId),
        removeFromPlaylist: () => removeFromPlaylist(payload.endpoint),
      };
      const result = await handlers[command]();
      window.postMessage(
        { source: FROM_BRIDGE, type: "response", requestId, result },
        window.location.origin
      );
      return;
    }
    if (command === "getHome") {
      const result = await fetchHome(payload.continuation);
      window.postMessage(
        { source: FROM_BRIDGE, type: "response", requestId, result },
        window.location.origin
      );
      return;
    }
    if (command === "getHistory") {
      const result = await fetchHistory();
      window.postMessage(
        { source: FROM_BRIDGE, type: "response", requestId, result },
        window.location.origin
      );
      return;
    }
    if (command === "navigateBrowse") {
      const app = document.querySelector("ytmusic-app");
      const browseId = payload.browseId;
      const ok = Boolean(app && browseId);
      if (ok) {
        app.dispatchEvent(
          new CustomEvent("yt-navigate", {
            bubbles: true,
            composed: true,
            detail: { endpoint: { browseEndpoint: { browseId } } },
          })
        );
      }
      window.postMessage(
        { source: FROM_BRIDGE, type: "response", requestId, result: ok },
        window.location.origin
      );
      return;
    }
    if (command === "getQueueData") {
      window.postMessage(
        { source: FROM_BRIDGE, type: "response", requestId, result: readQueueData() },
        window.location.origin
      );
      return;
    }
    if (command === "setVolume") {
      setVolume(payload.volume);
    } else if (command === "toggleMute") {
      const p = player();
      if (!p) return;
      p.isMuted() ? p.unMute() : p.mute();
      postStatus();
    } else if (command === "seekTo") {
      lastUserSeekAt = Date.now(); // the resume guard must yield to this
      player()?.seekTo?.(payload.position, true);
    } else if (command === "probeLibrary" || command === "toggleLibrary") {
      const result = command === "probeLibrary" ? await probeLibrary() : await toggleLibrary();
      window.postMessage(
        { source: FROM_BRIDGE, type: "response", requestId, result: result ?? null },
        window.location.origin
      );
    }
  });

  // The listener is live now - release whatever the content script queued
  // while this script was still loading.
  announceReady();

  // The player element may not exist yet at document_idle.
  const poll = setInterval(() => {
    if (!isCurrent()) {
      clearInterval(poll);
      return;
    }
    const p = player();
    if (!p?.addEventListener) return;
    clearInterval(poll);
    p.addEventListener("onVolumeChange", postStatus);
    p.addEventListener("onStateChange", postStatus);
    postStatus();
  }, 500);
})();
