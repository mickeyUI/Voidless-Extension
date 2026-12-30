// content.js — runs INSIDE every http(s) webpage (registered in manifest.json).
//
// Its only job is to report two kinds of facts to the background tracker:
//   1. "the user did something just now" (mouse move, scroll, typing, click,
//      touch) so reading sessions stay alive while actually being read;
//   2. "a video started/stopped playing" so watch time counts without input,
//      and paused time does not.
//
// PRIVACY: this script never reads page text, never looks at what was typed,
// and never stores anything. It sends only a message type and a timestamp.
// Everything here is event-driven: listeners fire on real events, and the one
// interval below exists only while a video is playing (a 60s heartbeat, used
// for crash recovery — see tracker.js). No polling of the page happens.

(() => {
  'use strict';

  // While the user is active we ping at most once per 30s. The background only
  // needs "last confirmed activity" for the 3-minute idle rule and for crash
  // recovery, so a ping every 30s of activity is plenty and keeps traffic tiny.
  const ACTIVITY_THROTTLE_MS = 30_000;

  // While a video plays, send a heartbeat every 60s saying "still playing, at
  // this time". If the browser closes mid-movie, the tracker can then end the
  // session at the last heartbeat instead of at the moment the video started.
  const VIDEO_HEARTBEAT_MS = 60_000;

  // --- Sending messages ---------------------------------------------------
  // The background service worker may be asleep; sendMessage wakes it. If the
  // extension was reloaded while this page stayed open, our connection is
  // dead and sendMessage can throw synchronously ("context invalidated") —
  // the page simply gets a fresh copy of this script on next load, so ignore.
  function send(type) {
    try {
      const reply = chrome.runtime.sendMessage({ type, at: Date.now() });
      // sendMessage returns a promise in MV3; swallow rejections quietly.
      if (reply && typeof reply.catch === 'function') reply.catch(() => {});
    } catch {
      // Extension context gone (reloaded/updated) — nothing to do.
    }
  }

  // --- Activity pings -----------------------------------------------------
  let lastActivitySentAt = 0;

  function reportActivity() {
    const now = Date.now();
    // Leading edge: the first input after a quiet spell is reported at once;
    // further input within the throttle window needs no new message because
    // the tracker already knows activity is recent.
    if (now - lastActivitySentAt >= ACTIVITY_THROTTLE_MS) {
      lastActivitySentAt = now;
      send('ACTIVITY');
    }
  }

  // Mouse movement and typing are the spec's "scroll, move the mouse or type"
  // signals; wheel/click/touch are the same kind of input on touchpads and
  // phones. We only note THAT input happened, never what it was.
  // touchmove matters (B3): on touchscreens a long drag can scroll without
  // firing many `scroll` events mid-gesture, and touchstart alone would look
  // idle after 30s of continuous dragging.
  for (const type of ['mousemove', 'wheel', 'keydown', 'click', 'touchstart', 'touchmove']) {
    document.addEventListener(type, reportActivity, { passive: true });
  }
  // Scroll events do not bubble from inner elements, so listen during the
  // capture phase — that way scrolling any part of the page counts.
  document.addEventListener('scroll', reportActivity, { capture: true, passive: true });

  // When the tab stops being visible (tab switch, window minimised) or the
  // page is going away, send one final activity ping right away: it tightens
  // "last confirmed activity" before the tracker ends the session.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      lastActivitySentAt = Date.now();
      send('ACTIVITY');
    } else {
      // Back visible: prune any video entries left stale while hidden (B1).
      pruneStaleVideos();
    }
  });
  window.addEventListener('pagehide', () => send('ACTIVITY'));

  // --- Video watching -----------------------------------------------------
  // Track the set of <video> elements currently playing (by element identity).
  // Media events (play/pause/ended) do not bubble, but a capture-phase
  // listener on `document` still sees them on the way down to the element —
  // including videos added later by scripts (YouTube-style players).
  const playingVideos = new Set();
  let heartbeatTimer = null;

  function startHeartbeat() {
    if (heartbeatTimer !== null) return;
    heartbeatTimer = setInterval(() => {
      // Re-check reality on every tick (B1): SPA sites like YouTube swap the
      // <video> element on navigation without pausing the old one, which
      // would otherwise leave a phantom "playing" entry here forever —
      // heartbeating watch time for a video that is not on screen any more.
      pruneStaleVideos();
      if (playingVideos.size > 0) send('VIDEO_HEARTBEAT');
    }, VIDEO_HEARTBEAT_MS);
  }

  function stopHeartbeat() {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  // Forget videos that have stopped being a current, playing element:
  // removed from the DOM (SPA navigation), paused, or ended (B1). Runs on
  // each heartbeat tick and when the tab becomes visible again.
  function pruneStaleVideos() {
    let changed = false;
    for (const video of [...playingVideos]) {
      if (!document.contains(video) || video.paused || video.ended) {
        playingVideos.delete(video);
        changed = true;
      }
    }
    if (changed) refreshVideoState();
  }

  // Reconcile a play/pause change: announce only the 0 -> 1 and 1 -> 0
  // crossings, which is all the tracker needs (a second video starting while
  // one is already playing changes nothing for the tracker).
  let announcedPlaying = false;
  function refreshVideoState() {
    if (playingVideos.size > 0) {
      startHeartbeat();
      if (!announcedPlaying) {
        announcedPlaying = true;
        send('VIDEO_PLAYING');
      }
    } else {
      stopHeartbeat();
      if (announcedPlaying) {
        announcedPlaying = false;
        send('VIDEO_PAUSED');
      }
    }
  }

  function onMediaEvent(event) {
    pruneStaleVideos(); // drop stale entries before applying this event (B1)
    const video = event.target;
    if (event.type === 'play') {
      if (!playingVideos.has(video)) {
        playingVideos.add(video);
        refreshVideoState();
      }
    } else if (event.type === 'pause' || event.type === 'ended') {
      if (playingVideos.delete(video)) refreshVideoState();
    }
  }

  for (const type of ['play', 'pause', 'ended']) {
    document.addEventListener(type, onMediaEvent, true);
  }

  // Catch videos that are already playing when this script loads (autoplay):
  // a video element with paused === false is currently playing (buffering
  // still counts as playing — the user is watching, not staring at a pause).
  for (const video of document.querySelectorAll('video')) {
    if (!video.paused && !video.ended) playingVideos.add(video);
  }
  if (playingVideos.size > 0) refreshVideoState();
})();
