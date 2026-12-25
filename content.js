/**
 * Pinpoint — Content Script Controller
 *
 * Manages:
 * 1. Capture-phase mouseup/pointerup & debounced selectionchange detection inside
 *    ChatGPT's [data-conversation-role="assistant"] and [data-d-text-flow] responses
 * 2. Floating one-click bookmark icon positioned near the selection
 * 3. Sidebar with [This Chat] / [All Chats] scope, search, collections, bulk selection,
 *    page health check, backup/restore, and persistent On/Off toggle
 * 4. Smooth centered scroll navigation on [data-mcp-app-scroll-host] & 3s emerald pulse
 * 5. Cross-conversation jump resumption & edited/regenerated response toast guard
 */
(function () {
  'use strict';

  if (window.__CGPT_TEXT_BOOKMARKER_LOADED__) return;
  window.__CGPT_TEXT_BOOKMARKER_LOADED__ = true;

  const {
    provider = 'chatgpt',
    genericTitle = 'ChatGPT Conversation',
    healthStateKey = 'health',
    getUrlChatId,
    getMountedMessageIds,
    getConversationTitle,
    findSharedTurnContainer,
    getAllAssistantMessages,
    getRenderedAssistantMessages,
    getRenderedTurnElements,
    findEnclosingAssistantMessage,
    locateAssistantMessage,
    locateBookmarkCandidates,
    findScrollContainer,
    isDarkMode
  } = window.CGPTBookmarkerSelectors;

  const {
    getAllBookmarks,
    getLibrary,
    saveBookmark,
    updateBookmarks,
    moveBookmarkToChat,
    deleteBookmark,
    createCollection,
    renameCollection,
    deleteCollection,
    addToCollection,
    addManyToCollection,
    removeFromCollection,
    setSetting,
    getSetting,
    onBookmarksChanged,
    onEnabledChanged,
    exportAll,
    importBookmarks,
    setPendingJump,
    consumePendingJump
  } = window.CGPTBookmarkerStorage;

  const {
    SESSION_ID,
    createIdentityTracker,
    computeIdentityPatches
  } = window.CGPTBookmarkerIdentity;

  // Decides when the URL's chat id and the messages on screen can both be trusted (see identity.js).
  const identityTracker = createIdentityTracker({
    getUrlChatId,
    getMountedIds: getMountedMessageIds,
    getTitle: getConversationTitle
  });

  const {
    createBookmarkAnchor,
    resolveBookmarkRange
  } = window.CGPTBookmarkerAnchorEngine;

  const { renderQuoteWithMath } = window.CGPTBookmarkerMath;

  const {
    viewportToContentY,
    createNavigator
  } = window.CGPTBookmarkerNavigator;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const siteLabel = provider === 'gemini' ? 'Gemini' : 'ChatGPT';

  // UI & Runtime State
  let isExtensionEnabled = true;
  let activeSelectionRange = null;
  let activeAssistantEl = null;
  let isSidebarOpen = false;
  let sidebarScope = 'current'; // 'current' | 'all'
  let currentConversationId = getUrlChatId(); // null on a new / unsaved chat
  let uiPrefsLoaded = false;
  let identityIntervalId = null;
  let themeObserver = null;
  let storageRefreshTimer = null;
  let lastReconcileKey = '';
  let identityBusy = false;
  let refreshSeq = 0;

  /**
   * Does this bookmark belong to the chat being viewed? Membership is a set of chat ids (it grows
   * as the bookmark's message is observed in a chat). On a not-yet-saved chat ("/"), only bookmarks
   * made in this very page session and not yet linked to any chat belong here.
   */
  function belongsToCurrentChat(bm) {
    if (bm.provider && bm.provider !== provider) return false;
    if (currentConversationId) return bm.conversationIds.includes(currentConversationId);
    return bm.conversationIds.length === 0 && bm.sessionId === SESSION_ID;
  }

  function otherChatLabel(bm) {
    if (bm.conversationIds.length === 0) return 'Not linked to a chat yet';
    const title = (bm.conversationTitle || '').trim();
    if (!title || title === genericTitle) return 'Other chat';
    return 'Other chat: ' + (title.length > 26 ? title.slice(0, 25) + '…' : title);
  }
  let selectionDebounceTimer = null;
  let highlightCleanupTimer = null;
  let highlightFadeTimer = null;
  let highlightRafId = null;
  let highlightReresolveTimer = null;
  let highlightDetachListeners = null;
  let toastTimeoutId = null;

  const bookmarkNavigator = createNavigator({
    selectors: window.CGPTBookmarkerSelectors,
    engine: window.CGPTBookmarkerAnchorEngine,
    storage: window.CGPTBookmarkerStorage,
    isEnabled: () => isExtensionEnabled,
    belongsToCurrentChat: (bm) => belongsToCurrentChat(bm),
    showToast: (msg, variant, durationMs) => showToast(msg, variant, durationMs),
    hideToast: () => hideToast(),
    renderTemporaryHighlight: (range, reresolve) => renderTemporaryHighlight(range, reresolve)
  });

  const {
    probeScrollers,
    findWorkingScroller,
    buildDiagnostics,
    runBookmarkJump,
    navigateToBookmark
  } = bookmarkNavigator;

  // DOM References
  let rootContainer = null;
  let floatingBtn = null;
  let togglePillBtn = null;
  let countBadgeEl = null;
  let sidebarEl = null;
  let bookmarkListEl = null;
  let scopeCurrentBtn = null;
  let scopeAllBtn = null;
  let highlightLayerEl = null;
  let toastEl = null;
  let powerSwitchEl = null;
  let turnOnBtnEl = null;

  function createExtensionUI() {
    rootContainer = document.createElement('div');
    rootContainer.id = 'cgpt-bm-root';
    rootContainer.setAttribute('data-cgpt-bm-ui', 'true');
    syncThemeClass();

    // 1. Non-destructive highlight overlay layer
    highlightLayerEl = document.createElement('div');
    highlightLayerEl.className = 'cgpt-bm-highlight-layer';
    highlightLayerEl.setAttribute('data-cgpt-bm-ui', 'true');

    // 2. Floating bookmark icon near selected text
    floatingBtn = document.createElement('button');
    floatingBtn.type = 'button';
    floatingBtn.className = 'cgpt-bm-floating-btn';
    floatingBtn.setAttribute('data-cgpt-bm-ui', 'true');
    floatingBtn.setAttribute('aria-label', 'Bookmark selected passage');
    floatingBtn.title = 'Bookmark selected text';
    floatingBtn.innerHTML = `
      <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"></path>
      </svg>
      <span>Bookmark</span>
    `;

    // Prevent pointerdown/mousedown from collapsing the user's current text selection
    floatingBtn.addEventListener(
      'pointerdown',
      (e) => {
        e.preventDefault();
        e.stopPropagation();
      },
      true
    );
    floatingBtn.addEventListener(
      'mousedown',
      (e) => {
        e.preventDefault();
        e.stopPropagation();
      },
      true
    );
    floatingBtn.addEventListener('click', handleFloatingBookmarkClick, true);

    // 3. Persistent bookmark sidebar toggle button
    togglePillBtn = document.createElement('button');
    togglePillBtn.type = 'button';
    togglePillBtn.className = 'cgpt-bm-toggle-btn';
    togglePillBtn.setAttribute('data-cgpt-bm-ui', 'true');
    togglePillBtn.setAttribute('aria-label', 'Open Pinpoints (Alt+P) — drag to move');
    togglePillBtn.setAttribute('aria-expanded', 'false');
    togglePillBtn.title = 'Pinpoints (Alt+P) — drag to move';
    togglePillBtn.innerHTML = `
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"></path>
      </svg>
      <span class="cgpt-bm-toggle-label">Pinpoints</span>
      <span class="cgpt-bm-toggle-count" id="cgpt-bm-count">0</span>
      <span class="cgpt-bm-toggle-dot" data-status="unknown" title="Page check needs attention" hidden></span>
    `;
    wireDraggableTogglePill(togglePillBtn);

    // 4. Sidebar panel: header (title, scope tabs, search, collections), toolbar, list, page-check row
    sidebarEl = document.createElement('aside');
    sidebarEl.className = 'cgpt-bm-sidebar';
    sidebarEl.setAttribute('data-cgpt-bm-ui', 'true');
    sidebarEl.setAttribute('aria-label', 'Pinpoints');
    sidebarEl.innerHTML = `
      <div class="cgpt-bm-sidebar-header">
        <div class="cgpt-bm-sidebar-title-row">
          <div class="cgpt-bm-sidebar-title">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
              <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"></path>
            </svg>
            <span>Pinpoint</span>
          </div>
          <div class="cgpt-bm-header-actions">
            <button type="button" class="cgpt-bm-switch" data-action="power" role="switch" aria-checked="true" aria-label="Turn Pinpoint off" title="Turn Pinpoint off">
              <span class="cgpt-bm-switch-track" aria-hidden="true"><span class="cgpt-bm-switch-thumb"></span></span>
            </button>
            <button type="button" class="cgpt-bm-icon-btn cgpt-bm-refresh-btn" data-action="refresh" aria-label="Refresh bookmarks" title="Refresh bookmarks for this chat">${ICONS.refresh}</button>
            <button type="button" class="cgpt-bm-icon-btn" data-action="menu" aria-label="More options" aria-haspopup="menu" aria-expanded="false" title="Backup, restore and troubleshooting">${ICONS.kebab}</button>
            <button type="button" class="cgpt-bm-icon-btn cgpt-bm-close-btn" aria-label="Close bookmarks sidebar" title="Close">${ICONS.close}</button>
          </div>
        </div>
        <div class="cgpt-bm-scope-tabs" role="tablist" data-active-scope="current">
          <span class="cgpt-bm-scope-thumb" aria-hidden="true"></span>
          <button type="button" class="cgpt-bm-scope-tab is-active" data-scope="current" role="tab" aria-selected="true">
            <span>This Chat</span>
            <span class="cgpt-bm-scope-count">0</span>
          </button>
          <button type="button" class="cgpt-bm-scope-tab" data-scope="all" role="tab" aria-selected="false">
            <span>All Chats</span>
            <span class="cgpt-bm-scope-count">0</span>
          </button>
        </div>
        <div class="cgpt-bm-search">
          <span class="cgpt-bm-search-icon">${ICONS.search}</span>
          <input type="text" class="cgpt-bm-search-input" placeholder="Search bookmarks" aria-label="Search bookmarks" autocomplete="off" spellcheck="false">
          <button type="button" class="cgpt-bm-search-clear" aria-label="Clear search" title="Clear" hidden>${ICONS.close.replace('width="16" height="16"', 'width="12" height="12"')}</button>
        </div>
        <div class="cgpt-bm-collections" aria-label="Collections" hidden></div>
      </div>
      <div class="cgpt-bm-toolbar">
        <span class="cgpt-bm-result-count" aria-live="polite"></span>
        <div class="cgpt-bm-toolbar-actions">
          <button type="button" class="cgpt-bm-text-btn" data-action="rename-collection" hidden>Rename</button>
          <button type="button" class="cgpt-bm-text-btn is-danger" data-action="delete-collection" hidden>Delete collection</button>
          <button type="button" class="cgpt-bm-text-btn" data-action="group" aria-pressed="false" title="Group the list by chat" hidden>Group by chat</button>
          <button type="button" class="cgpt-bm-text-btn cgpt-bm-pill-btn" data-action="bulk-select" title="Select multiple bookmarks to add to a collection" hidden>${ICONS.checklist}<span>Select</span></button>
        </div>
      </div>
      <div class="cgpt-bm-bulk-bar" aria-live="polite" hidden>
        <span class="cgpt-bm-bulk-count"></span>
        <div class="cgpt-bm-bulk-actions">
          <button type="button" class="cgpt-bm-text-btn cgpt-bm-pill-btn" data-action="bulk-select-all" title="Select all bookmarks in this chat">${ICONS.checkAll}<span>Select all</span></button>
          <button type="button" class="cgpt-bm-text-btn cgpt-bm-pill-btn cgpt-bm-text-btn-accent" data-action="bulk-assign" title="Add selected bookmarks to a collection" aria-label="Add selected bookmarks to a collection" disabled>${ICONS.folderPlus}<span>Add to…</span></button>
          <button type="button" class="cgpt-bm-icon-btn cgpt-bm-bulk-cancel-btn" data-action="bulk-cancel" aria-label="Cancel selection" title="Cancel selection">${ICONS.close}</button>
        </div>
      </div>
      <div class="cgpt-bm-sidebar-list" id="cgpt-bm-list"></div>
      <div class="cgpt-bm-off-state" aria-live="polite">
        <div class="cgpt-bm-off-icon" aria-hidden="true">${ICONS.power}</div>
        <div class="cgpt-bm-off-title">Pinpoint is turned off</div>
        <div class="cgpt-bm-off-desc">Selection detection, automatic chat linking, and page checks are paused on ${siteLabel}.</div>
        <button type="button" class="cgpt-bm-btn cgpt-bm-btn-primary" data-action="turn-on">Turn on Pinpoint</button>
      </div>
      <button type="button" class="cgpt-bm-health-row" data-action="health" title="Check that the extension still works with the current ${siteLabel} page">
        <span class="cgpt-bm-health-dot" data-status="unknown"></span>
        <span class="cgpt-bm-health-text">Page check</span>
        <span class="cgpt-bm-health-meta"></span>
      </button>
      <div class="cgpt-bm-menu" role="menu" hidden>
        <button type="button" class="cgpt-bm-menu-item" role="menuitem" data-action="export" title="Download all bookmarks and collections as a backup file">Export backup</button>
        <button type="button" class="cgpt-bm-menu-item" role="menuitem" data-action="import" title="Restore from a backup file (nothing is overwritten)">Import backup…</button>
        <div class="cgpt-bm-menu-sep" role="separator"></div>
        <button type="button" class="cgpt-bm-menu-item" role="menuitem" data-action="reset-pill" title="Move the Pinpoints button back to the top-right corner">Reset button position</button>
        <button type="button" class="cgpt-bm-menu-item" role="menuitem" data-action="debug" title="Copy technical info about the last bookmark jump (contains no chat text)">Copy debug info</button>
      </div>
      <input type="file" accept="application/json,.json" hidden data-action="import-file">
      <div class="cgpt-bm-panel" hidden></div>
    `;

    // 5. Notification Toast for missing/edited passages
    toastEl = document.createElement('div');
    toastEl.className = 'cgpt-bm-toast';
    toastEl.setAttribute('data-cgpt-bm-ui', 'true');
    toastEl.setAttribute('role', 'status');
    toastEl.setAttribute('aria-live', 'polite');

    rootContainer.appendChild(highlightLayerEl);
    rootContainer.appendChild(floatingBtn);
    rootContainer.appendChild(togglePillBtn);
    rootContainer.appendChild(sidebarEl);
    rootContainer.appendChild(toastEl);
    document.body.appendChild(rootContainer);

    countBadgeEl = togglePillBtn.querySelector('#cgpt-bm-count');
    toggleDotEl = togglePillBtn.querySelector('.cgpt-bm-toggle-dot');
    bookmarkListEl = sidebarEl.querySelector('#cgpt-bm-list');
    scopeCurrentBtn = sidebarEl.querySelector('.cgpt-bm-scope-tab[data-scope="current"]');
    scopeAllBtn = sidebarEl.querySelector('.cgpt-bm-scope-tab[data-scope="all"]');
    searchInputEl = sidebarEl.querySelector('.cgpt-bm-search-input');
    searchClearEl = sidebarEl.querySelector('.cgpt-bm-search-clear');
    chipsEl = sidebarEl.querySelector('.cgpt-bm-collections');
    resultCountEl = sidebarEl.querySelector('.cgpt-bm-result-count');
    groupBtnEl = sidebarEl.querySelector('[data-action="group"]');
    renameColBtnEl = sidebarEl.querySelector('[data-action="rename-collection"]');
    deleteColBtnEl = sidebarEl.querySelector('[data-action="delete-collection"]');
    bulkBarEl = sidebarEl.querySelector('.cgpt-bm-bulk-bar');
    bulkSelectBtn = sidebarEl.querySelector('[data-action="bulk-select"]');
    healthRowEl = sidebarEl.querySelector('.cgpt-bm-health-row');
    menuEl = sidebarEl.querySelector('.cgpt-bm-menu');
    panelEl = sidebarEl.querySelector('.cgpt-bm-panel');
    powerSwitchEl = sidebarEl.querySelector('[data-action="power"]');
    turnOnBtnEl = sidebarEl.querySelector('[data-action="turn-on"]');

    if (powerSwitchEl) {
      powerSwitchEl.addEventListener('click', () => {
        setExtensionEnabled(!isExtensionEnabled);
      });
    }
    if (turnOnBtnEl) {
      turnOnBtnEl.addEventListener('click', () => {
        setExtensionEnabled(true);
        if (powerSwitchEl) powerSwitchEl.focus();
      });
    }

    sidebarEl.querySelector('.cgpt-bm-close-btn').addEventListener('click', () => toggleSidebar(false));
    scopeCurrentBtn.addEventListener('click', () => setSidebarScope('current'));
    scopeAllBtn.addEventListener('click', () => setSidebarScope('all'));

    // Bulk-select toolbar wiring
    if (bulkSelectBtn) bulkSelectBtn.addEventListener('click', () => enterBulkSelectMode());
    if (bulkBarEl) {
      bulkBarEl.querySelector('[data-action="bulk-select-all"]').addEventListener('click', () => selectAllBulk());
      bulkBarEl.querySelector('[data-action="bulk-cancel"]').addEventListener('click', () => exitBulkSelectMode());
      bulkBarEl.querySelector('[data-action="bulk-assign"]').addEventListener('click', (e) => openBulkCollectionPopover(e.currentTarget));
    }

    // Search (in memory only: typing never touches storage)
    searchInputEl.addEventListener('input', () => {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = setTimeout(() => {
        searchQuery = searchInputEl.value;
        searchClearEl.hidden = !searchQuery;
        renderAllItems = false;
        renderBookmarkItems();
      }, 120);
    });
    searchInputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && searchInputEl.value) {
        e.stopPropagation();
        clearSearch();
      }
    });
    searchClearEl.addEventListener('click', () => {
      clearSearch();
      searchInputEl.focus();
    });

    groupBtnEl.addEventListener('click', toggleGroupByChat);
    renameColBtnEl.addEventListener('click', startRenameActiveCollection);
    deleteColBtnEl.addEventListener('click', deleteActiveCollection);
    healthRowEl.addEventListener('click', openHealthPanel);

    // Close detached floating popover when scrolling the bookmark list
    bookmarkListEl.addEventListener(
      'scroll',
      () => {
        if (floatingPopoverEl) closeFloating();
      },
      { passive: true }
    );

    // Update conditional fade edges and support vertical mouse wheel scrolling on collection chips
    chipsEl.addEventListener('scroll', updateCollectionsScrollFade, { passive: true });
    chipsEl.addEventListener(
      'wheel',
      (e) => {
        if (chipsEl.scrollWidth <= chipsEl.clientWidth) return;
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && e.deltaY !== 0) {
          chipsEl.scrollLeft += e.deltaY;
          e.preventDefault();
        }
      },
      { passive: false }
    );

    const refreshBtn = sidebarEl.querySelector('[data-action="refresh"]');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', async () => {
        refreshBtn.classList.remove('is-spinning');
        void refreshBtn.offsetWidth;
        refreshBtn.classList.add('is-spinning');
        setTimeout(() => refreshBtn.classList.remove('is-spinning'), 400);
        currentConversationId = getUrlChatId();
        closeFloating();
        hideFloatingButton();
        await refreshBookmarkList();
      });
    }

    // "More" menu + backup actions
    const kebabBtn = sidebarEl.querySelector('[data-action="menu"]');
    const importFileInput = sidebarEl.querySelector('[data-action="import-file"]');
    kebabBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const opening = menuEl.hidden;
      closeFloating();
      menuEl.hidden = !opening;
      kebabBtn.setAttribute('aria-expanded', String(opening));
    });
    menuEl.querySelector('[data-action="export"]').addEventListener('click', () => {
      closeFloating();
      handleExportBackup();
    });
    menuEl.querySelector('[data-action="import"]').addEventListener('click', () => {
      closeFloating();
      importFileInput.click();
    });
    menuEl.querySelector('[data-action="reset-pill"]').addEventListener('click', () => {
      closeFloating();
      resetTogglePillPosition();
    });
    menuEl.querySelector('[data-action="debug"]').addEventListener('click', () => {
      closeFloating();
      handleCopyDiagnostics();
    });
    importFileInput.addEventListener('change', async () => {
      const file = importFileInput.files && importFileInput.files[0];
      importFileInput.value = '';
      if (file) await handleImportBackup(file);
    });

    // Close menus / popovers on outside click and Escape
    document.addEventListener(
      'pointerdown',
      (e) => {
        if (!sidebarEl) return;
        const insideFloating =
          (floatingPopoverEl && floatingPopoverEl.contains(e.target)) ||
          (!menuEl.hidden && menuEl.contains(e.target)) ||
          kebabBtn.contains(e.target) ||
          (e.target.closest && e.target.closest('.cgpt-bm-collections-btn, [data-action="bulk-assign"]'));
        if (!insideFloating) closeFloating();
      },
      true
    );
    sidebarEl.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (floatingPopoverEl || !menuEl.hidden) {
        closeFloating();
        e.stopPropagation();
      } else if (!panelEl.hidden) {
        closeHealthPanel();
        e.stopPropagation();
      } else if (bulkSelectMode) {
        exitBulkSelectMode();
        e.stopPropagation();
      }
    });
  }

  async function copyToClipboard(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('data-cgpt-bm-ui', 'true');
      area.style.cssText = 'position:fixed;left:-9999px;top:0;';
      document.body.appendChild(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
  }

  async function handleCopyDiagnostics() {
    await copyToClipboard(JSON.stringify(buildDiagnostics(), null, 2));
    showToast('Debug info copied (contains no chat text).', 'success');
  }

  async function handleExportBackup() {
    try {
      const data = await exportAll();
      const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `pinpoint-bookmarks-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      showToast(`Exported ${data.count} bookmark${data.count === 1 ? '' : 's'}.`, 'success');
    } catch (err) {
      showToast('Export failed: ' + (err && err.message ? err.message : err), 'warning', 6000);
    }
  }

  async function handleImportBackup(file) {
    try {
      const payload = JSON.parse(await file.text());
      const res = await importBookmarks(payload);
      await refreshBookmarkList();
      const parts = [`${res.added} added`];
      if (res.merged) parts.push(`${res.merged} re-linked`);
      if (res.collectionsAdded) parts.push(`${res.collectionsAdded} collection${res.collectionsAdded === 1 ? '' : 's'}`);
      if (res.skipped) parts.push(`${res.skipped} already present`);
      if (res.invalid) parts.push(`${res.invalid} unreadable`);
      showToast('Import finished: ' + parts.join(', ') + '.', 'success', 5000);
    } catch (err) {
      showToast('Import failed: ' + (err && err.message ? err.message : err), 'warning', 6000);
    }
  }

  const PILL_POS_KEY = `pillPos:${provider}`;
  const PILL_MARGIN = 8;
  let customPillPos = null; // { x, y } when user has dragged the button
  let pillResizeRaf = null;

  function clampPillPosition(x, y) {
    if (!togglePillBtn) return { x, y };
    const rect = togglePillBtn.getBoundingClientRect();
    const w = rect.width || 110;
    const h = rect.height || 34;
    const maxX = Math.max(PILL_MARGIN, window.innerWidth - w - PILL_MARGIN);
    const maxY = Math.max(PILL_MARGIN, window.innerHeight - h - PILL_MARGIN);
    return {
      x: Math.round(Math.max(PILL_MARGIN, Math.min(maxX, x))),
      y: Math.round(Math.max(PILL_MARGIN, Math.min(maxY, y)))
    };
  }

  function applyTogglePillPosition(pos) {
    if (!togglePillBtn || !pos) return;
    const clamped = clampPillPosition(pos.x, pos.y);
    customPillPos = clamped;
    togglePillBtn.classList.add('is-positioned');
    togglePillBtn.style.setProperty('--cgpt-bm-pill-x', `${clamped.x}px`);
    togglePillBtn.style.setProperty('--cgpt-bm-pill-y', `${clamped.y}px`);
    return clamped;
  }

  async function resetTogglePillPosition() {
    customPillPos = null;
    if (togglePillBtn) {
      togglePillBtn.classList.remove('is-positioned', 'is-dragging');
      togglePillBtn.style.removeProperty('--cgpt-bm-pill-x');
      togglePillBtn.style.removeProperty('--cgpt-bm-pill-y');
    }
    try {
      await setSetting(PILL_POS_KEY, null);
    } catch {
      // preference only
    }
    showToast('Button position reset.', 'info', 2000);
  }

  async function loadTogglePillPosition() {
    try {
      const saved = await getSetting(PILL_POS_KEY, null);
      if (saved && typeof saved.x === 'number' && typeof saved.y === 'number') {
        applyTogglePillPosition(saved);
      }
    } catch {
      // preference only
    }
  }

  function wireDraggableTogglePill(btn) {
    const DRAG_THRESHOLD = 5;
    let pointerId = null;
    let startClientX = 0;
    let startClientY = 0;
    let originX = 0;
    let originY = 0;
    let dragging = false;
    let suppressClick = false;

    btn.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      pointerId = e.pointerId;
      startClientX = e.clientX;
      startClientY = e.clientY;
      const rect = btn.getBoundingClientRect();
      originX = rect.left;
      originY = rect.top;
      dragging = false;
      suppressClick = false;
      try {
        btn.setPointerCapture(pointerId);
      } catch {
        // ignore if unsupported
      }
    });

    btn.addEventListener('pointermove', (e) => {
      if (pointerId === null || e.pointerId !== pointerId) return;
      const dx = e.clientX - startClientX;
      const dy = e.clientY - startClientY;
      if (!dragging) {
        if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
        dragging = true;
        suppressClick = true;
        btn.classList.add('is-dragging');
      }
      applyTogglePillPosition({ x: originX + dx, y: originY + dy });
    });

    const endDrag = (e) => {
      if (pointerId === null || (e && e.pointerId !== pointerId)) return;
      try {
        btn.releasePointerCapture(pointerId);
      } catch {
        // ignore
      }
      pointerId = null;
      if (dragging) {
        dragging = false;
        btn.classList.remove('is-dragging');
        if (e && e.type === 'pointercancel') {
          suppressClick = false;
        } else {
          // Ensure suppressClick can never get stuck if no click event follows pointerup
          setTimeout(() => {
            suppressClick = false;
          }, 0);
        }
        if (customPillPos) {
          setSetting(PILL_POS_KEY, customPillPos).catch(() => {});
        }
      }
    };

    btn.addEventListener('pointerup', endDrag);
    btn.addEventListener('pointercancel', endDrag);

    btn.addEventListener('click', (e) => {
      if (suppressClick) {
        suppressClick = false;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      toggleSidebar();
    });

    window.addEventListener(
      'resize',
      () => {
        updateCollectionsScrollFade();
        if (!customPillPos || pillResizeRaf !== null) return;
        pillResizeRaf = requestAnimationFrame(() => {
          pillResizeRaf = null;
          if (customPillPos) applyTogglePillPosition(customPillPos);
        });
      },
      { passive: true }
    );
  }

  function syncThemeClass() {
    if (!rootContainer) return;
    const dark = isDarkMode();
    rootContainer.classList.toggle('cgpt-bm-dark', dark);
    rootContainer.classList.toggle('cgpt-bm-light', !dark);
  }

  function toggleSidebar(forceState) {
    isSidebarOpen = typeof forceState === 'boolean' ? forceState : !isSidebarOpen;
    if (rootContainer) {
      rootContainer.classList.toggle('is-sidebar-open', isSidebarOpen);
    }
    if (sidebarEl) {
      sidebarEl.classList.toggle('is-open', isSidebarOpen);
    }
    if (togglePillBtn) {
      togglePillBtn.classList.toggle('is-active', isSidebarOpen);
      togglePillBtn.setAttribute('aria-expanded', String(isSidebarOpen));
    }
    if (isSidebarOpen && isExtensionEnabled) {
      refreshBookmarkList();
    }
  }

  /**
   * durationMs = 0 keeps the toast visible until hideToast() / the next showToast().
   */
  function showToast(message, variant = 'info', durationMs = 3400) {
    if (!toastEl) return;
    if (toastTimeoutId) clearTimeout(toastTimeoutId);

    toastEl.textContent = message;
    toastEl.className = `cgpt-bm-toast is-visible is-${variant}`;
    if (durationMs > 0) {
      toastTimeoutId = setTimeout(() => {
        toastEl.classList.remove('is-visible');
      }, durationMs);
    }
  }

  function hideToast() {
    if (toastTimeoutId) clearTimeout(toastTimeoutId);
    if (toastEl) toastEl.classList.remove('is-visible');
  }

  /**
   * Validates the current browser Selection and displays or hides the floating bookmark button.
   */
  function evaluateCurrentSelection() {
    if (!isExtensionEnabled) {
      hideFloatingButton();
      return;
    }
    const selection = window.getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
      hideFloatingButton();
      return;
    }

    const text = selection.toString();
    if (!text || text.trim().length < 2) {
      hideFloatingButton();
      return;
    }

    const range = selection.getRangeAt(0);

    // Ensure neither anchor nor focus is inside our extension UI
    const startEl =
      range.startContainer.nodeType === Node.ELEMENT_NODE
        ? range.startContainer
        : range.startContainer.parentElement;
    const endEl =
      range.endContainer.nodeType === Node.ELEMENT_NODE
        ? range.endContainer
        : range.endContainer.parentElement;

    if (
      (startEl && startEl.closest('[data-cgpt-bm-ui="true"]')) ||
      (endEl && endEl.closest('[data-cgpt-bm-ui="true"]'))
    ) {
      return;
    }

    const startAssistant = findEnclosingAssistantMessage(range.startContainer);
    const endAssistant = findEnclosingAssistantMessage(range.endContainer);

    let resolvedAssistantEl = null;

    if (startAssistant && endAssistant) {
      if (startAssistant === endAssistant) {
        resolvedAssistantEl = startAssistant;
      } else if (startAssistant.contains(endAssistant)) {
        resolvedAssistantEl = startAssistant;
      } else if (endAssistant.contains(startAssistant)) {
        resolvedAssistantEl = endAssistant;
      } else if (findSharedTurnContainer) {
        const sharedTurn = findSharedTurnContainer(startAssistant, endAssistant);
        if (sharedTurn) {
          resolvedAssistantEl = sharedTurn;
        }
      }
    } else if (startAssistant && !endAssistant) {
      // Triple-click selection often places endContainer at offset 0 of the following sibling block
      if (range.endOffset === 0) {
        resolvedAssistantEl = startAssistant;
      }
    }

    if (!resolvedAssistantEl) {
      hideFloatingButton();
      return;
    }

    const rawRects = Array.from(range.getClientRects()).filter(
      (r) => r.width > 0 && r.height > 0
    );
    const boundingRect = range.getBoundingClientRect();
    if (rawRects.length === 0 && boundingRect.width === 0 && boundingRect.height === 0) {
      hideFloatingButton();
      return;
    }

    activeSelectionRange = range.cloneRange();
    activeAssistantEl = resolvedAssistantEl;

    const visibleRects = rawRects.filter(
      (r) => r.bottom > 0 && r.top < window.innerHeight && r.right > 0 && r.left < window.innerWidth
    );
    const anchorRect =
      visibleRects.length > 0
        ? visibleRects[visibleRects.length - 1]
        : rawRects.length > 0
          ? rawRects[rawRects.length - 1]
          : boundingRect;
    positionFloatingButton(anchorRect, boundingRect);
  }

  /**
   * Positions the floating bookmark button near the selected text, clamped inside the viewport.
   */
  function positionFloatingButton(lastRect, boundingRect) {
    if (!floatingBtn) return;

    const btnWidth = floatingBtn.offsetWidth || 116;
    const btnHeight = floatingBtn.offsetHeight || 32;
    const margin = 8;
    const edgePad = 12;

    let top = lastRect.top - btnHeight - margin;
    if (top < edgePad) {
      top = boundingRect.bottom + margin;
    }
    const maxTop = Math.max(edgePad, window.innerHeight - btnHeight - edgePad);
    top = Math.max(edgePad, Math.min(maxTop, top));

    let left = lastRect.right - btnWidth / 2;
    const maxLeft = Math.max(edgePad, window.innerWidth - btnWidth - edgePad);
    left = Math.max(edgePad, Math.min(maxLeft, left));

    floatingBtn.style.left = `${Math.round(left)}px`;
    floatingBtn.style.top = `${Math.round(top)}px`;
    floatingBtn.classList.add('is-visible');
  }

  function hideFloatingButton() {
    activeSelectionRange = null;
    activeAssistantEl = null;
    if (floatingBtn) {
      floatingBtn.classList.remove('is-visible');
    }
  }

  /**
   * Saves the active selection as a persistent text bookmark when the floating icon is clicked.
   */
  async function handleFloatingBookmarkClick(e) {
    e.preventDefault();
    e.stopPropagation();

    if (!isExtensionEnabled || !activeSelectionRange || !activeAssistantEl) {
      hideFloatingButton();
      return;
    }

    const savedRange = activeSelectionRange;
    const savedAssistantEl = activeAssistantEl;

    // Never trust the URL blindly: right after opening another chat the URL changes first while
    // the previous chat's messages are still on screen, and a bookmark made now would be filed
    // under the wrong chat. Wait until URL and on-screen messages agree.
    const identity = identityTracker.poll();
    if (identity.urlId !== null && !identity.strong && !identity.weak) {
      showToast('This chat is still loading - wait a second, then bookmark again.', 'warning');
      return;
    }

    const anchor = createBookmarkAnchor(savedRange, savedAssistantEl);
    if (!anchor) {
      showToast('Could not capture the selected text passage.', 'warning');
      hideFloatingButton();
      return;
    }

    // Remember roughly where in the scroller this passage lives, so that in very long
    // (virtualized) chats we can later start looking for it in the right neighbourhood.
    try {
      const scroller = findWorkingScroller(savedAssistantEl);
      const rangeRect = savedRange.getBoundingClientRect();
      const absY = viewportToContentY(scroller, rangeRect.top);
      anchor.scrollOffsetPx = Math.max(0, Math.round(absY));
      anchor.scrollRatio = scroller.scrollHeight > 0 ? absY / scroller.scrollHeight : null;
    } catch {
      // Hint is optional
    }

    anchor.sessionId = SESSION_ID;
    anchor.provider = provider;

    let bookmark;
    let isDuplicate;
    try {
      ({ bookmark, isDuplicate } = await saveBookmark(anchor));
    } catch (err) {
      console.error('[Pinpoint] Save failed:', err);
      showToast('Could not save the bookmark: ' + (err && err.message ? err.message : err), 'warning', 6000);
      return;
    }

    const sel = window.getSelection();
    if (sel) sel.removeAllRanges();
    hideFloatingButton();

    await refreshBookmarkList();

    if (isDuplicate) {
      showToast('This passage is already bookmarked.', 'info');
    } else {
      showToast('Passage bookmarked.', 'success');
    }

    if (bookmark) {
      const resolved = resolveBookmarkRange(bookmark, savedAssistantEl);
      if (resolved.status === 'resolved' && resolved.range) {
        renderTemporaryHighlight(resolved.range);
      }
    }
  }

  // ===========================================================================
  // Sidebar: list, search, collections, grouping, page check
  // (UI only. It reads bookmarks through the storage layer and never touches the jump/search logic.)
  // ===========================================================================

  const svgIcon = (inner, size = 14) =>
    `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;

  const ICONS = {
    kebab: svgIcon('<circle cx="12" cy="5" r="1"></circle><circle cx="12" cy="12" r="1"></circle><circle cx="12" cy="19" r="1"></circle>', 16),
    close: svgIcon('<line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line>', 16),
    search: svgIcon('<circle cx="11" cy="11" r="7"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line>'),
    folderPlus: svgIcon('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path><line x1="12" y1="11" x2="12" y2="15"></line><line x1="10" y1="13" x2="14" y2="13"></line>'),
    trash: svgIcon('<polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6M14 11v6"></path><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"></path>'),
    chevron: svgIcon('<polyline points="6 9 12 15 18 9"></polyline>'),
    check: svgIcon('<polyline points="20 6 9 17 4 12"></polyline>', 13),
    copy: svgIcon('<rect x="9" y="9" width="13" height="13" rx="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>', 13),
    bookmark: svgIcon('<path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"></path>', 20),
    checklist: svgIcon('<rect x="3" y="5" width="6" height="6" rx="1"></rect><path d="m3 17 2 2 4-4"></path><path d="M13 6h8"></path><path d="M13 12h8"></path><path d="M13 18h8"></path>', 13),
    checkAll: svgIcon('<path d="M18 6 7 17l-5-5"></path><path d="m22 10-7.5 7.5L13 16"></path>', 13),
    refresh: svgIcon('<polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path>', 15),
    back: svgIcon('<polyline points="15 18 9 12 15 6"></polyline>', 16),
    power: svgIcon('<path d="M18.36 6.64a9 9 0 1 1-12.73 0"></path><line x1="12" y1="2" x2="12" y2="12"></line>', 20)
  };

  let toggleDotEl = null;
  let searchInputEl = null;
  let searchClearEl = null;
  let chipsEl = null;
  let resultCountEl = null;
  let groupBtnEl = null;
  let renameColBtnEl = null;
  let deleteColBtnEl = null;
  let healthRowEl = null;
  let menuEl = null;
  let panelEl = null;
  let floatingPopoverEl = null;

  let activeCollectionId = null; // null = all bookmarks
  let searchQuery = '';
  let groupByChat = false;
  let renderAllItems = false;
  let searchDebounceTimer = null;
  let deleteArmTimer = null;
  let libraryCache = { bookmarks: [], collections: [] };
  const collapsedGroups = new Set();
  const RENDER_CAP = 200; // very long lists render the newest 200 first; "Show all" renders the rest

  // ---- bulk-selection state (This Chat scope only) --------------------------------------------
  let bulkSelectMode = false;
  const bulkSelectionIds = new Set();
  let bulkBarEl = null;
  let bulkSelectBtn = null; // the "Select" button in the toolbar

  const errText = (err) => (err && err.message ? err.message : String(err));

  // ---- bulk-select logic (This Chat scope only) -----------------------------------------------

  function updateBulkBar() {
    if (!bulkBarEl) return;
    const count = bulkSelectionIds.size;
    const countEl = bulkBarEl.querySelector('.cgpt-bm-bulk-count');
    if (countEl) countEl.textContent = count === 0 ? 'None selected' : `${count} selected`;
    const assignBtn = bulkBarEl.querySelector('[data-action="bulk-assign"]');
    if (assignBtn) assignBtn.disabled = count === 0;

    const selectAllBtn = bulkBarEl.querySelector('[data-action="bulk-select-all"]');
    if (selectAllBtn) {
      const items = bookmarkListEl ? Array.from(bookmarkListEl.querySelectorAll('.cgpt-bm-item[data-bulk-id]')) : [];
      const allSelected = items.length > 0 && items.every((el) => bulkSelectionIds.has(el.dataset.bulkId));
      const label = selectAllBtn.querySelector('span');
      if (label) label.textContent = allSelected ? 'Deselect all' : 'Select all';
      selectAllBtn.title = allSelected ? 'Deselect all bookmarks' : 'Select all bookmarks in this chat';
      selectAllBtn.setAttribute('aria-pressed', String(allSelected));
      selectAllBtn.classList.toggle('is-on', allSelected);
    }
  }

  function enterBulkSelectMode() {
    bulkSelectMode = true;
    bulkSelectionIds.clear();
    if (bulkBarEl) bulkBarEl.hidden = false;
    if (bulkSelectBtn) bulkSelectBtn.hidden = true;
    updateBulkBar();
    // Re-render list so checkboxes appear
    renderBookmarkItems();
  }

  function exitBulkSelectMode() {
    bulkSelectMode = false;
    bulkSelectionIds.clear();
    if (bulkBarEl) bulkBarEl.hidden = true;
    if (bulkSelectBtn) bulkSelectBtn.hidden = (sidebarScope !== 'current');
    closeFloating();
    renderBookmarkItems();
  }

  function toggleBulkItem(bookmarkId, itemEl) {
    if (bulkSelectionIds.has(bookmarkId)) {
      bulkSelectionIds.delete(bookmarkId);
      itemEl.classList.remove('is-bulk-selected');
      const cb = itemEl.querySelector('.cgpt-bm-item-cb');
      if (cb) cb.checked = false;
    } else {
      bulkSelectionIds.add(bookmarkId);
      itemEl.classList.add('is-bulk-selected');
      const cb = itemEl.querySelector('.cgpt-bm-item-cb');
      if (cb) cb.checked = true;
    }
    updateBulkBar();
  }

  function selectAllBulk() {
    const items = bookmarkListEl ? Array.from(bookmarkListEl.querySelectorAll('.cgpt-bm-item[data-bulk-id]')) : [];
    const allSelected = items.length > 0 && items.every((el) => bulkSelectionIds.has(el.dataset.bulkId));

    items.forEach((el) => {
      const id = el.dataset.bulkId;
      if (!id) return;
      const cb = el.querySelector('.cgpt-bm-item-cb');
      if (allSelected) {
        bulkSelectionIds.delete(id);
        el.classList.remove('is-bulk-selected');
        if (cb) cb.checked = false;
      } else {
        bulkSelectionIds.add(id);
        el.classList.add('is-bulk-selected');
        if (cb) cb.checked = true;
      }
    });
    updateBulkBar();
  }

  function openBulkCollectionPopover(triggerBtn) {
    if (bulkSelectionIds.size === 0) return;
    const alreadyOpen = floatingPopoverEl && floatingPopoverEl.dataset.bulkPopover === 'true';
    closeFloating();
    if (alreadyOpen) return;

    const popover = document.createElement('div');
    popover.className = 'cgpt-bm-popover';
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-label', 'Add selected bookmarks to collection');
    popover.setAttribute('data-cgpt-bm-ui', 'true');
    popover.dataset.bulkPopover = 'true';

    const title = document.createElement('div');
    title.className = 'cgpt-bm-popover-title';
    title.textContent = `Add ${bulkSelectionIds.size} bookmark${bulkSelectionIds.size === 1 ? '' : 's'} to…`;

    const list = document.createElement('div');
    list.className = 'cgpt-bm-popover-list';

    const newRow = document.createElement('div');
    newRow.className = 'cgpt-bm-popover-new';
    const newInput = document.createElement('input');
    newInput.type = 'text';
    newInput.className = 'cgpt-bm-chip-input';
    newInput.maxLength = 40;
    newInput.placeholder = 'New collection';
    newInput.setAttribute('aria-label', 'New collection name');
    const newBtn = document.createElement('button');
    newBtn.type = 'button';
    newBtn.className = 'cgpt-bm-btn cgpt-bm-btn-primary is-small';
    newBtn.textContent = 'Create & add';
    newRow.append(newInput, newBtn);

    popover.append(title, list, newRow);

    let submitting = false;
    const drawBulkRows = () => {
      list.innerHTML = '';
      const cols = libraryCache.collections;
      if (cols.length === 0) {
        const hint = document.createElement('div');
        hint.className = 'cgpt-bm-popover-hint';
        hint.textContent = 'No collections yet. Create one below.';
        list.appendChild(hint);
        return;
      }
      for (const col of cols) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'cgpt-bm-popover-row';
        const name = document.createElement('span');
        name.className = 'cgpt-bm-popover-name';
        name.textContent = col.name;
        row.appendChild(name);
        row.addEventListener('click', async () => {
          if (submitting) return;
          submitting = true;
          await bulkAddToCollection(col.id, col.name);
        });
        list.appendChild(row);
      }
    };

    const createAndBulkAdd = async () => {
      if (submitting) return;
      const name = newInput.value;
      if (!name.trim()) return;
      submitting = true;
      newBtn.disabled = true;
      try {
        const { collection } = await createCollection(name, provider);
        await bulkAddToCollection(collection.id, collection.name);
      } catch (err) {
        submitting = false;
        newBtn.disabled = false;
        showToast(errText(err), 'warning', 4500);
      }
    };
    newBtn.addEventListener('click', createAndBulkAdd);
    newInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); createAndBulkAdd(); } });

    drawBulkRows();
    sidebarEl.appendChild(popover);
    floatingPopoverEl = popover;

    // Position relative to the trigger button, kept inside the sidebar
    const sidebarRect = sidebarEl.getBoundingClientRect();
    const btnRect = triggerBtn.getBoundingClientRect();
    const width = popover.offsetWidth || 240;
    let left = btnRect.right - sidebarRect.left - width;
    left = Math.max(8, Math.min(left, sidebarRect.width - width - 8));
    let top = btnRect.bottom - sidebarRect.top + 6;
    popover.style.left = `${left}px`;
    popover.style.top = `${top}px`;
    const height = popover.offsetHeight;
    if (top + height > sidebarRect.height - 8) {
      top = Math.max(8, btnRect.top - sidebarRect.top - height - 6);
      popover.style.top = `${top}px`;
    }
  }

  async function bulkAddToCollection(collectionId, collectionName) {
    closeFloating();
    const ids = [...bulkSelectionIds];
    if (ids.length === 0) return;
    try {
      await addManyToCollection(collectionId, ids);
      await refreshBookmarkList();
      showToast(`Added ${ids.length} bookmark${ids.length === 1 ? '' : 's'} to "${collectionName}".`, 'success', 3500);
      exitBulkSelectMode();
    } catch (err) {
      showToast('Could not add to collection: ' + errText(err), 'warning', 4500);
      await refreshBookmarkList();
    }
  }

  function setSidebarScope(scope) {
    sidebarScope = scope;
    closeFloating();
    // Exit bulk mode whenever user switches tabs
    if (bulkSelectMode) exitBulkSelectMode();
    if (scopeCurrentBtn && scopeAllBtn) {
      const isCurrent = scope === 'current';
      const tabsEl = scopeCurrentBtn.closest('.cgpt-bm-scope-tabs');
      if (tabsEl) tabsEl.dataset.activeScope = isCurrent ? 'current' : 'all';
      scopeCurrentBtn.classList.toggle('is-active', isCurrent);
      scopeCurrentBtn.setAttribute('aria-selected', String(isCurrent));
      scopeAllBtn.classList.toggle('is-active', !isCurrent);
      scopeAllBtn.setAttribute('aria-selected', String(!isCurrent));
    }
    renderAllItems = false;
    refreshBookmarkList();
  }

  function clearSearch() {
    clearTimeout(searchDebounceTimer);
    if (searchInputEl) searchInputEl.value = '';
    searchQuery = '';
    if (searchClearEl) searchClearEl.hidden = true;
    renderAllItems = false;
    renderBookmarkItems();
  }

  // ---- data -> screen -------------------------------------------------------------------------

  /** Reads bookmarks + collections (ONE storage read), then redraws. */
  async function refreshBookmarkList() {
    if (!bookmarkListEl || !isExtensionEnabled) return;

    const seq = ++refreshSeq;
    currentConversationId = getUrlChatId();
    let library;
    try {
      library = await getLibrary(provider);
    } catch (err) {
      console.warn('[Pinpoint] Could not read bookmarks:', err);
      if (isExtensionEnabled && seq === refreshSeq) {
        showToast('Could not read your bookmarks: ' + errText(err), 'warning', 6000);
      }
      return;
    }
    if (!isExtensionEnabled || seq !== refreshSeq) return;
    libraryCache = library;

    const currentChatBookmarks = library.bookmarks.filter(belongsToCurrentChat);
    if (countBadgeEl) countBadgeEl.textContent = String(currentChatBookmarks.length);
    const curCountEl = scopeCurrentBtn && scopeCurrentBtn.querySelector('.cgpt-bm-scope-count');
    const allCountEl = scopeAllBtn && scopeAllBtn.querySelector('.cgpt-bm-scope-count');
    if (curCountEl) curCountEl.textContent = String(currentChatBookmarks.length);
    if (allCountEl) allCountEl.textContent = String(library.bookmarks.length);

    if (activeCollectionId && !library.collections.some((c) => c.id === activeCollectionId)) {
      activeCollectionId = null; // it was deleted (possibly in another tab)
    }
    renderCollectionsBar();
    renderBookmarkItems();
  }

  /** Redraws the list from the in-memory library (used by search, filters and grouping). */
  function renderBookmarkItems() {
    if (!bookmarkListEl) return;
    const { bookmarks: all, collections } = libraryCache;
    const current = all.filter(belongsToCurrentChat);

    const collectionsByBookmark = new Map();
    for (const col of collections) {
      for (const id of col.bookmarkIds) {
        if (!collectionsByBookmark.has(id)) collectionsByBookmark.set(id, []);
        collectionsByBookmark.get(id).push(col);
      }
    }

    const inAllScope = sidebarScope === 'all';
    const activeCol = inAllScope && activeCollectionId ? collections.find((c) => c.id === activeCollectionId) : null;

    let base = inAllScope ? all : current;
    if (activeCol) {
      const members = new Set(activeCol.bookmarkIds);
      base = base.filter((bm) => members.has(bm.id));
    }

    const terms = searchQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    let displayed = base;
    if (terms.length > 0) {
      displayed = base.filter((bm) => {
        const names = (collectionsByBookmark.get(bm.id) || []).map((c) => c.name).join(' ');
        const haystack = `${bm.selectedText || ''} ${bm.conversationTitle || ''} ${names}`.toLowerCase();
        return terms.every((term) => haystack.includes(term));
      });
    }

    // toolbar
    if (resultCountEl) {
      const noun = base.length === 1 ? 'bookmark' : 'bookmarks'; // follows the total: "1 of 3 bookmarks"
      resultCountEl.textContent =
        displayed.length === base.length ? `${displayed.length} ${noun}` : `${displayed.length} of ${base.length} ${noun}`;
    }
    if (groupBtnEl) {
      groupBtnEl.hidden = !inAllScope;
      groupBtnEl.setAttribute('aria-pressed', String(groupByChat));
      groupBtnEl.classList.toggle('is-on', groupByChat);
    }
    if (renameColBtnEl) renameColBtnEl.hidden = !activeCol;
    if (deleteColBtnEl) {
      deleteColBtnEl.hidden = !activeCol;
      if (!deleteColBtnEl.dataset.armed) deleteColBtnEl.textContent = 'Delete collection';
    }
    // Show "Select" button only in This Chat scope and only when not already in bulk mode
    if (bulkSelectBtn) {
      bulkSelectBtn.hidden = inAllScope || bulkSelectMode || displayed.length === 0;
    }

    // Prune deleted or out-of-chat IDs from bulk selection so counts never go stale
    if (bulkSelectMode) {
      const validIds = new Set(current.map((bm) => bm.id));
      for (const id of bulkSelectionIds) {
        if (!validIds.has(id)) bulkSelectionIds.delete(id);
      }
    }

    bookmarkListEl.innerHTML = '';

    if (displayed.length === 0) {
      bookmarkListEl.appendChild(buildEmptyState({ inAllScope, activeCol, searching: terms.length > 0, totalAll: all.length }));
      if (bulkSelectMode) updateBulkBar();
      return;
    }

    const shown = renderAllItems ? displayed : displayed.slice(0, RENDER_CAP);
    const fragment = document.createDocumentFragment();

    if (groupByChat && inAllScope) {
      appendGroupedItems(fragment, shown, collectionsByBookmark);
    } else {
      for (const bm of shown) fragment.appendChild(buildBookmarkItem(bm, collectionsByBookmark));
    }

    if (shown.length < displayed.length) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'cgpt-bm-show-more';
      more.textContent = `Show all ${displayed.length} bookmarks`;
      more.addEventListener('click', () => {
        renderAllItems = true;
        renderBookmarkItems();
      });
      fragment.appendChild(more);
    }
    bookmarkListEl.appendChild(fragment);
    if (bulkSelectMode) updateBulkBar();
  }

  function buildEmptyState({ inAllScope, activeCol, searching, totalAll }) {
    const el = document.createElement('div');
    el.className = 'cgpt-bm-empty';
    const icon = document.createElement('div');
    icon.className = 'cgpt-bm-empty-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = ICONS.bookmark;
    const title = document.createElement('div');
    title.className = 'cgpt-bm-empty-title';
    const desc = document.createElement('div');
    desc.className = 'cgpt-bm-empty-desc';
    const siteLabel = provider === 'gemini' ? 'Gemini' : 'ChatGPT';

    if (searching) {
      title.textContent = 'No matching bookmarks';
      desc.textContent = 'Try different words, or clear the search to see everything in this view.';
    } else if (activeCol) {
      title.textContent = `Nothing in “${activeCol.name}” yet`;
      desc.textContent = 'Use the folder button on any bookmark to add it to this collection.';
    } else if (!inAllScope) {
      title.textContent = 'No bookmarks in this chat yet';
      desc.innerHTML = `Select any sentence, formula, or code inside a ${siteLabel} response and click <strong>Bookmark</strong>.`;
    } else {
      title.textContent = totalAll === 0 ? 'No saved bookmarks yet' : 'No bookmarks to show';
      desc.innerHTML = `Select any sentence, formula, or code inside a ${siteLabel} response and click <strong>Bookmark</strong>.`;
    }
    el.append(icon, title, desc);
    if (!searching && !activeCol) {
      const hint = document.createElement('div');
      hint.className = 'cgpt-bm-empty-hint';
      hint.innerHTML = 'Tip: press <kbd class="cgpt-bm-kbd">Alt+P</kbd> anytime to toggle Pinpoint';
      el.appendChild(hint);
    }
    return el;
  }

  function chatGroupKey(bm) {
    return bm.conversationId || bm.conversationIds[0] || 'unlinked';
  }

  function appendGroupedItems(fragment, bookmarks, collectionsByBookmark) {
    const groups = new Map(); // insertion order = most recent bookmark first
    for (const bm of bookmarks) {
      const key = chatGroupKey(bm);
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(bm);
    }

    for (const [key, items] of groups) {
      const collapsed = collapsedGroups.has(key);
      const groupEl = document.createElement('section');
      groupEl.className = 'cgpt-bm-group';

      const header = document.createElement('button');
      header.type = 'button';
      header.className = 'cgpt-bm-group-header';
      header.setAttribute('aria-expanded', String(!collapsed));

      const chevron = document.createElement('span');
      chevron.className = 'cgpt-bm-group-chevron';
      chevron.innerHTML = ICONS.chevron;

      const titleEl = document.createElement('span');
      titleEl.className = 'cgpt-bm-group-title';
      const known = items.map((b) => (b.conversationTitle || '').trim()).find((t) => t && t !== genericTitle);
      titleEl.textContent = key === 'unlinked' ? 'Not linked to a chat yet' : known || 'Untitled chat';

      const count = document.createElement('span');
      count.className = 'cgpt-bm-group-count';
      count.textContent = String(items.length);

      header.append(chevron, titleEl);
      if (key === currentConversationId) {
        const here = document.createElement('span');
        here.className = 'cgpt-bm-group-here';
        here.textContent = 'This chat';
        header.append(here);
      }
      header.append(count);

      const body = document.createElement('div');
      body.className = 'cgpt-bm-group-items';
      body.hidden = collapsed;
      for (const bm of items) body.appendChild(buildBookmarkItem(bm, collectionsByBookmark));

      header.addEventListener('click', () => {
        const nowCollapsed = !collapsedGroups.has(key);
        if (nowCollapsed) collapsedGroups.add(key);
        else collapsedGroups.delete(key);
        body.hidden = nowCollapsed;
        header.setAttribute('aria-expanded', String(!nowCollapsed));
      });

      groupEl.append(header, body);
      fragment.appendChild(groupEl);
    }
  }

  function buildBookmarkItem(bm, collectionsByBookmark) {
    const itemEl = document.createElement('div');
    itemEl.className = 'cgpt-bm-item';
    itemEl.setAttribute('role', 'button');
    itemEl.tabIndex = 0;
    // Attach bulk-id so selectAllBulk can find this element
    itemEl.dataset.bulkId = bm.id;

    const isOtherChat = !belongsToCurrentChat(bm);
    const turnLabel =
      typeof bm.turnIndex === 'number' && bm.turnIndex >= 0 ? `Response #${bm.turnIndex + 1}` : 'Assistant response';
    const timeLabel = formatRelativeTime(bm.createdAt);

    itemEl.innerHTML = `
      <div class="cgpt-bm-item-body">
        <div class="cgpt-bm-item-quote"></div>
        <div class="cgpt-bm-item-footer">
          <div class="cgpt-bm-item-meta">
            <span>${turnLabel}</span>
            <span aria-hidden="true">·</span>
            <span>${timeLabel}</span>
            ${isOtherChat ? '<span aria-hidden="true">·</span><span class="cgpt-bm-other-chat-tag"></span>' : ''}
          </div>
          <div class="cgpt-bm-item-actions">
            <button type="button" class="cgpt-bm-icon-btn cgpt-bm-copy-btn" aria-label="Copy passage" title="Copy passage">${ICONS.copy}</button>
            <button type="button" class="cgpt-bm-icon-btn cgpt-bm-collections-btn" aria-label="Add to collection" aria-haspopup="dialog" title="Add to collection">${ICONS.folderPlus}</button>
            <button type="button" class="cgpt-bm-icon-btn cgpt-bm-delete-btn" aria-label="Delete bookmark" title="Delete bookmark">${ICONS.trash}</button>
          </div>
        </div>
      </div>
    `;

    const body = itemEl.querySelector('.cgpt-bm-item-body');
    const footer = itemEl.querySelector('.cgpt-bm-item-footer');
    renderQuoteWithMath(itemEl.querySelector('.cgpt-bm-item-quote'), bm.selectedText);

    const otherTagEl = itemEl.querySelector('.cgpt-bm-other-chat-tag');
    if (otherTagEl) {
      otherTagEl.textContent = otherChatLabel(bm); // textContent: chat titles are untrusted text
      otherTagEl.title = bm.conversationTitle || '';
    }

    const memberOf = collectionsByBookmark.get(bm.id) || [];
    if (memberOf.length > 0) {
      const badges = document.createElement('div');
      badges.className = 'cgpt-bm-badges';
      for (const col of memberOf.slice(0, 3)) {
        const badge = document.createElement('span');
        badge.className = 'cgpt-bm-badge';
        badge.textContent = col.name;
        badges.appendChild(badge);
      }
      if (memberOf.length > 3) {
        const extra = document.createElement('span');
        extra.className = 'cgpt-bm-badge is-more';
        extra.textContent = `+${memberOf.length - 3}`;
        badges.appendChild(extra);
      }
      body.insertBefore(badges, footer);
    }

    // Escape hatch for a bookmark filed under the wrong chat (e.g. made before an earlier fix).
    if (isOtherChat && currentConversationId) {
      const moveBtn = document.createElement('button');
      moveBtn.type = 'button';
      moveBtn.className = 'cgpt-bm-move-btn';
      moveBtn.textContent = 'Move here';
      moveBtn.title = 'File this bookmark under the chat you are viewing now';
      moveBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        try {
          await moveBookmarkToChat(bm.id, currentConversationId, {
            conversationTitle: getConversationTitle(),
            conversationPath: window.location.pathname
          });
          await refreshBookmarkList();
          showToast('Bookmark moved to this chat.', 'success');
        } catch (err) {
          showToast('Could not move the bookmark: ' + errText(err), 'warning');
        }
      });
      body.insertBefore(moveBtn, footer);
    }

    const copyBtn = itemEl.querySelector('.cgpt-bm-copy-btn');
    copyBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await copyToClipboard(bm.selectedText || '');
        copyBtn.innerHTML = ICONS.check;
        copyBtn.classList.add('is-copied');
        showToast('Passage copied.', 'success', 2000);
        setTimeout(() => {
          copyBtn.innerHTML = ICONS.copy;
          copyBtn.classList.remove('is-copied');
        }, 1200);
      } catch {
        showToast('Could not copy passage.', 'warning');
      }
    });

    itemEl.querySelector('.cgpt-bm-collections-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      openCollectionsPopover(e.currentTarget, bm);
    });

    itemEl.querySelector('.cgpt-bm-delete-btn').addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        if (floatingPopoverEl && floatingPopoverEl.dataset.bookmarkId === bm.id) {
          closeFloating();
        }
        bulkSelectionIds.delete(bm.id);
        await deleteBookmark(bm.id);
        await refreshBookmarkList();
        showToast('Bookmark removed.', 'info');
      } catch (err) {
        showToast('Could not remove the bookmark: ' + errText(err), 'warning');
      }
    });

    // Bulk-select checkbox (only relevant when bulkSelectMode is active)
    const cbWrapper = document.createElement('label');
    cbWrapper.className = 'cgpt-bm-item-cb-wrap';
    cbWrapper.setAttribute('aria-label', 'Select bookmark');
    cbWrapper.addEventListener('click', (e) => e.stopPropagation()); // prevent navigation
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'cgpt-bm-item-cb';
    cb.checked = bulkSelectionIds.has(bm.id);
    cb.addEventListener('change', () => toggleBulkItem(bm.id, itemEl));
    cbWrapper.appendChild(cb);
    itemEl.prepend(cbWrapper);

    // Apply selected state if already in set (e.g. after re-render)
    if (bulkSelectionIds.has(bm.id)) itemEl.classList.add('is-bulk-selected');
    if (bulkSelectMode) itemEl.classList.add('is-selectable');

    itemEl.addEventListener('click', () => {
      if (bulkSelectMode) {
        toggleBulkItem(bm.id, itemEl);
        return;
      }
      navigateToBookmark(bm);
    });
    itemEl.addEventListener('keydown', (e) => {
      if (e.target !== itemEl) return; // Enter/Space on an inner button must not also jump
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (bulkSelectMode) {
          toggleBulkItem(bm.id, itemEl);
        } else {
          navigateToBookmark(bm);
        }
      }
    });

    return itemEl;
  }

  // ---- collections bar ------------------------------------------------------------------------

  function updateCollectionsScrollFade() {
    if (!chipsEl || chipsEl.hidden) return;
    const maxScroll = chipsEl.scrollWidth - chipsEl.clientWidth;
    chipsEl.classList.toggle('can-scroll-left', maxScroll > 2 && chipsEl.scrollLeft > 2);
    chipsEl.classList.toggle('can-scroll-right', maxScroll > 2 && chipsEl.scrollLeft < maxScroll - 2);
  }

  function renderCollectionsBar() {
    if (!chipsEl) return;
    const inAllScope = sidebarScope === 'all';
    chipsEl.hidden = !inAllScope;
    if (!inAllScope) return;

    // Do not wipe a name the user is typing right now.
    const typing = document.activeElement;
    if (typing && chipsEl.contains(typing) && typing.classList.contains('cgpt-bm-chip-input')) return;

    const { bookmarks, collections } = libraryCache;
    chipsEl.innerHTML = '';

    const makeChip = (label, count, isActive, onClick, extraClass) => {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'cgpt-bm-chip' + (isActive ? ' is-active' : '') + (extraClass ? ' ' + extraClass : '');
      chip.setAttribute('aria-pressed', String(isActive));
      const text = document.createElement('span');
      text.className = 'cgpt-bm-chip-label';
      text.textContent = label;
      chip.appendChild(text);
      if (count !== null) {
        const num = document.createElement('span');
        num.className = 'cgpt-bm-chip-count';
        num.textContent = String(count);
        chip.appendChild(num);
      }
      chip.addEventListener('click', onClick);
      return chip;
    };

    chipsEl.appendChild(
      makeChip('All', bookmarks.length, activeCollectionId === null, () => selectCollection(null))
    );
    for (const col of collections) {
      chipsEl.appendChild(
        makeChip(col.name, col.bookmarkIds.length, activeCollectionId === col.id, () => selectCollection(col.id))
      );
    }
    chipsEl.appendChild(makeChip('+ New collection', null, false, startNewCollection, 'is-new'));
    requestAnimationFrame(updateCollectionsScrollFade);
  }

  function selectCollection(id) {
    activeCollectionId = id;
    renderAllItems = false;
    delete deleteColBtnEl.dataset.armed;
    clearTimeout(deleteArmTimer);
    renderCollectionsBar();
    renderBookmarkItems();
  }

  /** Replaces `replaceEl` (or appends) with a small name field. */
  function showNameInput({ initial, placeholder, onSubmit, replaceEl }) {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'cgpt-bm-chip-input';
    input.maxLength = 40;
    input.placeholder = placeholder;
    input.value = initial || '';
    input.setAttribute('aria-label', placeholder);

    let finished = false;
    const finish = async (submit) => {
      if (finished) return;
      finished = true;
      const value = input.value;
      input.blur();
      if (submit && value.trim()) {
        try {
          await onSubmit(value);
        } catch (err) {
          showToast(errText(err), 'warning', 4500);
        }
      }
      renderCollectionsBar();
    };
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        finish(true);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        finish(false);
      }
    });
    input.addEventListener('blur', () => finish(false));

    if (replaceEl) replaceEl.replaceWith(input);
    else chipsEl.appendChild(input);
    input.focus();
    input.select();
    try {
      input.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    } catch {
      // ignore
    }
  }

  function startNewCollection(e) {
    showNameInput({
      initial: '',
      placeholder: 'Collection name',
      replaceEl: e.currentTarget,
      onSubmit: async (name) => {
        const { collection } = await createCollection(name, provider);
        activeCollectionId = collection.id;
        await refreshBookmarkList();
      }
    });
  }

  function startRenameActiveCollection() {
    const col = libraryCache.collections.find((c) => c.id === activeCollectionId);
    if (!col) return;
    const activeChip = chipsEl.querySelector('.cgpt-bm-chip.is-active');
    showNameInput({
      initial: col.name,
      placeholder: 'Collection name',
      replaceEl: activeChip,
      onSubmit: async (name) => {
        await renameCollection(col.id, name);
        await refreshBookmarkList();
        showToast('Collection renamed.', 'success');
      }
    });
  }

  /** Two clicks: the first arms the button (with a 4 s window), the second deletes the grouping. */
  async function deleteActiveCollection() {
    const col = libraryCache.collections.find((c) => c.id === activeCollectionId);
    if (!col) return;
    if (!deleteColBtnEl.dataset.armed) {
      deleteColBtnEl.dataset.armed = '1';
      deleteColBtnEl.textContent = 'Click again to confirm';
      clearTimeout(deleteArmTimer);
      deleteArmTimer = setTimeout(() => {
        delete deleteColBtnEl.dataset.armed;
        deleteColBtnEl.textContent = 'Delete collection';
      }, 4000);
      return;
    }
    clearTimeout(deleteArmTimer);
    delete deleteColBtnEl.dataset.armed;
    try {
      const kept = col.bookmarkIds.length;
      await deleteCollection(col.id);
      activeCollectionId = null;
      await refreshBookmarkList();
      showToast(`Collection “${col.name}” deleted. Its ${kept} bookmark${kept === 1 ? ' was' : 's were'} kept.`, 'info', 4500);
    } catch (err) {
      showToast('Could not delete the collection: ' + errText(err), 'warning');
    }
  }

  async function toggleGroupByChat() {
    groupByChat = !groupByChat;
    renderAllItems = false;
    renderBookmarkItems();
    try {
      await setSetting('ui', { grouped: groupByChat });
    } catch {
      // preference only
    }
  }

  // ---- floating pieces: add-to-collection popover and the "more" menu -------------------------

  function closeFloating() {
    if (floatingPopoverEl) {
      floatingPopoverEl.remove();
      floatingPopoverEl = null;
    }
    if (menuEl) {
      menuEl.hidden = true;
      const kebab = sidebarEl && sidebarEl.querySelector('[data-action="menu"]');
      if (kebab) kebab.setAttribute('aria-expanded', 'false');
    }
  }

  function openCollectionsPopover(triggerBtn, bm) {
    const alreadyOpenForThis = floatingPopoverEl && floatingPopoverEl.dataset.bookmarkId === bm.id;
    closeFloating();
    if (alreadyOpenForThis) return; // second click on the same button closes it

    const popover = document.createElement('div');
    popover.className = 'cgpt-bm-popover';
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-label', 'Add to collection');
    popover.setAttribute('data-cgpt-bm-ui', 'true');
    popover.dataset.bookmarkId = bm.id;

    const title = document.createElement('div');
    title.className = 'cgpt-bm-popover-title';
    title.textContent = 'Add to collection';

    const list = document.createElement('div');
    list.className = 'cgpt-bm-popover-list';

    const newRow = document.createElement('div');
    newRow.className = 'cgpt-bm-popover-new';
    const newInput = document.createElement('input');
    newInput.type = 'text';
    newInput.className = 'cgpt-bm-chip-input';
    newInput.maxLength = 40;
    newInput.placeholder = 'New collection';
    newInput.setAttribute('aria-label', 'New collection name');
    const newBtn = document.createElement('button');
    newBtn.type = 'button';
    newBtn.className = 'cgpt-bm-btn cgpt-bm-btn-primary is-small';
    newBtn.textContent = 'Create';
    newRow.append(newInput, newBtn);

    popover.append(title, list, newRow);

    const isMember = (col) => col.bookmarkIds.includes(bm.id);

    const drawRows = () => {
      list.innerHTML = '';
      const cols = libraryCache.collections;
      if (cols.length === 0) {
        const hint = document.createElement('div');
        hint.className = 'cgpt-bm-popover-hint';
        hint.textContent = 'No collections yet. Create your first one below.';
        list.appendChild(hint);
        return;
      }
      for (const col of cols) {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = 'cgpt-bm-popover-row';
        row.setAttribute('role', 'menuitemcheckbox');
        row.setAttribute('aria-checked', String(isMember(col)));
        const box = document.createElement('span');
        box.className = 'cgpt-bm-check';
        box.innerHTML = ICONS.check;
        const name = document.createElement('span');
        name.className = 'cgpt-bm-popover-name';
        name.textContent = col.name;
        row.append(box, name);

        let rowBusy = false;
        row.addEventListener('click', async () => {
          if (rowBusy) return;
          rowBusy = true;
          const wasMember = isMember(col);
          try {
            if (wasMember) {
              await removeFromCollection(col.id, bm.id);
              col.bookmarkIds = col.bookmarkIds.filter((id) => id !== bm.id);
            } else {
              await addToCollection(col.id, bm.id);
              col.bookmarkIds = [...col.bookmarkIds, bm.id];
            }
            row.setAttribute('aria-checked', String(!wasMember));
            renderCollectionsBar();
            renderBookmarkItems();
          } catch (err) {
            showToast(errText(err), 'warning', 4500);
            await refreshBookmarkList();
            drawRows();
          } finally {
            rowBusy = false;
          }
        });
        list.appendChild(row);
      }
    };

    let creating = false;
    const createAndAdd = async () => {
      if (creating) return;
      const name = newInput.value;
      if (!name.trim()) return;
      creating = true;
      newBtn.disabled = true;
      try {
        const { collection } = await createCollection(name, provider);
        await addToCollection(collection.id, bm.id);
        newInput.value = '';
        await refreshBookmarkList();
        drawRows();
        showToast(`Added to “${collection.name}”.`, 'success', 2500);
      } catch (err) {
        showToast(errText(err), 'warning', 4500);
      } finally {
        creating = false;
        newBtn.disabled = false;
      }
    };
    newBtn.addEventListener('click', createAndAdd);
    newInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        createAndAdd();
      }
    });

    drawRows();
    sidebarEl.appendChild(popover);
    floatingPopoverEl = popover;

    // Position next to the button, kept inside the sidebar.
    const sidebarRect = sidebarEl.getBoundingClientRect();
    const btnRect = triggerBtn.getBoundingClientRect();
    const width = popover.offsetWidth || 240;
    let left = btnRect.right - sidebarRect.left - width;
    left = Math.max(8, Math.min(left, sidebarRect.width - width - 8));
    let top = btnRect.bottom - sidebarRect.top + 6;
    popover.style.left = `${left}px`;
    popover.style.top = `${top}px`;
    const height = popover.offsetHeight;
    if (top + height > sidebarRect.height - 8) {
      top = Math.max(8, btnRect.top - sidebarRect.top - height - 6);
      popover.style.top = `${top}px`;
    }
  }

  // ---- page check -----------------------------------------------------------------------------

  const Health = window.CGPTBookmarkerHealth;
  const HEALTH_LABEL = {
    healthy: 'Healthy',
    attention: 'Needs attention',
    broken: 'Problem detected',
    unknown: 'Not checked yet'
  };

  let healthState = null; // persisted summary (last healthy, problem first seen)
  let lastHealthResult = null; // details of the latest check run in this page session
  let healthRunning = false;
  let healthLastTryAt = 0;
  let healthCheckedChatKey = null;

  const formatDateTime = (ts) =>
    ts ? new Date(ts).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '–';

  function currentHealthStatus() {
    if (lastHealthResult && lastHealthResult.status !== 'unknown') return lastHealthResult.status;
    return (healthState && healthState.status) || 'unknown';
  }

  function updateHealthIndicators() {
    const status = currentHealthStatus();
    if (healthRowEl) {
      healthRowEl.querySelector('.cgpt-bm-health-dot').dataset.status = status;
      healthRowEl.querySelector('.cgpt-bm-health-text').textContent = `Page check: ${HEALTH_LABEL[status]}`;
      const when = (lastHealthResult && lastHealthResult.at) || (healthState && healthState.lastRunAt);
      healthRowEl.querySelector('.cgpt-bm-health-meta').textContent = when ? formatRelativeTime(when) : '';
    }
    if (toggleDotEl) {
      // The pill only shows a dot when something needs attention, so it stays quiet otherwise.
      const flagged = isExtensionEnabled && (status === 'attention' || status === 'broken');
      toggleDotEl.hidden = !flagged;
      toggleDotEl.dataset.status = status;
    }
    if (panelEl && !panelEl.hidden) renderHealthPanel();
  }

  function healthDeps() {
    return {
      selectors: window.CGPTBookmarkerSelectors,
      engine: window.CGPTBookmarkerAnchorEngine,
      storage: window.CGPTBookmarkerStorage,
      probeScrollers
    };
  }

  function extensionVersion() {
    try {
      return chrome.runtime.getManifest().version;
    } catch {
      return '';
    }
  }

  /** Runs the check. Never throws and never blocks anything else. */
  async function runHealth(full) {
    if (!isExtensionEnabled || !Health || healthRunning) return lastHealthResult;
    healthRunning = true;
    try {
      const result = await Health.runChecks(healthDeps(), { full });
      lastHealthResult = result;
      healthState = await Health.recordResult(window.CGPTBookmarkerStorage, result, extensionVersion(), healthStateKey);
    } catch (err) {
      console.warn('[Pinpoint] Page check failed:', err);
    } finally {
      healthRunning = false;
      updateHealthIndicators();
    }
    return lastHealthResult;
  }

  /**
   * Light check, once per chat, when the browser is idle and the page has settled. It is read-only
   * and does not scroll anything, so it cannot slow down or disturb bookmarking or jumping.
   */
  function scheduleLightHealthCheck(snap) {
    if (!isExtensionEnabled || !Health || healthRunning || !snap.strong || snap.ids.size === 0) return;
    const key = snap.urlId || 'root';
    const now = Date.now();
    if (healthCheckedChatKey === key || now - healthLastTryAt < 8000) return;
    healthLastTryAt = now;

    const run = async () => {
      // Never compete with a bookmark jump or search: wait until it is over.
      if (bookmarkNavigator.isBusy() || bookmarkNavigator.isRecentlyActive(15000)) {
        setTimeout(run, 3000);
        return;
      }
      const result = await runHealth(false);
      if (result && result.status !== 'unknown') healthCheckedChatKey = key;
    };
    if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(run, { timeout: 4000 });
    else setTimeout(run, 1500);
  }

  async function loadHealthState() {
    if (!Health) return;
    healthState = await Health.loadState(window.CGPTBookmarkerStorage, healthStateKey);
    updateHealthIndicators();
  }

  function openHealthPanel() {
    closeFloating();
    panelEl.hidden = false;
    renderHealthPanel();
    const back = panelEl.querySelector('[data-panel="back"]');
    if (back) back.focus();
  }

  function closeHealthPanel() {
    panelEl.hidden = true;
    panelEl.innerHTML = '';
    healthRowEl.focus();
  }

  function renderHealthPanel() {
    const status = currentHealthStatus();
    const result = lastHealthResult;
    const state = healthState || {};

    panelEl.innerHTML = '';
    const header = document.createElement('div');
    header.className = 'cgpt-bm-panel-header';
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'cgpt-bm-icon-btn';
    back.dataset.panel = 'back';
    back.setAttribute('aria-label', 'Back to bookmarks');
    back.innerHTML = ICONS.back;
    back.addEventListener('click', closeHealthPanel);
    const title = document.createElement('div');
    title.className = 'cgpt-bm-panel-title';
    title.textContent = 'Page check';
    header.append(back, title);

    const body = document.createElement('div');
    body.className = 'cgpt-bm-panel-body';

    const card = document.createElement('div');
    card.className = 'cgpt-bm-status-card';
    card.dataset.status = status;
    const dot = document.createElement('span');
    dot.className = 'cgpt-bm-health-dot';
    dot.dataset.status = status;
    const cardText = document.createElement('div');
    const cardTitle = document.createElement('div');
    cardTitle.className = 'cgpt-bm-status-title';
    cardTitle.textContent = HEALTH_LABEL[status];
    const cardDesc = document.createElement('div');
    cardDesc.className = 'cgpt-bm-status-desc';
    const headlines = Health && Health.getHeadlines ? Health.getHeadlines(provider) : Health ? Health.HEADLINES : null;
    cardDesc.textContent = (result && result.status === status && result.headline) || (headlines ? headlines[status] : '');
    cardText.append(cardTitle, cardDesc);
    card.append(dot, cardText);
    body.appendChild(card);

    const facts = document.createElement('dl');
    facts.className = 'cgpt-bm-facts';
    const addFact = (label, value) => {
      const dt = document.createElement('dt');
      dt.textContent = label;
      const dd = document.createElement('dd');
      dd.textContent = value;
      facts.append(dt, dd);
    };
    addFact('Last checked', result ? `${formatDateTime(result.at)} (${result.full ? 'full' : 'quick'} check)` : state.lastRunAt ? formatDateTime(state.lastRunAt) : 'Not yet');
    addFact('Last healthy', formatDateTime(state.lastHealthyAt));
    if (state.firstProblemAt) addFact('Problem first seen', formatDateTime(state.firstProblemAt));
    addFact('Extension version', extensionVersion() || '–');
    body.appendChild(facts);

    const checks = result ? result.checks : null;
    if (checks && checks.length > 0) {
      const list = document.createElement('ul');
      list.className = 'cgpt-bm-checks';
      for (const c of checks) {
        const li = document.createElement('li');
        li.className = 'cgpt-bm-check-row';
        li.dataset.status = c.status;
        const mark = document.createElement('span');
        mark.className = 'cgpt-bm-check-mark';
        mark.textContent = { ok: '✓', warn: '!', fail: '✕', skip: '–' }[c.status] || '–';
        const text = document.createElement('div');
        const label = document.createElement('div');
        label.className = 'cgpt-bm-check-label';
        label.textContent = c.label;
        const detail = document.createElement('div');
        detail.className = 'cgpt-bm-check-detail';
        detail.textContent = c.detail;
        text.append(label, detail);
        li.append(mark, text);
        list.appendChild(li);
      }
      body.appendChild(list);

      const details = document.createElement('details');
      details.className = 'cgpt-bm-details';
      const summary = document.createElement('summary');
      summary.textContent = 'Page markers seen right now';
      details.appendChild(summary);
      const table = document.createElement('div');
      table.className = 'cgpt-bm-markers';
      for (const s of result.signals) {
        const row = document.createElement('div');
        row.className = 'cgpt-bm-marker-row' + (s.count > 0 ? '' : ' is-zero');
        const sel = document.createElement('code');
        sel.textContent = s.selector;
        const n = document.createElement('span');
        n.textContent = s.count < 0 ? 'invalid' : String(s.count);
        row.append(sel, n);
        table.appendChild(row);
      }
      details.appendChild(table);
      body.appendChild(details);
    } else if (state.problems && state.problems.length > 0) {
      const note = document.createElement('div');
      note.className = 'cgpt-bm-panel-note';
      note.textContent = 'Last problem found: ' + state.problems.map((p) => p.detail).join(' ');
      body.appendChild(note);
    } else {
      const note = document.createElement('div');
      note.className = 'cgpt-bm-panel-note';
      note.textContent = 'No check has run in this tab yet. Open a chat with responses, or run a full check.';
      body.appendChild(note);
    }

    const actions = document.createElement('div');
    actions.className = 'cgpt-bm-panel-actions';
    const runBtn = document.createElement('button');
    runBtn.type = 'button';
    runBtn.className = 'cgpt-bm-btn cgpt-bm-btn-primary';
    runBtn.textContent = healthRunning ? 'Checking…' : 'Run full check';
    runBtn.disabled = healthRunning;
    runBtn.addEventListener('click', async () => {
      runBtn.disabled = true;
      runBtn.textContent = 'Checking…';
      await runHealth(true);
    });
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'cgpt-bm-btn';
    copyBtn.textContent = 'Copy report';
    copyBtn.addEventListener('click', handleCopyHealthReport);
    actions.append(runBtn, copyBtn);

    panelEl.append(header, body, actions);
  }

  async function handleCopyHealthReport() {
    if (!lastHealthResult) await runHealth(true);
    const report = {
      report: 'Pinpoint page-check report (contains no chat text)',
      extensionVersion: extensionVersion(),
      collectedAt: new Date().toISOString(),
      browser: navigator.userAgent,
      health: lastHealthResult,
      history: healthState,
      diagnostics: buildDiagnostics()
    };
    await copyToClipboard(JSON.stringify(report, null, 2));
    showToast('Report copied (contains no chat text).', 'success');
  }

  function formatRelativeTime(timestamp) {
    if (!timestamp) return 'Just now';
    const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
    if (diffSec < 45) return 'Just now';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return `${diffHr}h ago`;
    const diffDay = Math.floor(diffHr / 24);
    return `${diffDay}d ago`;
  }

  function clearTemporaryHighlight() {
    if (highlightCleanupTimer) {
      clearTimeout(highlightCleanupTimer);
      highlightCleanupTimer = null;
    }
    if (highlightFadeTimer) {
      clearTimeout(highlightFadeTimer);
      highlightFadeTimer = null;
    }
    if (highlightReresolveTimer) {
      clearInterval(highlightReresolveTimer);
      highlightReresolveTimer = null;
    }
    if (highlightRafId) {
      cancelAnimationFrame(highlightRafId);
      highlightRafId = null;
    }
    if (highlightDetachListeners) {
      highlightDetachListeners();
      highlightDetachListeners = null;
    }
    if (highlightLayerEl) {
      highlightLayerEl.classList.remove('is-fading');
      highlightLayerEl.innerHTML = '';
    }
  }

  /**
   * Event-driven highlight overlay: measures Range rects only on initial render and on
   * scroll/resize (coalesced with rAF), letting CSS handle the pulse and fade-out on the
   * compositor instead of calling getClientRects() every frame while idle.
   *
   * @param {Range} initialRange
   * @param {() => (Range|null)} [reresolve] Optional: called when the range loses its layout
   *   (React re-rendered / virtualizer remounted the nodes) to obtain a fresh Range.
   */
  function renderTemporaryHighlight(initialRange, reresolve) {
    if (!highlightLayerEl || !isExtensionEnabled) return;

    clearTemporaryHighlight();

    let range = initialRange;
    const FADE_AT_MS = 2100;
    const DURATION_MS = 3000;

    function readVisibleRects() {
      let rects = [];
      try {
        rects = Array.from(range.getClientRects()).filter(
          (r) => r.width > 1 && r.height > 1
        );
      } catch {
        rects = [];
      }
      if (rects.length === 0 && reresolve) {
        try {
          const fresh = reresolve();
          if (fresh) {
            range = fresh;
            rects = Array.from(range.getClientRects()).filter(
              (r) => r.width > 1 && r.height > 1
            );
          }
        } catch {
          // Keep current state; retry on next scroll or interval tick
        }
      }
      return rects.filter((r) => !(r.bottom < 0 || r.top > window.innerHeight));
    }

    function updateBoxes() {
      highlightRafId = null;
      if (!highlightLayerEl) return;

      const visibleRects = readVisibleRects();
      while (highlightLayerEl.children.length < visibleRects.length) {
        const box = document.createElement('div');
        box.className = 'cgpt-bm-highlight-rect';
        highlightLayerEl.appendChild(box);
      }
      while (highlightLayerEl.children.length > visibleRects.length) {
        highlightLayerEl.lastElementChild.remove();
      }
      for (let i = 0; i < visibleRects.length; i++) {
        const r = visibleRects[i];
        const box = highlightLayerEl.children[i];
        box.style.transform = `translate3d(${Math.round(r.left - 2)}px, ${Math.round(r.top - 1)}px, 0)`;
        box.style.width = `${Math.round(r.width + 4)}px`;
        box.style.height = `${Math.round(r.height + 2)}px`;
      }
    }

    function scheduleUpdate() {
      if (highlightRafId !== null) return;
      highlightRafId = requestAnimationFrame(updateBoxes);
    }

    const onScrollOrResize = (e) => {
      if (e && e.target && e.target.closest && e.target.closest('[data-cgpt-bm-ui="true"]')) {
        return;
      }
      scheduleUpdate();
    };

    window.addEventListener('scroll', onScrollOrResize, { passive: true, capture: true });
    window.addEventListener('resize', onScrollOrResize, { passive: true });
    highlightDetachListeners = () => {
      window.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
    };

    updateBoxes();

    if (reresolve) {
      highlightReresolveTimer = setInterval(() => {
        try {
          if (!range.getClientRects().length) scheduleUpdate();
        } catch {
          scheduleUpdate();
        }
      }, 300);
    }

    highlightFadeTimer = setTimeout(() => {
      if (highlightLayerEl) highlightLayerEl.classList.add('is-fading');
    }, FADE_AT_MS);

    highlightCleanupTimer = setTimeout(() => {
      clearTemporaryHighlight();
    }, DURATION_MS);
  }

  async function checkPendingCrossConversationJump() {
    const pendingBookmark = await consumePendingJump(provider);
    if (!pendingBookmark) return;

    toggleSidebar(true);

    // Wait for the conversation to render, then give ChatGPT a moment to finish its own
    // initial scroll-to-bottom so it does not fight our sweep.
    for (let i = 0; i < 48 && getAllAssistantMessages().length === 0; i++) {
      if (!isExtensionEnabled) return;
      await sleep(250);
    }
    if (!isExtensionEnabled) return;
    await sleep(600);

    await runBookmarkJump(pendingBookmark);
  }

  function scheduleSelectionEvaluation(delayMs = 30) {
    if (!isExtensionEnabled) return;
    if (selectionDebounceTimer) {
      clearTimeout(selectionDebounceTimer);
    }
    selectionDebounceTimer = setTimeout(() => {
      evaluateCurrentSelection();
    }, delayMs);
  }

  function onChatChanged(nextConvId) {
    currentConversationId = nextConvId;
    if (bulkSelectMode) exitBulkSelectMode();
    closeFloating();
    hideFloatingButton();
    clearTemporaryHighlight();
    refreshBookmarkList();
  }

  // --- Keep bookmarks linked to the right chat -------------------------------------------------
  // While URL and on-screen messages agree (see identity.js), link every bookmark whose message
  // is on screen to this chat, let unlinked bookmarks adopt it, and refresh the title label.
  async function identityTick() {
    if (!isExtensionEnabled || identityBusy || document.hidden) return;
    identityBusy = true;
    try {
      const snap = identityTracker.poll();

      if (snap.urlId !== currentConversationId) {
        onChatChanged(snap.urlId);
      }
      if (!snap.strong) return;

      scheduleLightHealthCheck(snap); // idle, read-only, once per chat; never awaited

      const key = `${snap.urlId}|${snap.idsVersion}|${snap.titleFresh ? snap.title : ''}`;
      if (key === lastReconcileKey) return;
      lastReconcileKey = key;

      const all = await getAllBookmarks(provider);
      if (!isExtensionEnabled) return;
      const patches = computeIdentityPatches(all, snap, window.location.pathname, genericTitle);
      if (Object.keys(patches).length > 0 && isExtensionEnabled) {
        await updateBookmarks(patches);
        await refreshBookmarkList();
      }
    } catch (err) {
      console.warn('[Pinpoint] Identity check failed:', err);
      lastReconcileKey = ''; // try again next tick
    } finally {
      identityBusy = false;
    }
  }

  let lastHref = window.location.href;

  function updateEnabledUI() {
    const off = !isExtensionEnabled;
    if (rootContainer) rootContainer.classList.toggle('is-off', off);
    if (sidebarEl) sidebarEl.classList.toggle('is-off', off);
    if (togglePillBtn) {
      togglePillBtn.classList.toggle('is-off', off);
      togglePillBtn.title = off ? 'Pinpoints (Off, Alt+P) — drag to move' : 'Pinpoints (Alt+P) — drag to move';
      togglePillBtn.setAttribute('aria-label', off ? 'Open Pinpoints (Off, Alt+P) — drag to move' : 'Open Pinpoints (Alt+P) — drag to move');
    }
    if (powerSwitchEl) {
      powerSwitchEl.setAttribute('aria-checked', String(isExtensionEnabled));
      powerSwitchEl.title = off ? 'Turn Pinpoint on' : 'Turn Pinpoint off';
      powerSwitchEl.setAttribute('aria-label', off ? 'Turn Pinpoint on' : 'Turn Pinpoint off');
    }
    if (off) {
      if (countBadgeEl) countBadgeEl.textContent = 'Off';
      if (toggleDotEl) toggleDotEl.hidden = true;
    } else if (countBadgeEl && countBadgeEl.textContent === 'Off') {
      countBadgeEl.textContent = String(libraryCache.bookmarks.filter(belongsToCurrentChat).length);
    }
  }

  function stopActiveRuntime() {
    bookmarkNavigator.cancelActiveSearch();
    if (selectionDebounceTimer) {
      clearTimeout(selectionDebounceTimer);
      selectionDebounceTimer = null;
    }
    if (storageRefreshTimer) {
      clearTimeout(storageRefreshTimer);
      storageRefreshTimer = null;
    }
    hideFloatingButton();
    clearTemporaryHighlight();
    hideToast();
    closeFloating();
    if (bulkSelectMode) exitBulkSelectMode();
    if (panelEl && !panelEl.hidden) closeHealthPanel();
    if (identityIntervalId) {
      clearInterval(identityIntervalId);
      identityIntervalId = null;
    }
    if (themeObserver) {
      themeObserver.disconnect();
    }
    lastReconcileKey = '';
  }

  async function startActiveRuntime() {
    if (!isExtensionEnabled) return;
    syncThemeClass();
    if (themeObserver) {
      const themeTarget =
        typeof window.CGPTBookmarkerSelectors.getThemeTarget === 'function'
          ? window.CGPTBookmarkerSelectors.getThemeTarget()
          : document.documentElement;
      themeObserver.observe(themeTarget, {
        attributes: true,
        attributeFilter: ['class', 'style', 'data-theme']
      });
    }
    if (!uiPrefsLoaded) {
      uiPrefsLoaded = true;
      try {
        const ui = await getSetting('ui', null);
        if (ui && typeof ui.grouped === 'boolean') groupByChat = ui.grouped;
      } catch {
        // preference only
      }
    }
    if (!isExtensionEnabled) return;
    lastHref = window.location.href;
    currentConversationId = getUrlChatId();
    if (!identityIntervalId && !document.hidden) {
      identityIntervalId = setInterval(identityTick, 600);
    }
    await refreshBookmarkList();
    if (!isExtensionEnabled) return;
    updateHealthIndicators();
    loadHealthState(); // not awaited: the page-check summary must never delay anything
    identityTick();
  }

  async function setExtensionEnabled(nextEnabled, { persist = true } = {}) {
    const target = Boolean(nextEnabled);
    const changed = target !== isExtensionEnabled;
    isExtensionEnabled = target;
    updateEnabledUI();
    if (persist) {
      try {
        await setSetting('enabled', target);
      } catch (err) {
        console.warn('[Pinpoint] Could not save enabled state:', err);
      }
    }
    if (!isExtensionEnabled) {
      stopActiveRuntime();
      return;
    }
    if (changed) {
      await startActiveRuntime();
    }
  }

  function initListeners() {
    // Use capture phase so ChatGPT's internal event handlers cannot swallow mouseup/pointerup
    window.addEventListener(
      'mouseup',
      (e) => {
        if (!isExtensionEnabled) return;
        if (e.target && e.target.closest && e.target.closest('[data-cgpt-bm-ui="true"]')) {
          return;
        }
        scheduleSelectionEvaluation(25);
      },
      true
    );

    window.addEventListener(
      'pointerup',
      (e) => {
        if (!isExtensionEnabled) return;
        if (e.target && e.target.closest && e.target.closest('[data-cgpt-bm-ui="true"]')) {
          return;
        }
        scheduleSelectionEvaluation(25);
      },
      true
    );

    window.addEventListener(
      'keydown',
      (e) => {
        // Alt+P toggles the Pinpoint sidebar cleanly (without hijacking browser/site combos)
        if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.key && e.key.toLowerCase() === 'p') {
          e.preventDefault();
          e.stopPropagation();
          toggleSidebar();
        }
      },
      true
    );

    window.addEventListener(
      'keyup',
      (e) => {
        if (!isExtensionEnabled) return;
        if (e.key === 'Escape') {
          hideFloatingButton();
          closeFloating();
          return;
        }
        if (e.shiftKey || e.key.startsWith('Arrow')) {
          scheduleSelectionEvaluation(25);
        }
      },
      true
    );

    // Also evaluate on selectionchange so any selection method (drag, double-click, touch)
    // reliably surfaces the floating bookmark button
    document.addEventListener('selectionchange', () => {
      if (!isExtensionEnabled) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed) {
        hideFloatingButton();
        return;
      }
      scheduleSelectionEvaluation(90);
    });

    window.addEventListener(
      'scroll',
      (e) => {
        if (!isExtensionEnabled) return;
        // Ignore scrolls inside the bookmark sidebar itself
        if (e.target && e.target.closest && e.target.closest('[data-cgpt-bm-ui="true"]')) {
          return;
        }
        if (activeSelectionRange) {
          hideFloatingButton();
        }
      },
      true
    );

    // If the user grabs the scroll wheel / touches the screen / presses a key while we are
    // sweeping a long conversation for a bookmark, stop immediately and give control back.
    // (Our own programmatic scrolling does not fire these events.)
    const cancelSearchOnUserInput = (e) => {
      if (!isExtensionEnabled || !bookmarkNavigator.isBusy()) return;
      if (e.target && e.target.closest && e.target.closest('[data-cgpt-bm-ui="true"]')) {
        return;
      }
      bookmarkNavigator.cancelActiveSearch();
    };
    window.addEventListener('wheel', cancelSearchOnUserInput, { passive: true, capture: true });
    window.addEventListener('touchstart', cancelSearchOnUserInput, {
      passive: true,
      capture: true
    });
    window.addEventListener('keydown', cancelSearchOnUserInput, true);

    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener((msg) => {
        if (msg && msg.type === 'CGPT_BM_TOGGLE_SIDEBAR') {
          toggleSidebar();
        }
      });
    }

    themeObserver = new MutationObserver(() => {
      if (!isExtensionEnabled) return;
      syncThemeClass();
    });

    // Another tab saved / deleted / re-linked a bookmark -> show it here too.
    onBookmarksChanged(() => {
      if (!isExtensionEnabled) return;
      clearTimeout(storageRefreshTimer);
      storageRefreshTimer = setTimeout(() => refreshBookmarkList(), 150);
    });

    // Another tab switched Pinpoint on or off -> mirror immediately without re-persisting.
    onEnabledChanged((enabled) => {
      setExtensionEnabled(enabled, { persist: false });
    });

    const handleUrlChange = () => {
      if (!isExtensionEnabled) return;
      if (window.location.href === lastHref) return;
      lastHref = window.location.href;
      const nextConvId = getUrlChatId();
      if (nextConvId !== currentConversationId) {
        onChatChanged(nextConvId);
      }
    };
    if (window.navigation && typeof window.navigation.addEventListener === 'function') {
      window.navigation.addEventListener('navigatesuccess', handleUrlChange);
    }
    window.addEventListener('popstate', handleUrlChange);

    // Pause background polling when tab is hidden to eliminate idle wake-ups
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        if (identityIntervalId) {
          clearInterval(identityIntervalId);
          identityIntervalId = null;
        }
      } else if (isExtensionEnabled) {
        if (!identityIntervalId) {
          identityIntervalId = setInterval(identityTick, 600);
        }
        identityTick();
      }
    });
  }

  async function init() {
    createExtensionUI();
    try {
      const savedEnabled = await getSetting('enabled', true);
      isExtensionEnabled = savedEnabled !== false;
    } catch {
      isExtensionEnabled = true;
    }
    initListeners();
    updateEnabledUI();
    loadTogglePillPosition();
    if (!isExtensionEnabled) return;
    await startActiveRuntime();
    if (!isExtensionEnabled) return;
    await checkPendingCrossConversationJump();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
