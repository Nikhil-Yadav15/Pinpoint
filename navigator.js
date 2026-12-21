/**
 * Pinpoint — Virtualization-Aware Bookmark Navigator
 *
 * In very long conversations ChatGPT unmounts turns that are far from the viewport, so the
 * target message simply is not in the DOM. This module:
 *   1. tries to resolve the passage in what is currently mounted,
 *   2. otherwise sweep-scrolls the conversation (starting near where the bookmark was made)
 *      so the virtualizer mounts messages, re-trying after every step,
 *   3. only reports "edited/regenerated" when the *right* message was mounted and really
 *      lacks the passage -- never just because it was not rendered.
 *
 * Also owns scroller probing and opt-in structural diagnostics (never contains chat text).
 */
(function () {
  'use strict';

  function isRootScroller(el) {
    return el === document.documentElement || el === document.body || el === document.scrollingElement;
  }

  /**
   * Converts a viewport Y coordinate to a Y coordinate inside the scroller's scrollable content.
   * (For the page root, getBoundingClientRect().top already reflects the scroll offset, so the
   * viewport Y plus scrollTop is the content Y; for an inner scroller subtract its own top.)
   */
  function viewportToContentY(scroller, viewportY) {
    if (isRootScroller(scroller)) return viewportY + scroller.scrollTop;
    return viewportY - scroller.getBoundingClientRect().top + scroller.scrollTop;
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));

  function isResolved(found) {
    return Boolean(
      found &&
        found.resolution &&
        found.resolution.status === 'resolved' &&
        found.resolution.range
    );
  }

  function compactHead(bookmark) {
    return (bookmark.normalizedText || bookmark.selectedText || '').replace(/\s+/g, '').slice(0, 24);
  }

  function messageKey(el) {
    const idEl =
      el.closest('[data-chatgpt-search-message-ids]') ||
      el.querySelector('[data-chatgpt-search-message-ids]');
    if (idEl) return idEl.getAttribute('data-chatgpt-search-message-ids');
    const turn = el.closest('[data-turn-key]') || el.querySelector('[data-turn-key]');
    if (turn) return turn.getAttribute('data-turn-key');
    return 'txt:' + (el.textContent || '').trim().slice(0, 80);
  }

  function setsIntersect(a, b) {
    for (const k of a) if (b.has(k)) return true;
    return false;
  }

  function describeEl(el) {
    if (!el) return null;
    let overflowY = '';
    try {
      overflowY = window.getComputedStyle(el).overflowY;
    } catch {
      // ignore
    }
    return {
      tag: el.tagName ? el.tagName.toLowerCase() : '?',
      id: el.id || '',
      className: String(
        el.className && el.className.baseVal !== undefined ? el.className.baseVal : el.className || ''
      ).slice(0, 80),
      dataAttributes: Array.from(el.attributes || [])
        .filter((a) => a.name.startsWith('data-'))
        .map((a) => a.name)
        .slice(0, 8),
      overflowY,
      scrollTop: Math.round(el.scrollTop),
      scrollHeight: Math.round(el.scrollHeight),
      clientHeight: Math.round(el.clientHeight)
    };
  }

  /**
   * deps: {
   *   selectors: {
   *     getAllAssistantMessages, getRenderedAssistantMessages, getRenderedTurnElements,
   *     getMountedMessageIds, locateBookmarkCandidates, findScrollContainer
   *   },
   *   engine: { resolveBookmarkRange },
   *   storage: { setPendingJump },
   *   isEnabled(): boolean,
   *   belongsToCurrentChat(bm): boolean,
   *   showToast(msg, variant, durationMs),
   *   hideToast(),
   *   renderTemporaryHighlight(range, reresolve)
   * }
   */
  function createNavigator(deps) {
    const {
      getAllAssistantMessages,
      getRenderedAssistantMessages,
      getRenderedTurnElements,
      getMountedMessageIds,
      locateBookmarkCandidates,
      findScrollContainer
    } = deps.selectors;
    const { resolveBookmarkRange } = deps.engine;
    const { setPendingJump } = deps.storage;
    const {
      isEnabled,
      belongsToCurrentChat,
      showToast,
      hideToast,
      renderTemporaryHighlight
    } = deps;

    let navToken = 0; // bumped to cancel an in-flight search
    let isSearching = false;
    let verifiedScroller = null; // last scroller that was PROVEN to move the messages
    let lastResolveInfo = null;
    let lastJumpStartedAt = 0; // lets background work (the page check) stay out of the way of a jump
    const debugState = { jump: null, history: [] };

    function dbgStart(bookmark) {
      lastJumpStartedAt = Date.now();
      if (debugState.jump) {
        debugState.history.push(debugState.jump);
        if (debugState.history.length > 4) debugState.history.shift();
      }
      debugState.jump = {
        startedAt: new Date().toISOString(),
        bookmark: {
          messageIdLength: bookmark.messageId ? bookmark.messageId.length : 0,
          messageIdHead: bookmark.messageId ? String(bookmark.messageId).slice(0, 12) : null,
          hasTurnKey: Boolean(bookmark.turnKey),
          turnKeyHead: bookmark.turnKey ? String(bookmark.turnKey).slice(0, 12) : null,
          hasUnitKey: Boolean(bookmark.searchUnitKey),
          turnIndex: typeof bookmark.turnIndex === 'number' ? bookmark.turnIndex : null,
          hintPx: typeof bookmark.scrollOffsetPx === 'number' ? Math.round(bookmark.scrollOffsetPx) : null,
          passageLength: (bookmark.selectedText || '').length,
          normLength: (bookmark.normalizedText || '').length,
          startOffset: typeof bookmark.startOffset === 'number' ? bookmark.startOffset : null,
          hasPrefix: Boolean(bookmark.prefixContext),
          hasSuffix: Boolean(bookmark.suffixContext),
          linkedChats: bookmark.conversationIds ? bookmark.conversationIds.length : 0
        },
        events: []
      };
    }

    function dbg(type, data) {
      const jump = debugState.jump;
      if (!jump || jump.events.length >= 400) return;
      jump.events.push({ t: Math.round(performance.now()), type, ...(data || {}) });
    }

    // -------------------------------------------------------------------------
    // Which element REALLY scrolls the conversation?
    // A selector can match an element that is not the one that scrolls (or stops being it when
    // the layout changes). So we test: nudge each candidate and see whether a message actually moves.
    // -------------------------------------------------------------------------

    function probeScrollers(refEl) {
      const candidates = [];
      const add = (el) => {
        if (el && !candidates.includes(el)) candidates.push(el);
      };

      if (refEl) {
        add(findScrollContainer(refEl));
        for (let p = refEl.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
          let overflowY = '';
          try {
            overflowY = window.getComputedStyle(p).overflowY;
          } catch {
            // ignore
          }
          if (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') add(p);
        }
      }
      document
        .querySelectorAll('[data-mcp-app-scroll-host], [data-app-action-timeline-scroll]')
        .forEach(add);
      add(document.scrollingElement);

      const results = [];
      for (const el of candidates) {
        const maxTop = el.scrollHeight - el.clientHeight;
        const info = { el, scrollable: maxTop > 2, moved: false };
        if (info.scrollable && refEl && refEl.isConnected) {
          const old = el.scrollTop;
          // One measurement can be fooled (layout shifting while heights are measured), so a
          // candidate gets a second, larger nudge before it is judged "does not move the messages".
          for (const size of [80, 160]) {
            const delta = old + size <= maxTop ? size : -size;
            const before = refEl.getBoundingClientRect().top;
            el.scrollTo({ top: old + delta, behavior: 'instant' });
            const after = refEl.getBoundingClientRect().top;
            el.scrollTo({ top: old, behavior: 'instant' });
            if (Math.abs(after - before) > 20) {
              info.moved = true;
              break;
            }
          }
        }
        results.push(info);
      }
      return results;
    }

    function findWorkingScroller(refEl) {
      const ref = refEl || getRenderedAssistantMessages()[0] || null;

      if (
        verifiedScroller &&
        verifiedScroller.isConnected &&
        (!ref || verifiedScroller.contains(ref)) &&
        verifiedScroller.scrollHeight > verifiedScroller.clientHeight + 2
      ) {
        return verifiedScroller; // proven earlier: no need to nudge the page again
      }

      const probes = probeScrollers(ref);
      const moved = probes.find((p) => p.moved);
      if (moved) {
        verifiedScroller = moved.el;
        return moved.el;
      }

      // Nothing proved itself. Prefer an element that can genuinely scroll (and furthest), rather
      // than blindly trusting the first selector match, which may be a wrapper that never scrolls.
      const scrollable = probes
        .filter((p) => p.scrollable)
        .sort((a, b) => b.el.scrollHeight - b.el.clientHeight - (a.el.scrollHeight - a.el.clientHeight));
      return scrollable.length > 0 ? scrollable[0].el : findScrollContainer(ref);
    }

    /** Structural facts only (element types, sizes, counts, step log). No chat or passage text. */
    function buildDiagnostics() {
      const ref = getRenderedAssistantMessages()[0] || null;
      let version = '';
      try {
        version = chrome.runtime.getManifest().version;
      } catch {
        // ignore
      }
      return {
        extensionVersion: version,
        collectedAt: new Date().toISOString(),
        pagePath: window.location.pathname.replace(/[0-9a-f]{8}-[0-9a-f-]{20,}/gi, '<id>'),
        counts: {
          assistantMessagesDetected: getAllAssistantMessages().length,
          assistantMessagesRendered: getRenderedAssistantMessages().length,
          turnsRendered: getRenderedTurnElements().length,
          messageIdsMounted: getMountedMessageIds().size
        },
        scrollCandidates: probeScrollers(ref).map((p) => ({
          ...describeEl(p.el),
          scrollable: p.scrollable,
          movesMessages: p.moved
        })),
        recentJumps: debugState.history,
        lastJump: debugState.jump
      };
    }

    // -------------------------------------------------------------------------
    // Bookmark resolution
    // -------------------------------------------------------------------------

    function isConversationMessage(el) {
      const isMessage = getRenderedAssistantMessages().some(
        (m) => m === el || m.contains(el) || el.contains(m)
      );
      if (!isMessage) return false;
      const hostSelector = '[data-mcp-app-scroll-host], [data-app-action-timeline-scroll]';
      return !document.querySelector(hostSelector) || Boolean(el.closest(hostSelector));
    }

    function locateAndResolveBookmark(bookmark) {
      const evaluated = [];
      const seen = new Set();
      const evaluate = (el, viaId) => {
        if (!el || seen.has(el)) return;
        seen.add(el);
        evaluated.push({ el, viaId, res: resolveBookmarkRange(bookmark, el) });
      };

      const idCandidates = locateBookmarkCandidates(bookmark);
      for (const el of idCandidates) evaluate(el, true);

      const head = compactHead(bookmark);
      let pool = getRenderedAssistantMessages();
      if (pool.length === 0) pool = getAllAssistantMessages();
      for (const el of pool) {
        if (seen.has(el)) continue;
        if (head && !(el.textContent || '').replace(/\s+/g, '').includes(head)) continue;
        evaluate(el, false);
      }

      const resolved = evaluated.filter((e) => e.res.status === 'resolved' && e.res.range);
      // Text found in an element that carries the bookmark's id is accepted as is; in any other
      // element it must be the same response or have strongly matching surrounding text.
      const trusted = resolved.filter(
        (e) => e.viaId || !e.res.fingerprintChanged || (e.res.confidence || 0) >= 0.6
      );
      const info = {
        idCandidates: idCandidates.length,
        evaluated: evaluated.length,
        statuses: evaluated.slice(0, 6).map((e) => (e.viaId ? 'id:' : 'txt:') + e.res.status)
      };

      if (trusted.length > 0) {
        const weight = (e) => (e.res.confidence || 0) + (e.viaId ? 0.5 : 0);
        trusted.sort((a, b) => weight(b) - weight(a));
        return { assistantEl: trusted[0].el, resolution: trusted[0].res, info };
      }

      // The right message is mounted (found by id) but its text genuinely lacks the passage.
      const mismatch = evaluated.find(
        (e) => e.viaId && e.res.status === 'changed' && isConversationMessage(e.el)
      );
      if (mismatch) return { assistantEl: mismatch.el, resolution: mismatch.res, info };

      return {
        assistantEl: null,
        resolution: {
          status: 'not_found',
          reason: 'The original response is not currently rendered in this conversation.'
        },
        info
      };
    }

    async function tryResolveSettled(bookmark) {
      let found = locateAndResolveBookmark(bookmark);
      lastResolveInfo = found ? found.info || null : null;
      if (isResolved(found)) return { found };

      if (found.assistantEl && found.resolution.status === 'changed') {
        // Mounted but the text did not match. It may still be hydrating (markdown, code blocks,
        // formulas), so re-check a few times before declaring it changed.
        for (let i = 0; i < 3; i++) {
          await sleep(450);
          found = locateAndResolveBookmark(bookmark);
          lastResolveInfo = found ? found.info || null : null;
          if (isResolved(found)) return { found };
          if (!found.assistantEl || found.resolution.status !== 'changed') return null;
        }
        return { changed: found };
      }
      return null;
    }

    function snapshotMounted(scroller) {
      const keys = new Set();
      let top = Infinity;
      let bottom = -Infinity;
      for (const el of getRenderedAssistantMessages()) {
        keys.add(messageKey(el));
        const r = el.getBoundingClientRect();
        if (r.height > 0) {
          top = Math.min(top, viewportToContentY(scroller, r.top));
          bottom = Math.max(bottom, viewportToContentY(scroller, r.bottom));
        }
      }
      return { keys, span: bottom > top ? bottom - top : 0 };
    }

    function viewportHasContent(scroller) {
      let bandTop = 0;
      let bandBottom = window.innerHeight;
      if (!isRootScroller(scroller)) {
        const sr = scroller.getBoundingClientRect();
        bandTop = sr.top;
        bandBottom = sr.bottom;
      }

      const atTop = scroller.scrollTop <= 1;
      const atBottom = scroller.scrollTop >= scroller.scrollHeight - scroller.clientHeight - 1;
      const GAP = 120; // normal spacing between turns
      const EDGE = 260; // padding above the first / below the last message of the chat

      const intervals = [];
      for (const el of getRenderedTurnElements()) {
        const r = el.getBoundingClientRect();
        if (r.height <= 0) continue;
        const a = Math.max(bandTop, r.top);
        const b = Math.min(bandBottom, r.bottom);
        if (b > a) intervals.push([a, b]);
      }
      if (intervals.length === 0) return false;

      intervals.sort((x, y) => x[0] - y[0]);
      let cursor = bandTop;
      for (const [a, b] of intervals) {
        const allowed = cursor === bandTop ? (atTop ? EDGE : GAP) : GAP;
        if (a - cursor > allowed) return false;
        cursor = Math.max(cursor, b);
      }
      return bandBottom - cursor <= (atBottom ? EDGE : GAP);
    }

    function waitForSettle(scroller, opts = {}) {
      const { minMs = 120, quietMs = 150, maxMs = 2800, pinY = null, earlyCheck = null } = opts;
      return new Promise((resolve) => {
        const start = performance.now();
        let lastChange = start;
        let lastHeight = scroller.scrollHeight;
        let lastEarlyAt = 0;
        let pins = 0;
        let settled = false;

        const repinIfNeeded = () => {
          if (typeof pinY !== 'number' || pins >= 40) return false;
          const maxScroll = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
          const target = Math.max(0, Math.min(maxScroll, pinY));
          if (Math.abs(scroller.scrollTop - target) > 8) {
            scroller.scrollTo({ top: target, behavior: 'instant' });
            pins++;
            lastChange = performance.now();
            return true;
          }
          return false;
        };

        const finish = (result) => {
          if (settled) return;
          settled = true;
          observer.disconnect();
          if (typeof pinY === 'number') scroller.removeEventListener('scroll', onScroll);
          resolve(result);
        };

        const onScroll = () => {
          if (!settled) repinIfNeeded();
        };
        if (typeof pinY === 'number') {
          scroller.addEventListener('scroll', onScroll, { passive: true });
        }

        const observer = new MutationObserver((records) => {
          for (const rec of records) {
            const el = rec.target.nodeType === Node.ELEMENT_NODE ? rec.target : rec.target.parentElement;
            if (el && el.closest && el.closest('[data-cgpt-bm-ui="true"]')) continue;
            lastChange = performance.now();
            return;
          }
        });
        observer.observe(isRootScroller(scroller) ? document.body : scroller, {
          childList: true,
          subtree: true,
          characterData: true
        });

        const tick = () => {
          if (settled) return;
          const now = performance.now();
          const h = scroller.scrollHeight;
          if (h !== lastHeight) {
            lastHeight = h;
            lastChange = now;
          }
          repinIfNeeded();

          if (earlyCheck && now - lastEarlyAt >= 140) {
            lastEarlyAt = now;
            try {
              if (earlyCheck()) {
                finish({ timedOut: false, ready: true, pins, earlyFound: true });
                return;
              }
            } catch {
              // ignore transient DOM errors while hydrating
            }
          }

          const elapsed = now - start;
          const quiet = now - lastChange >= quietMs;
          const ready = viewportHasContent(scroller);
          if (elapsed >= minMs && quiet && ready) {
            finish({ timedOut: false, ready: true, pins });
            return;
          }
          if (elapsed >= maxMs) {
            finish({ timedOut: true, ready, pins });
            return;
          }
          setTimeout(tick, 40);
        };
        setTimeout(tick, 40);
      });
    }

    async function waitForConversationReady(token, maxMs = 8000) {
      const start = performance.now();
      let lastHeight = -1;
      let stableSince = start;
      while (performance.now() - start < maxMs) {
        if (token !== navToken) return;
        const sample = getRenderedTurnElements()[0] || null;
        const container = sample ? findScrollContainer(sample) : null;
        const height = container ? container.scrollHeight : -1;
        const now = performance.now();
        if (height !== lastHeight) {
          lastHeight = height;
          stableSince = now;
        }
        if (sample && now - stableSince >= 500) return;
        await sleep(120);
      }
    }

    async function sweepRound(bookmark, token, careful, roundNo) {
      const refEl = getRenderedAssistantMessages()[0] || getRenderedTurnElements()[0] || null;
      const scroller = findWorkingScroller(refEl);
      if (!scroller) {
        dbg('no-scroller');
        return { notFound: true };
      }
      dbg('round-start', { round: roundNo, careful, scroller: describeEl(scroller) });

      const prefix = careful ? 'Second look: ' : '';
      const originalTop = scroller.scrollTop;
      const startHeight = scroller.scrollHeight;
      const vh = scroller.clientHeight;
      // A viewport is always fully mounted, so tiles of ~0.9 viewport cover everything with a small overlap.
      const minStep = Math.max(240, Math.floor(vh * 0.9));
      const maxStepPx = careful ? vh * 2 : vh * 6;
      const maxTop = () => Math.max(0, scroller.scrollHeight - vh);
      const clamp = (y) => Math.max(0, Math.min(maxTop(), y));

      const earlyCheck = () => {
        if (bookmark.messageId && locateBookmarkCandidates(bookmark).length === 0) return false;
        return isResolved(locateAndResolveBookmark(bookmark));
      };

      const settleFor = (y) => {
        if (y <= 1) {
          return careful
            ? { minMs: 500, quietMs: 600, maxMs: 5000, pinY: y, earlyCheck }
            : { minMs: 300, quietMs: 400, maxMs: 3500, pinY: y, earlyCheck };
        }
        return careful ? { minMs: 250, quietMs: 300, maxMs: 4500, pinY: y, earlyCheck } : { pinY: y, earlyCheck };
      };

      const startedAt = performance.now();
      const MAX_MS = 300000;
      const MAX_STEPS = 2000;
      let totalSteps = 0;
      let suspects = 0;

      function outOfBudget() {
        return performance.now() - startedAt > MAX_MS || ++totalSteps > MAX_STEPS;
      }

      async function scrollToTarget(targetY) {
        const dist = targetY - scroller.scrollTop;
        if (Math.abs(dist) > vh * 6) {
          const hops = Math.min(6, Math.ceil(Math.abs(dist) / (vh * 5)));
          const startPos = scroller.scrollTop;
          for (let i = 1; i < hops; i++) {
            if (token !== navToken) return;
            scroller.scrollTo({ top: startPos + (dist * i) / hops, behavior: 'instant' });
            await nextFrame();
          }
        }
        scroller.scrollTo({ top: targetY, behavior: 'instant' });
      }

      async function visitAt(y) {
        const visitStart = performance.now();

        await scrollToTarget(y);
        if (token !== navToken) return { cancelled: true };
        let settle = await waitForSettle(scroller, settleFor(y));
        if (token !== navToken) return { cancelled: true };

        if (y > 1 && settle && !settle.ready && !settle.earlyFound) {
          showToast(`${prefix}Waiting for slow chat to load…`, 'info', 0);
          settle = await waitForSettle(scroller, { minMs: 200, quietMs: 250, maxMs: 4500, pinY: y, earlyCheck });
          if (token !== navToken) return { cancelled: true };
        }

        let actual = scroller.scrollTop;
        const reachable = y <= maxTop() - 8 && y >= 0;
        if (!settle?.earlyFound && reachable && Math.abs(actual - y) > 8) {
          dbg('scroll-refused', { wanted: Math.round(y), actual: Math.round(actual) });
          await scrollToTarget(y);
          if (token !== navToken) return { cancelled: true };
          await waitForSettle(scroller, settleFor(y));
          if (token !== navToken) return { cancelled: true };
          actual = scroller.scrollTop;
        }

        const outcome = await tryResolveSettled(bookmark);
        if (token !== navToken) return { cancelled: true };

        const snap = snapshotMounted(scroller);
        if (settle && (settle.timedOut || !settle.ready)) suspects++;
        dbg('visit', {
          wanted: Math.round(y),
          actual: Math.round(actual),
          mounted: snap.keys.size,
          keys: Array.from(snap.keys).slice(0, 6).map((k) => String(k).slice(0, 12)),
          span: Math.round(snap.span),
          height: Math.round(scroller.scrollHeight),
          ms: Math.round(performance.now() - visitStart),
          pins: settle && settle.pins ? settle.pins : 0,
          slow: settle && settle.timedOut ? 1 : 0,
          idHits: lastResolveInfo ? lastResolveInfo.idCandidates : 0,
          eval: lastResolveInfo ? lastResolveInfo.evaluated : 0,
          statuses: lastResolveInfo ? lastResolveInfo.statuses : [],
          result: outcome ? (outcome.found ? 'found' : 'changed') : 'miss'
        });

        if (outcome && outcome.found) return { found: outcome.found };
        if (outcome && outcome.changed) {
          try {
            outcome.changed.assistantEl.scrollIntoView({ block: 'center', behavior: 'instant' });
          } catch {
            // Cosmetic only
          }
          return { changed: outcome.changed.resolution.reason };
        }
        return { snap, actual };
      }

      async function pass(startY, endY, label, skipWindows = []) {
        let y = clamp(startY);
        let prevKeys = null;
        let prevY = y;
        let lastActual = null;
        let jump = minStep;
        let ceiling = maxStepPx;
        let goodStreak = 0;
        let stalls = 0;
        let atEnd = false;
        let retreating = false;

        while (!atEnd) {
          if (outOfBudget()) return { exhausted: true, budget: true };

          const limit = Math.min(endY, maxTop());
          if (!careful && skipWindows.length > 0 && y < limit) {
            const curH = scroller.scrollHeight;
            const hit = skipWindows.find(
              (w) =>
                Math.abs(curH - w.height) <= vh * 0.25 &&
                y >= w.start + vh * 0.5 &&
                y < w.end - vh * 0.5
            );
            if (hit) {
              prevKeys = null;
              y = Math.min(limit, hit.end - vh * 0.5);
            }
          }
          if (y >= limit) {
            y = limit;
            atEnd = true;
          }

          const res = await visitAt(y);
          if (res.cancelled || res.found || res.changed) return res;

          const pct = limit > 0 ? Math.min(99, Math.round((y / limit) * 100)) : 99;
          showToast(`${prefix}${label} ${pct}%`, 'info', 0);

          const snap = res.snap;

          if (!retreating) {
            if (lastActual !== null && res.actual - lastActual < 4 && y - lastActual >= 8) stalls++;
            else stalls = 0;
            if (stalls >= 6) {
              dbg('stuck', { at: Math.round(res.actual) });
              return { exhausted: true, stuck: true };
            }
          }
          retreating = false;

          const overlaps = prevKeys === null || (snap.keys.size > 0 && setsIntersect(prevKeys, snap.keys));
          if (!overlaps && jump > minStep) {
            ceiling = Math.max(minStep, Math.floor(jump / 2));
            jump = ceiling;
            goodStreak = 0;
            y = prevY + jump;
            atEnd = false;
            retreating = true;
            continue;
          }

          prevKeys = snap.keys;
          const snappedFar = Math.abs(res.actual - y) > vh * 0.5;
          const basePos = snappedFar ? y : res.actual;
          prevY = basePos;
          lastActual = res.actual;
          if (++goodStreak >= 10) {
            ceiling = Math.min(maxStepPx, Math.floor(ceiling * 1.5));
            goodStreak = 0;
          }
          const spanStep = Math.floor(snap.span * 0.8);
          jump = basePos <= 1 ? minStep : Math.max(minStep, Math.min(ceiling, spanStep, jump * 2));
          y = basePos + jump;
        }
        return { exhausted: true };
      }

      const prevOverflowAnchor = scroller.style.overflowAnchor;
      scroller.style.overflowAnchor = 'none';
      try {
        const hints = [];
        const addHint = (y) => {
          const c = clamp(y);
          if (!hints.some((h) => Math.abs(h - c) < vh)) hints.push(c);
        };
        if (typeof bookmark.scrollRatio === 'number') {
          addHint(bookmark.scrollRatio * scroller.scrollHeight - vh / 2);
        }
        if (typeof bookmark.scrollOffsetPx === 'number') {
          addHint(bookmark.scrollOffsetPx - vh / 2);
        }
        if (typeof bookmark.turnIndex === 'number' && bookmark.turnIndex <= 2) {
          addHint(0);
        }
        dbg('hints', { count: hints.length, ratio: bookmark.scrollRatio, at: hints.map(Math.round) });

        const windowPx = Math.max(vh * 6, scroller.scrollHeight * 0.04);
        const verifiedWindows = [];
        for (const h of hints) {
          if (h > 1) {
            showToast(`${prefix}Looking near where it was bookmarked…`, 'info', 0);
            const hit = await visitAt(h);
            if (hit.cancelled || hit.found || hit.changed) return hit;
          }
          const wStart = Math.max(0, h - windowPx);
          const wEnd = h + windowPx;
          const suspectsBefore = suspects;
          const res = await pass(wStart, wEnd, 'Scanning near the bookmarked position…');
          if (res.cancelled || res.found || res.changed) return res;
          if (res.stuck) {
            scroller.scrollTo({ top: originalTop, behavior: 'instant' });
            return { notFound: true, stuck: true };
          }
          if (!careful && suspects === suspectsBefore) {
            verifiedWindows.push({ start: wStart, end: wEnd, height: scroller.scrollHeight });
          }
        }

        const res = await pass(0, Infinity, 'Searching the whole conversation…', verifiedWindows);
        if (res.cancelled || res.found || res.changed) return res;

        const drift = startHeight > 0 ? Math.abs(scroller.scrollHeight - startHeight) / startHeight : 0;
        dbg('round-end', {
          round: roundNo,
          stuck: Boolean(res.stuck),
          budget: Boolean(res.budget),
          steps: totalSteps,
          suspects,
          drift: Math.round(drift * 100) / 100
        });
        scroller.scrollTo({ top: originalTop, behavior: 'instant' });
        return { notFound: true, stuck: Boolean(res.stuck), suspects, drift };
      } finally {
        scroller.style.overflowAnchor = prevOverflowAnchor;
      }
    }

    async function sweepForBookmark(bookmark, token) {
      await waitForConversationReady(token);
      if (token !== navToken) return { cancelled: true };

      let result = await sweepRound(bookmark, token, false, 1);
      if (result.notFound && !result.stuck && token === navToken) {
        dbg('retry', { suspects: result.suspects, drift: result.drift });
        showToast('Not found yet - taking a closer look…', 'info', 0);
        await sleep(500);
        if (token !== navToken) return { cancelled: true };
        result = await sweepRound(bookmark, token, true, 2);
      }
      return result;
    }

    function scrollRangeToViewportCenter(range, assistantEl, options = {}) {
      const { onlyIfOff = false, instant = false } = options;
      const behavior = instant ? 'instant' : 'smooth';
      const scrollContainer = findWorkingScroller(assistantEl);
      const rect = range.getBoundingClientRect();

      if (
        scrollContainer &&
        scrollContainer !== document.documentElement &&
        scrollContainer !== document.body &&
        scrollContainer !== document.scrollingElement
      ) {
        const containerRect = scrollContainer.getBoundingClientRect();
        const offCenter =
          rect.top + rect.height / 2 - (containerRect.top + containerRect.height / 2);
        if (onlyIfOff && Math.abs(offCenter) < 80) return false;

        const rangeCenterInContainer =
          rect.top - containerRect.top + scrollContainer.scrollTop + rect.height / 2;
        const targetScrollTop = Math.max(0, rangeCenterInContainer - containerRect.height / 2);

        scrollContainer.scrollTo({
          top: targetScrollTop,
          behavior
        });
      } else {
        const offCenter = rect.top + rect.height / 2 - window.innerHeight / 2;
        if (onlyIfOff && Math.abs(offCenter) < 80) return false;

        const absoluteTop = window.scrollY + rect.top + rect.height / 2;
        const targetTop = Math.max(0, absoluteTop - window.innerHeight / 2);
        window.scrollTo({
          top: targetTop,
          behavior
        });
      }
      return true;
    }

    async function relocateNearby(bookmark, token, anchorTop = null) {
      const scroller = findWorkingScroller(null);
      if (!scroller) return null;
      const vh = scroller.clientHeight;
      const base = typeof anchorTop === 'number' ? anchorTop : scroller.scrollTop;
      const probes = [0, 0.7, -0.7, 1.4, -1.4, 2.5, -2.5, 4, -4].map((m) =>
        Math.max(0, Math.min(scroller.scrollHeight - vh, base + m * vh))
      );
      if (typeof bookmark.scrollOffsetPx === 'number') {
        probes.push(Math.max(0, Math.min(scroller.scrollHeight - vh, bookmark.scrollOffsetPx - vh / 2)));
      }
      const seenTargets = [];
      for (const y of probes) {
        if (token !== navToken) return null;
        if (seenTargets.some((t) => Math.abs(t - y) < vh * 0.4)) continue;
        seenTargets.push(y);
        scroller.scrollTo({ top: y, behavior: 'instant' });
        const settle = await waitForSettle(scroller, { minMs: 150, quietMs: 180, maxMs: 2200, pinY: y });
        const outcome = await tryResolveSettled(bookmark);
        dbg('relocate-probe', {
          wanted: Math.round(y),
          actual: Math.round(scroller.scrollTop),
          height: Math.round(scroller.scrollHeight),
          pins: settle && settle.pins ? settle.pins : 0,
          idHits: lastResolveInfo ? lastResolveInfo.idCandidates : 0,
          statuses: lastResolveInfo ? lastResolveInfo.statuses : [],
          found: Boolean(outcome && outcome.found)
        });
        if (outcome && outcome.found) return outcome.found;
      }
      scroller.scrollTo({ top: base, behavior: 'instant' });
      return null;
    }

    async function runBookmarkJump(bookmark) {
      if (!isEnabled()) return;
      const token = ++navToken;
      dbgStart(bookmark);

      let outcome = await tryResolveSettled(bookmark);
      const didSweep = !outcome;

      if (!outcome) {
        isSearching = true;
        showToast('Searching this long conversation for the passage…', 'info', 0);
        try {
          outcome = await sweepForBookmark(bookmark, token);
        } finally {
          isSearching = false;
        }
        if (token !== navToken || outcome.cancelled) {
          dbg('end', { outcome: 'cancelled' });
          hideToast();
          return;
        }
      }

      dbg('end', {
        outcome: outcome.found ? 'found' : outcome.changed ? 'edited' : outcome.stuck ? 'stuck' : 'not-found'
      });

      if (outcome.changed) {
        const reason = outcome.changed.resolution
          ? outcome.changed.resolution.reason
          : outcome.changed;
        showToast(reason, 'warning');
        return;
      }

      if (outcome.notFound && outcome.stuck) {
        showToast(
          'The conversation would not scroll, so the passage could not be searched for. Reload the page and try again (the sidebar "Debug info" button copies details if it keeps happening).',
          'warning',
          8000
        );
        return;
      }

      if (outcome.notFound) {
        showToast(
          'Could not find this passage after two passes through the whole conversation. The response may have been regenerated or deleted. If you think it is still there, wait for the chat to finish loading and try again.',
          'warning',
          8000
        );
        return;
      }

      hideToast();
      const { assistantEl, resolution } = outcome.found;

      const recenterScroller = findWorkingScroller(assistantEl);
      const prevAnchor = recenterScroller ? recenterScroller.style.overflowAnchor : '';
      if (recenterScroller) recenterScroller.style.overflowAnchor = 'none';

      const rangeStats = (r) => {
        try {
          const b = r.getBoundingClientRect();
          return {
            rectTop: Math.round(b.top),
            rectH: Math.round(b.height),
            rects: r.getClientRects().length
          };
        } catch {
          return { rectTop: null, rectH: null, rects: 0 };
        }
      };

      const beforeCenterTop = recenterScroller ? Math.round(recenterScroller.scrollTop) : null;
      const beforeCenterH = recenterScroller ? Math.round(recenterScroller.scrollHeight) : null;
      scrollRangeToViewportCenter(resolution.range, assistantEl, { instant: didSweep });
      let lastValidTop = recenterScroller ? recenterScroller.scrollTop : null;
      dbg('post-center', {
        beforeTop: beforeCenterTop,
        beforeH: beforeCenterH,
        afterTop: lastValidTop !== null ? Math.round(lastValidTop) : null,
        ...rangeStats(resolution.range)
      });

      const startHighlight = (targetRange) => {
        renderTemporaryHighlight(targetRange, () => {
          const again = locateAndResolveBookmark(bookmark);
          return isResolved(again) ? again.resolution.range : null;
        });
      };
      startHighlight(resolution.range);

      if (resolution.fingerprintChanged) {
        showToast('Located passage (note: response was modified since bookmarking).', 'info');
      }

      let guardActive = true;
      let guardBusy = false;
      let guardSnaps = 0;
      const cancelGuard = () => {
        guardActive = false;
      };
      const onPostCenterScroll = () => {
        if (!guardActive || guardBusy || !recenterScroller || typeof lastValidTop !== 'number') return;
        if (token !== navToken) {
          guardActive = false;
          return;
        }
        const vh = recenterScroller.clientHeight || window.innerHeight;
        if (Math.abs(recenterScroller.scrollTop - lastValidTop) <= vh * 0.5 || guardSnaps >= 25) return;
        guardBusy = true;
        try {
          const again = locateAndResolveBookmark(bookmark);
          if (isResolved(again)) {
            scrollRangeToViewportCenter(again.resolution.range, again.assistantEl, { onlyIfOff: true, instant: true });
            lastValidTop = recenterScroller.scrollTop;
          } else {
            recenterScroller.scrollTo({ top: lastValidTop, behavior: 'instant' });
          }
          guardSnaps++;
        } finally {
          guardBusy = false;
        }
      };
      if (recenterScroller) {
        recenterScroller.addEventListener('scroll', onPostCenterScroll, { passive: true });
        window.addEventListener('wheel', cancelGuard, { passive: true, capture: true });
        window.addEventListener('touchstart', cancelGuard, { passive: true, capture: true });
      }

      try {
        for (let attempt = 0; attempt < 6; attempt++) {
          await sleep(attempt === 0 ? 350 : 450);
          if (token !== navToken || !guardActive) return;
          const curTop = recenterScroller ? Math.round(recenterScroller.scrollTop) : null;
          const curH = recenterScroller ? Math.round(recenterScroller.scrollHeight) : null;
          const check = await tryResolveSettled(bookmark);
          let again = check && check.found ? check.found : null;
          let relocated = false;
          if (!again) {
            dbg('lost-after-center', {
              attempt,
              curTop,
              curH,
              lastValidTop: lastValidTop !== null ? Math.round(lastValidTop) : null,
              guardSnaps
            });
            guardBusy = true;
            try {
              again = await relocateNearby(bookmark, token, lastValidTop);
            } finally {
              guardBusy = false;
            }
            if (!again) break;
            relocated = true;
          }
          guardBusy = true;
          const moved = scrollRangeToViewportCenter(again.resolution.range, again.assistantEl, {
            onlyIfOff: !relocated,
            instant: true
          });
          if (recenterScroller) lastValidTop = recenterScroller.scrollTop;
          guardBusy = false;
          if (moved || relocated) startHighlight(again.resolution.range);
          dbg('recenter', {
            attempt,
            moved,
            guardSnaps,
            curTop,
            curH,
            newTop: recenterScroller ? Math.round(recenterScroller.scrollTop) : null,
            ...rangeStats(again.resolution.range)
          });
          if (!moved && attempt >= 1) break;
        }
      } finally {
        guardActive = false;
        if (recenterScroller) {
          recenterScroller.removeEventListener('scroll', onPostCenterScroll);
          recenterScroller.style.overflowAnchor = prevAnchor;
        }
        window.removeEventListener('wheel', cancelGuard, true);
        window.removeEventListener('touchstart', cancelGuard, true);
      }
    }

    async function navigateToBookmark(bookmark) {
      if (!isEnabled()) return;
      if (belongsToCurrentChat(bookmark)) {
        await runBookmarkJump(bookmark);
        return;
      }

      const chatId = bookmark.conversationId || bookmark.conversationIds[0] || null;
      if (!chatId) {
        showToast(
          'This bookmark is not linked to a saved chat yet. Open the chat it came from once and it will attach itself - or use "Move here" inside the right chat.',
          'warning',
          7000
        );
        return;
      }

      const targetPath =
        bookmark.conversationPath && bookmark.conversationPath.includes('/c/' + chatId)
          ? bookmark.conversationPath
          : `/c/${chatId}`;

      await setPendingJump(bookmark.id);
      window.location.href = `https://chatgpt.com${targetPath}`;
    }

    function cancelActiveSearch() {
      navToken++;
      isSearching = false;
    }

    return {
      isRootScroller,
      viewportToContentY,
      probeScrollers,
      findWorkingScroller,
      buildDiagnostics,
      runBookmarkJump,
      navigateToBookmark,
      cancelActiveSearch,
      isBusy: () => isSearching,
      isRecentlyActive: (windowMs = 15000) => Date.now() - lastJumpStartedAt < windowMs
    };
  }

  window.CGPTBookmarkerNavigator = {
    isRootScroller,
    viewportToContentY,
    createNavigator
  };
})();

