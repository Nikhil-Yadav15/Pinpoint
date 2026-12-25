/**
 * Pinpoint — Gemini DOM Selector Registry & Adapter
 *
 * Built from Gemini's live DOM structure:
 * - Turn wrappers via div.conversation-container[id]
 * - User prompts via <user-query>, <user-query-content>
 * - Model responses via <message-content id="message-content-id-r_<id>">
 *   (inner markdown body: .markdown.markdown-main-panel)
 * - Scroll host via infinite-scroller[data-test-id="chat-history-container"] / #chat-history
 *   (explicitly avoids the sidebar's separate <infinite-scroller>)
 * - Theme class (dark-theme / light-theme) lives on <body>
 * - Chat URLs support both /app/<id> and multi-account /u/<n>/app/<id>
 */
(function () {
  'use strict';

  const SCROLL_HOST_LIST = [
    'infinite-scroller[data-test-id="chat-history-container"]',
    '#chat-history.chat-history-scroll-container',
    '#chat-history',
    'infinite-scroller.chat-history'
  ];

  const SELECTORS = {
    // Primary selectors for Gemini model response roots (clean content, no action footer)
    assistantUnitSelectors: [
      'message-content[id^="message-content-id-"]',
      'message-content',
      'model-response .markdown.markdown-main-panel',
      'model-response'
    ],

    // Selectors that identify a user prompt (must never be bookmarked)
    userUnitSelectors: [
      'user-query',
      'user-query-content',
      '.query-content'
    ],

    // Turn wrapper selectors (each holds one user prompt + one model response)
    turnContainers: [
      'div.conversation-container[id]',
      '.conversation-container'
    ],

    // Transcript root containers (scoped to chat history, never sidebar)
    transcriptRoots: [
      'infinite-scroller[data-test-id="chat-history-container"]',
      '#chat-history',
      'chat-window-content',
      'main'
    ],

    // Scrollable conversation viewport containers (never bare `infinite-scroller`)
    scrollHosts: SCROLL_HOST_LIST,

    // Subtrees to skip when building the normalized text map of a model response
    excludedSubtrees: [
      '[data-cgpt-bm-ui="true"]',
      'script',
      'style',
      'noscript',
      'svg',
      '.katex-mathml',
      '.cdk-visually-hidden',
      '.screen-reader-model-response-label',
      'button',
      'message-actions',
      '.response-footer',
      '.response-container-header',
      '.response-container-footer',
      '.table-footer',
      '.hero-caption-row',
      'thinking-overlay',
      'user-query',
      'user-query-content',
      '.query-content'
    ]
  };

  const ASSISTANT_UNIT_QUERY = SELECTORS.assistantUnitSelectors.join(', ');
  const USER_UNIT_QUERY = SELECTORS.userUnitSelectors.join(', ');
  const TURN_CONTAINER_QUERY = SELECTORS.turnContainers.join(', ');
  const TRANSCRIPT_ROOT_QUERY = SELECTORS.transcriptRoots.join(', ');
  const SCROLL_HOST_QUERY = SCROLL_HOST_LIST.join(', ');

  /**
   * Extracts the current Gemini chat ID from the URL pathname.
   * Supports /app/<id> and multi-account /u/<n>/app/<id>.
   */
  function getUrlChatId() {
    const path = window.location.pathname || '';
    const match = path.match(/\/app\/([a-zA-Z0-9_-]+)/);
    return match && match[1] ? match[1] : null;
  }

  function getConversationId() {
    return getUrlChatId() || 'unsaved-root-chat';
  }

  /**
   * Builds the full chat URL for cross-chat navigation, preserving any /u/<n> account prefix.
   */
  function buildChatUrl(chatId, savedPath) {
    const escapedId = String(chatId).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (savedPath && new RegExp(`/app/${escapedId}(?:$|/|\\?|#)`).test(savedPath)) {
      return `https://gemini.google.com${savedPath}`;
    }
    const accountPrefixMatch = (window.location.pathname || '').match(/^(\/u\/\d+)(?:\/|$)/);
    const prefix = accountPrefixMatch ? accountPrefixMatch[1] : '';
    return `https://gemini.google.com${prefix}/app/${chatId}`;
  }

  /**
   * IDs of all model responses & turn containers currently mounted in the chat history.
   */
  function getMountedMessageIds() {
    const ids = new Set();
    const nodes = document.querySelectorAll(
      'message-content[id^="message-content-id-"], div.conversation-container[id]'
    );
    for (const node of nodes) {
      const id = node.id ? node.id.trim() : '';
      if (id) ids.add(id);
    }
    return ids;
  }

  /**
   * Returns a clean title for the active Gemini conversation.
   */
  function getConversationTitle() {
    const rawTitle = (document.title || '')
      .replace(/\s*[-|·]\s*(?:Google\s+)?Gemini.*$/i, '')
      .trim();
    return rawTitle && rawTitle.toLowerCase() !== 'gemini' && rawTitle.toLowerCase() !== 'google gemini'
      ? rawTitle
      : 'Gemini Conversation';
  }

  /**
   * Resolves the clean content root for a matched model response node.
   * When matching an outer <model-response>, drills down to <message-content> if available
   * so buttons, disclaimers, and screen-reader labels stay out of the anchor map.
   */
  function resolveContentRoot(node) {
    if (!node) return null;
    if (node.matches && node.matches('model-response')) {
      const inner =
        node.querySelector('message-content[id^="message-content-id-"]') ||
        node.querySelector('message-content') ||
        node.querySelector('.markdown.markdown-main-panel');
      if (inner && (inner.textContent || '').trim().length > 0) {
        return inner;
      }
    }
    if ((node.textContent || '').trim().length > 0) {
      return node;
    }
    return null;
  }

  /**
   * Returns a deduplicated, DOM-ordered list of all model response container elements.
   */
  function getAllAssistantMessages() {
    const seen = new Set();
    const results = [];

    function addCandidate(el) {
      if (!el || seen.has(el)) return;
      let parent = el.parentElement;
      while (parent) {
        if (seen.has(parent)) return;
        parent = parent.parentElement;
      }
      seen.add(el);
      results.push(el);
    }

    const directMatches = Array.from(document.querySelectorAll(ASSISTANT_UNIT_QUERY));
    for (const node of directMatches) {
      const resolved = resolveContentRoot(node);
      if (resolved) addCandidate(resolved);
    }

    return results;
  }

  /**
   * Given any DOM node (e.g. Selection startContainer/endContainer), finds the enclosing
   * Gemini model response container, or null if outside a model response.
   */
  function findEnclosingAssistantMessage(node) {
    if (!node) return null;
    const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
    if (!element) return null;

    if (
      element.closest('[data-cgpt-bm-ui="true"]') ||
      element.closest('textarea, input, [contenteditable="true"], form, rich-textarea')
    ) {
      return null;
    }

    // Never bookmark user prompts or sidebar items
    if (element.closest(USER_UNIT_QUERY) || element.closest('side-navigation-content, mat-sidenav')) {
      return null;
    }

    // Prefer clean <message-content> directly
    const msgContent =
      element.closest('message-content[id^="message-content-id-"]') ||
      element.closest('message-content');
    if (msgContent) return msgContent;

    // Fallback to .markdown inside <model-response>
    const modelResp = element.closest('model-response');
    if (
      modelResp &&
      !element.closest(
        '.response-footer, message-actions, .response-container-header, .response-container-footer, thinking-overlay, .table-footer, .hero-caption-row'
      )
    ) {
      const resolved = resolveContentRoot(modelResp);
      if (resolved && resolved.contains(element)) return resolved;
      return modelResp;
    }

    // Fallback inside transcript root for non-user markdown blocks
    const inTranscript = element.closest(TRANSCRIPT_ROOT_QUERY);
    const inMarkdown = element.closest('.markdown.markdown-main-panel, .markdown');
    if (inTranscript && inMarkdown) {
      return inMarkdown;
    }

    return null;
  }

  /**
   * Stable identifying metadata for a Gemini model response container.
   */
  function getAssistantMessageMeta(containerEl) {
    if (!containerEl) {
      return {
        messageId: null,
        turnKey: null,
        searchUnitKey: null,
        turnTestId: null,
        turnIndex: -1
      };
    }

    const msgEl =
      (containerEl.matches && containerEl.matches('message-content[id^="message-content-id-"]')
        ? containerEl
        : containerEl.closest('message-content[id^="message-content-id-"]') ||
          containerEl.querySelector('message-content[id^="message-content-id-"]'));

    const turnEl = containerEl.closest('div.conversation-container[id]');
    const markdownEl =
      (containerEl.matches && containerEl.matches('.markdown[id]')
        ? containerEl
        : containerEl.querySelector('.markdown[id]'));

    const messageId = (msgEl && msgEl.id) || (turnEl && turnEl.id) || null;
    const turnKey = (turnEl && turnEl.id) || null;
    const searchUnitKey = (markdownEl && markdownEl.id) || null;

    const allAssistant = getAllAssistantMessages();
    let turnIndex = allAssistant.indexOf(containerEl);
    if (turnIndex === -1) {
      turnIndex = allAssistant.findIndex(
        (el) => el.contains(containerEl) || containerEl.contains(el)
      );
    }

    return {
      messageId,
      turnKey,
      searchUnitKey,
      turnTestId: null,
      turnIndex
    };
  }

  function locateBookmarkCandidates(bookmark) {
    const found = [];
    const push = (el) => {
      if (el && (el.textContent || '').trim().length > 0 && !found.includes(el)) found.push(el);
    };
    const byId = (id) => {
      if (!id) return null;
      try {
        return document.getElementById(id);
      } catch {
        return null;
      }
    };

    if (!bookmark) return found;

    if (bookmark.messageId) {
      const el = byId(bookmark.messageId);
      if (el) push(resolveContentRoot(el) || el);
    }

    if (bookmark.turnKey) {
      const turnEl = byId(bookmark.turnKey);
      if (turnEl) {
        const inner =
          turnEl.querySelector('message-content[id^="message-content-id-"]') ||
          turnEl.querySelector('message-content') ||
          turnEl.querySelector('model-response');
        push(resolveContentRoot(inner || turnEl));
      }
    }

    if (bookmark.searchUnitKey) {
      const mdEl = byId(bookmark.searchUnitKey);
      if (mdEl) push(mdEl);
    }

    return found;
  }

  function locateAssistantMessage(bookmark) {
    const candidates = locateBookmarkCandidates(bookmark);
    return candidates.length > 0 ? candidates[0] : null;
  }

  function getRenderedAssistantMessages() {
    return getAllAssistantMessages();
  }

  function getRenderedTurnElements() {
    const query = [TURN_CONTAINER_QUERY, ASSISTANT_UNIT_QUERY, USER_UNIT_QUERY].join(', ');
    return Array.from(document.querySelectorAll(query)).filter(
      (el) =>
        (el.textContent || '').trim().length > 0 &&
        !el.closest('[data-cgpt-bm-ui="true"]') &&
        !el.closest('side-navigation-content, mat-sidenav')
    );
  }

  function getMessageKey(el) {
    const msgEl =
      el.closest('message-content[id^="message-content-id-"]') ||
      el.querySelector('message-content[id^="message-content-id-"]');
    if (msgEl && msgEl.id) return msgEl.id;
    const turn = el.closest('div.conversation-container[id]');
    if (turn && turn.id) return turn.id;
    return 'txt:' + (el.textContent || '').trim().slice(0, 80);
  }

  function findSharedTurnContainer(elA, elB) {
    const startTurn = elA && elA.closest ? elA.closest('div.conversation-container[id]') : null;
    const endTurn = elB && elB.closest ? elB.closest('div.conversation-container[id]') : null;
    if (startTurn && startTurn === endTurn) {
      return startTurn.querySelector('message-content') || startTurn;
    }
    return null;
  }

  function findScrollContainer(element) {
    if (element) {
      const explicit = element.closest(SCROLL_HOST_QUERY);
      if (explicit) return explicit;
    }

    let current = element ? element.parentElement : null;
    while (current && current !== document.body && current !== document.documentElement) {
      const style = window.getComputedStyle(current);
      const overflowY = style.overflowY;
      if (
        (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
        current.scrollHeight > current.clientHeight + 10
      ) {
        return current;
      }
      current = current.parentElement;
    }

    const globalScrollHost = document.querySelector(SCROLL_HOST_QUERY);
    if (globalScrollHost) return globalScrollHost;

    return document.scrollingElement || document.documentElement;
  }

  function getThemeTarget() {
    return document.body || document.documentElement;
  }

  function isDarkMode() {
    const body = document.body;
    if (body && body.classList.contains('dark-theme')) return true;
    if (body && body.classList.contains('light-theme')) return false;

    const html = document.documentElement;
    if (html.classList.contains('dark')) return true;
    if (html.classList.contains('light')) return false;

    if (body) {
      const bodyBg = window.getComputedStyle(body).backgroundColor;
      const rgb = bodyBg.match(/\d+/g);
      if (rgb && rgb.length >= 3) {
        const luminance =
          (0.299 * Number(rgb[0]) + 0.587 * Number(rgb[1]) + 0.114 * Number(rgb[2])) / 255;
        return luminance < 0.45;
      }
    }
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  }

  window.CGPTBookmarkerSelectors = {
    provider: 'gemini',
    origin: 'https://gemini.google.com',
    genericTitle: 'Gemini Conversation',
    healthStateKey: 'health:gemini',
    scrollHostQuery: SCROLL_HOST_QUERY,
    SELECTORS,
    getConversationId,
    getUrlChatId,
    getMountedMessageIds,
    getConversationTitle,
    getMessageKey,
    buildChatUrl,
    findSharedTurnContainer,
    getAllAssistantMessages,
    getRenderedAssistantMessages,
    getRenderedTurnElements,
    findEnclosingAssistantMessage,
    getAssistantMessageMeta,
    locateAssistantMessage,
    locateBookmarkCandidates,
    findScrollContainer,
    getThemeTarget,
    isDarkMode
  };
})();

